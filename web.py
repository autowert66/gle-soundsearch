#!/usr/bin/env python3
"""Local web UI for the reverse-engineered Google sound search.

Run:
    .venv/bin/python web.py

Then open http://127.0.0.1:8790
"""

import argparse
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import uuid
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from soundsearch import recognize, recognize_ogg_stream

ROOT = Path(__file__).resolve().parent
WEB_DIR = ROOT / "web"
MAX_BODY = 64 * 1024 * 1024

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
}

SAFE_EXT = {".mp3", ".m4a", ".aac", ".wav", ".ogg", ".oga", ".opus", ".flac",
            ".webm", ".mp4", ".aiff", ".aif", ".wma", ".m4b"}

# Absolute paths matter: subprocess falls back to fork() when the executable
# has no directory component, and forking a threaded gRPC process can wedge
# the child.  posix_spawn() is used for absolute paths on macOS.
FFMPEG = shutil.which("ffmpeg") or "ffmpeg"
YTDLP = shutil.which("yt-dlp") or "yt-dlp"


def clamp(value, lo, hi):
    return max(lo, min(hi, value))


def query_float(query, key, default, lo, hi):
    try:
        return clamp(float(query.get(key, [default])[0]), lo, hi)
    except (TypeError, ValueError):
        return default


def query_str(query, key, default):
    value = query.get(key, [default])[0]
    return value[:32] if value else default


# --------------------------------------------------------------------------
# live microphone sessions
# --------------------------------------------------------------------------
SESSIONS = {}
SESSIONS_LOCK = threading.Lock()
MAX_SESSIONS = 4          # concurrent live captures
RESULT_TTL = 60.0         # keep finished sessions around for polling


class LiveSession:
    """One live microphone stream: PCM in, ffmpeg -> Ogg/Opus, S3 out."""

    def __init__(self, rate, language, country, max_seconds):
        self.id = uuid.uuid4().hex
        self.rate = int(clamp(rate, 8000, 48000))
        self.language = language
        self.country = country
        self.max_seconds = float(clamp(max_seconds, 3.0, 60.0))
        self.started = time.monotonic()
        self.state = "recording"
        self.result = None
        self.error = None
        self.done_at = None
        self.lock = threading.Lock()
        self.pcm = queue.Queue(maxsize=600)
        self.stop_event = threading.Event()
        self.proc = None
        self.thread = threading.Thread(
            target=self._run, name="live-" + self.id[:8], daemon=True
        )
        self.thread.start()

    # -- public API ------------------------------------------------------
    def feed(self, data):
        with self.lock:
            if self.state != "recording":
                return False
        try:
            self.pcm.put(data, timeout=1.0)
            return True
        except queue.Full:
            return False

    def finish(self):
        with self.lock:
            if self.state == "recording":
                self.state = "processing"
        try:
            self.pcm.put_nowait(None)
        except queue.Full:
            pass

    def snapshot(self):
        with self.lock:
            return {
                "state": self.state,
                "elapsed_seconds": round(time.monotonic() - self.started, 1),
                "result": self.result,
                "message": self.error,
            }

    def close(self):
        self.stop_event.set()
        self._kill()
        try:
            self.pcm.put_nowait(None)
        except queue.Full:
            pass

    # -- internals -------------------------------------------------------
    def _finish_with(self, state, result=None, error=None):
        with self.lock:
            if self.state in ("done", "error"):
                return
            self.state = state
            if result is not None:
                self.result = result
            if error:
                self.error = error
            self.done_at = time.monotonic()

    def _kill(self):
        proc = self.proc
        if proc and proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass

    def _run(self):
        cmd = [
            FFMPEG, "-hide_banner", "-loglevel", "error",
            "-f", "s16le", "-ar", str(self.rate), "-ac", "1", "-i", "pipe:0",
            "-ac", "1", "-ar", "16000",
            "-c:a", "libopus", "-b:a", "36k", "-vbr", "on",
            "-page_duration", "200000", "-flush_packets", "1",
            "-f", "ogg", "pipe:1",
        ]
        try:
            proc = subprocess.Popen(
                cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, bufsize=0, close_fds=False,
            )
        except OSError as exc:
            self._finish_with("error", error="could not start ffmpeg: %s" % exc)
            return
        self.proc = proc

        stderr_tail = []

        def drain_stderr():
            try:
                for line in iter(proc.stderr.readline, b""):
                    stderr_tail.append(line[-300:])
                    if len(stderr_tail) > 20:
                        stderr_tail.pop(0)
            except (OSError, ValueError):
                pass

        threading.Thread(target=drain_stderr, daemon=True).start()
        threading.Thread(target=self._pump, args=(proc,), daemon=True).start()

        def ogg_chunks():
            fd = proc.stdout.fileno()
            while not self.stop_event.is_set():
                try:
                    data = os.read(fd, 4096)
                except OSError:
                    break
                if not data:
                    break
                yield data

        try:
            result = recognize_ogg_stream(
                ogg_chunks(), language=self.language, country=self.country,
                max_seconds=self.max_seconds,
            )
            kind = result.get("type")
            if kind in ("match", "no_match"):
                self._finish_with("done", result=result)
            else:
                self._finish_with(
                    "error", result=result,
                    error=result.get("message") or "search failed",
                )
        except Exception as exc:
            self._finish_with("error", error=str(exc))
        finally:
            self.stop_event.set()
            self._kill()
            try:
                proc.wait(timeout=2)
            except Exception:
                pass
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                try:
                    stream.close()
                except Exception:
                    pass

    def _pump(self, proc):
        deadline = self.started + self.max_seconds + 5
        while True:
            try:
                item = self.pcm.get(timeout=0.25)
            except queue.Empty:
                if self.stop_event.is_set() or time.monotonic() > deadline:
                    break
                continue
            if item is None or self.stop_event.is_set():
                break
            try:
                proc.stdin.write(item)
                proc.stdin.flush()
            except (BrokenPipeError, OSError):
                break
        try:
            proc.stdin.close()
        except (BrokenPipeError, OSError):
            pass


