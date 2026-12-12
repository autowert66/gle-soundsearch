#!/usr/bin/env python3
"""Local web UI for the reverse-engineered Google sound search.

Run:
    .venv/bin/python web.py

Then open http://127.0.0.1:8765
"""

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from soundsearch import recognize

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
        else:
            self.send_json(404, {"message": "not found"})

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        query = urllib.parse.parse_qs(parsed.query)
        if parsed.path == "/api/recognize":
            self.handle_audio(query)
        elif parsed.path == "/api/recognize-url":
            self.handle_url(query)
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
        ["yt-dlp", "--no-playlist", "--max-filesize", "100M",
         "-f", "bestaudio/best", "-o", template, url],
        capture_output=True, timeout=120,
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


if __name__ == "__main__":
    main()