def gc_sessions():
    """Drop finished results after RESULT_TTL and kill abandoned sessions."""
    now = time.monotonic()
    with SESSIONS_LOCK:
        for sid, session in list(SESSIONS.items()):
            finished = session.done_at is not None and now - session.done_at > RESULT_TTL
            stuck = session.done_at is None and now - session.started > session.max_seconds + 60
            if finished or stuck:
                SESSIONS.pop(sid, None)
                session.close()

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "SoundSearchWeb/1.0"

    def log_message(self, fmt, *args):
        sys.stderr.write("[web] %s\n" % (fmt % args))

    # -- helpers ---------------------------------------------------------
    def send_json(self, status, obj):
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def send_static(self, path):
        if not path.is_file():
            self.send_json(404, {"message": "not found"})
            return
        body = path.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(path.suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    # -- routes ----------------------------------------------------------
    def do_GET(self):
        path = urllib.parse.urlparse(self.path).path
        if path in ("/", "/index.html"):
            self.send_static(WEB_DIR / "index.html")
        elif path in ("/style.css", "/app.js"):
            self.send_static(WEB_DIR / path.lstrip("/"))
        elif path == "/api/health":
            self.send_json(200, {"ok": True})
        elif path == "/api/live/status":
            query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            self.handle_live_status(query)
        else:
            self.send_json(404, {"message": "not found"})

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed.query)
        if parsed.path == "/api/recognize":
            self.handle_audio(query)
        elif parsed.path == "/api/recognize-url":
            self.handle_url(query)
        elif parsed.path == "/api/live/start":
            self.handle_live_start(query)
        elif parsed.path == "/api/live/chunk":
            self.handle_live_chunk(query)
        elif parsed.path == "/api/live/stop":
            self.handle_live_stop(query)
        else:
            self.send_json(404, {"message": "not found"})

    def handle_audio(self, query):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0:
            self.send_json(411, {"message": "empty request body"})
            return
        if length > MAX_BODY:
            self.send_json(413, {"message": "audio file is too large"})
            return

        name = query_str(query, "name", "recording.webm")
        ext = Path(name).suffix.lower()
        if ext not in SAFE_EXT:
            ext = ".webm"

        body = self.rfile.read(length)
        tmp = tempfile.NamedTemporaryFile(prefix="soundsearch-", suffix=ext, delete=False)
        try:
            tmp.write(body)
            tmp.close()
            result = self.run_recognition(tmp.name, query)
        finally:
            try:
                os.unlink(tmp.name)
            except OSError:
                pass
        self.send_json(200, result)

    def handle_url(self, query):
        try:
            length = int(self.headers.get("Content-Length", "0"))
            payload = json.loads(self.rfile.read(length) or b"{}")
        except (ValueError, json.JSONDecodeError):
            self.send_json(400, {"message": "invalid JSON body"})
            return

        url = str(payload.get("url", "")).strip()
        if not re.match(r"^https?://", url):
            self.send_json(400, {"message": "only http(s) URLs are supported"})
            return

        try:
            with tempfile.TemporaryDirectory(prefix="soundsearch-url-") as tmpdir:
                audio = download_audio(url, tmpdir)
                result = self.run_recognition(str(audio), query)
        except subprocess.TimeoutExpired:
            self.send_json(200, {"type": "error", "message": "yt-dlp timed out"})
            return
        except RuntimeError as exc:
            self.send_json(200, {"type": "error", "message": str(exc)})
            return
        self.send_json(200, result)

    # -- live sessions ----------------------------------------------------
    def handle_live_start(self, query):
        gc_sessions()
        with SESSIONS_LOCK:
            # Only in-flight captures count towards the limit; finished
            # sessions are just a short-lived result cache.
            active = sum(1 for s in SESSIONS.values() if s.done_at is None)
            if active >= MAX_SESSIONS:
                self.send_json(429, {"message": "too many live searches are running"})
                return
            if len(SESSIONS) >= MAX_SESSIONS * 4:
                finished = sorted(
                    (s for s in SESSIONS.values() if s.done_at is not None),
                    key=lambda s: s.done_at,
                )
                for old in finished[:len(SESSIONS) - MAX_SESSIONS * 2]:
                    SESSIONS.pop(old.id, None)
                    old.close()
            session = LiveSession(
                query_float(query, "rate", 48000.0, 8000.0, 48000.0),
                query_str(query, "language", "en-US"),
                query_str(query, "country", "US"),
                query_float(query, "max_listen", 20.0, 3.0, 60.0),
            )
            SESSIONS[session.id] = session
        self.send_json(200, {
            "id": session.id, "rate": session.rate, "state": session.state,
        })

    def live_session(self, query):
        session_id = query.get("id", [""])[0]
        with SESSIONS_LOCK:
            return SESSIONS.get(session_id)

    def handle_live_chunk(self, query):
        session = self.live_session(query)
        if session is None:
            self.send_json(404, {"message": "unknown live session"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > 2 * 1024 * 1024:
            self.send_json(400, {"message": "invalid chunk size"})
            return
        data = self.rfile.read(length)
        self.send_json(200, {"ok": session.feed(data), "state": session.state})

    def handle_live_stop(self, query):
        session = self.live_session(query)
        if session is None:
            self.send_json(404, {"message": "unknown live session"})
            return
        session.finish()
        self.send_json(200, session.snapshot())

    def handle_live_status(self, query):
        session = self.live_session(query)
        if session is None:
            self.send_json(404, {"message": "unknown live session"})
            return
        self.send_json(200, session.snapshot())
    def run_recognition(self, path, query):
        start = query_float(query, "start", 0.0, 0.0, 24 * 3600)
        max_listen = query_float(query, "max_listen", 20.0, 3.0, 60.0)
        seconds = query.get("seconds", [None])[0]
        duration = None
        if seconds not in (None, "", "null"):
            try:
                duration = clamp(float(seconds), 1.0, 300.0)
            except ValueError:
                duration = None
        language = query_str(query, "language", "en-US")
        country = query_str(query, "country", "US")
        try:
            return recognize(path, start=start, duration=duration,
                             max_seconds=max_listen, language=language,
                             country=country)
        except Exception as exc:  # ffmpeg, network, ...
            self.log_message("recognition failed: %s", exc)
            return {"type": "error", "message": str(exc)}


def download_audio(url, tmpdir):
    template = os.path.join(tmpdir, "audio.%(ext)s")
    proc = subprocess.run(
        [YTDLP, "--no-playlist", "--max-filesize", "100M",
         "-f", "bestaudio/best", "-o", template, url],
        capture_output=True, timeout=120, close_fds=False,
    )
    if proc.returncode != 0:
        message = proc.stderr.decode(errors="replace").strip().splitlines()
        raise RuntimeError("yt-dlp failed: " + (message[-1] if message else "unknown error"))
    files = [p for p in Path(tmpdir).glob("audio.*") if p.is_file()]
    if not files:
        raise RuntimeError("yt-dlp produced no audio file")
    return max(files, key=lambda p: p.stat().st_size)


def main():
    parser = argparse.ArgumentParser(description="Local web UI for Google sound search.")
    parser.add_argument("--host", default="127.0.0.1",
                        help="bind address (default 127.0.0.1; use 0.0.0.0 for LAN)")
    parser.add_argument("--port", type=int, default=8790, help="port (default 8790)")
    parser.add_argument("--open", action="store_true", help="open the UI in a browser")
    args = parser.parse_args()

    if not WEB_DIR.is_dir():
        sys.exit("web/ directory is missing")
    try:
        import grpc  # noqa: F401
    except ImportError:
        sys.exit("grpcio is missing; run: .venv/bin/pip install -r requirements.txt")

    try:
        server = ThreadingHTTPServer((args.host, args.port), Handler)
    except OSError as exc:
        if exc.errno == 48:
            sys.exit("Port %d is already in use. Try: .venv/bin/python web.py --port %d"
                     % (args.port, args.port + 1))
        raise
    url = "http://%s:%d" % (args.host, args.port)
    print("Sound search UI: %s" % url, flush=True)
    print("Press Ctrl+C to stop.", flush=True)
    if args.open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
    finally:
        server.server_close()
        with SESSIONS_LOCK:
            for session in list(SESSIONS.values()):
                session.close()


if __name__ == "__main__":
    main()