#!/usr/bin/env python3
"""
Google sound search ("Play / Sing / Hum") client.

Reverse engineered from the Google app (com.google.android.googlequicksearchbox
17.82.15.sa.arm64) S3 gRPC stream.  See PROTOCOL.md for the details.

Usage:
    python soundsearch.py song.mp3
    python soundsearch.py song.mp3 --start 55 --seconds 20 --json
    python soundsearch.py recording.m4a --language en-US

Requires: grpcio, ffmpeg on PATH.
"""

import argparse
import base64
import json
import shutil
import struct
import subprocess
import sys
import threading
import time

import grpc

FFMPEG = shutil.which("ffmpeg") or "ffmpeg"

ENDPOINT = "speechs3proto2-pa.googleapis.com:443"
METHOD = "/speech.s3.S3StubbyClientConnectorService/S3Bidi"

# Extracted from the Google app's own requests.  This is the public
# "Google app" API key (the same one shipped to every install).
API_KEY = "AIzaSyDbHU30I-v5OpOJm1-uff09-NJbd6I8InU"
ANDROID_PACKAGE = "com.google.android.googlequicksearchbox"
ANDROID_CERT = "58E1C4133F7441EC3D2C270270A14802DA47BA0E"
CLIENT_CONTEXT = base64.b64decode("CgcSBWjR7PMq")
USER_AGENT = (
    "GSA/17.82.15.sa.arm64 GoogleApp/17.82.15.sa.arm64 "
    "com.google.android.googlequicksearchbox/301847841 "
    "(Linux; U; Android 17) "
    "grpc-java-cronet/1.87.0-SNAPSHOT"
)

# Field numbers of the S3 request envelope (see PROTOCOL.md).
F_REQUEST_TYPE = 1
F_REQUEST_VERSION = 2
F_LOCALE = 293000
F_AUDIO_FORMAT = 293100
F_SPEECH_CONFIG = 35351945
F_AUDIO_CHUNK = 293101
F_END_OF_AUDIO = 3


# --------------------------------------------------------------------------
# protobuf wire helpers
# --------------------------------------------------------------------------
def varint(n):
    out = bytearray()
    while True:
        b = n & 0x7F
        n >>= 7
        out.append(b | (0x80 if n else 0))
        if not n:
            return bytes(out)


def tag(field, wire):
    return varint((field << 3) | wire)


def f_bytes(field, data):
    if isinstance(data, str):
        data = data.encode()
    return tag(field, 2) + varint(len(data)) + data


def f_string(field, s):
    return f_bytes(field, s)


def f_int(field, value):
    return tag(field, 0) + varint(value)


def f_float(field, value):
    return tag(field, 5) + struct.pack("<f", value)


def decode_fields(raw):
    """Yield (field_number, wire_type, value) triples."""
    i = 0
    n = len(raw)
    while i < n:
        key = 0
        shift = 0
        while True:
            b = raw[i]
            i += 1
            key |= (b & 0x7F) << shift
            shift += 7
            if not b & 0x80:
                break
        field, wire = key >> 3, key & 7
        if wire == 0:
            value = 0
            shift = 0
            while True:
                b = raw[i]
                i += 1
                value |= (b & 0x7F) << shift
                shift += 7
                if not b & 0x80:
                    break
            yield field, wire, value
        elif wire == 2:
            length = 0
            shift = 0
            while True:
                b = raw[i]
                i += 1
                length |= (b & 0x7F) << shift
                shift += 7
                if not b & 0x80:
                    break
            yield field, wire, raw[i:i + length]
            i += length
        elif wire == 5:
            yield field, wire, raw[i:i + 4]
            i += 4
        elif wire == 1:
            yield field, wire, raw[i:i + 8]
            i += 8
        else:
            raise ValueError("unsupported wire type %d" % wire)


# --------------------------------------------------------------------------
# request header
# --------------------------------------------------------------------------
def build_header(language="en-US", country="US"):
    """Build the first S3 message (79 bytes for the defaults).

    The three blobs below describe the locale and the audio format:
      locale   : {3 {1 "<language>", 2 2}}
      format   : {2 16000.0f, 3 10 (Opus), 4 1 (mono)}
      speech   : {1 {2 0, 4 "<language>", 7 "<country>", 13 3},
                  2 {1 1 (mic), 2 9 (Ogg/Opus)}, 3 0, 10 ""}
    """
    locale = f_bytes(F_LOCALE, f_bytes(3, f_string(1, language) + f_int(2, 2)))
    audio_format = f_bytes(
        F_AUDIO_FORMAT,
        f_float(2, 16000.0) + f_int(3, 10) + f_int(4, 1),
    )
    speech = f_bytes(
        F_SPEECH_CONFIG,
        f_bytes(
            1,
            f_int(2, 0)
            + f_string(4, language)
            + f_string(7, country)
            + f_int(13, 3),
        )
        + f_bytes(2, f_int(1, 1) + f_int(2, 9))
        + f_int(3, 0)
        + f_string(10, ""),
    )
    return (
        f_string(F_REQUEST_TYPE, "sound-search")
        + f_int(F_REQUEST_VERSION, 1)
        + locale
        + audio_format
        + speech
    )


def audio_message(chunk):
    return f_bytes(F_AUDIO_CHUNK, f_bytes(1, chunk))


# --------------------------------------------------------------------------
# response parsing
# --------------------------------------------------------------------------
def _maybe_utf8(value):
    if isinstance(value, bytes):
        try:
            return value.decode()
        except UnicodeDecodeError:
            return value.hex()
    return value


def parse_response(raw):
    """Turn one S3 response message into a dict.

    Returns one of:
      {"type": "match", "songs": [...]}
      {"type": "no_match"}
      {"type": "error", "code": ..., "message": ...}
      {"type": "status", ...}
    """
    top = list(decode_fields(raw))

    for field, wire, value in top:
        if field == 6 and wire == 2:  # error detail
            detail = {f: _maybe_utf8(v) for f, w, v in decode_fields(value)}
            code = None
            for f, w, v in top:
                if f == 2 and w == 0:
                    code = v
            return {"type": "error", "code": code, "detail": detail}

    for field, wire, value in top:
        if field != 35351945 or wire != 2:
            continue
        for f1, w1, v1 in decode_fields(value):
            if f1 != 1 or w1 != 2:
                continue
            result = list(decode_fields(v1))
            no_match = any(f == 2 and w == 0 and v == 1 for f, w, v in result)
            songs = []
            for f2, w2, v2 in result:
                if f2 == 1 and w2 == 2:
                    songs.append(parse_song(v2))
            if songs:
                return {"type": "match", "songs": songs}
            if no_match:
                return {"type": "no_match"}
            return {"type": "status", "fields": [(f, _maybe_utf8(v)) for f, w, v in result]}
    if any(f == 1 and w == 0 and v == 1 for f, w, v in top):
        return {"type": "done"}
    return {"type": "status", "fields": [(f, _maybe_utf8(v)) for f, w, v in top]}


def parse_song(raw):
    song = {}
    for field, wire, value in decode_fields(raw):
        if field == 3 and wire == 2:
            meta = {}
            for f, w, v in decode_fields(value):
                meta[f] = v
            song = {
                "artist": _maybe_utf8(meta.get(1, "")),
                "title": _maybe_utf8(meta.get(2, "")),
                "album": _maybe_utf8(meta.get(3, "")),
                "artwork_url": _maybe_utf8(meta.get(9, "")),
                "google_id": _maybe_utf8(meta.get(21, "")),
                "youtube_id": _maybe_utf8(meta.get(22, "")),
                "kg_id": _maybe_utf8(meta.get(19, "")),
            }
        elif field == 7 and wire == 2:
            parts = list(decode_fields(value))
            song["audio_offset_ms"] = next((v for f, w, v in parts if f == 1), None)
            song["audio_duration_ms"] = next((v for f, w, v in parts if f == 2), None)
        elif field == 8 and wire == 2:
            parts = list(decode_fields(value))
            song["song_start_ms"] = next((v for f, w, v in parts if f == 1), None)
            song["song_end_ms"] = next((v for f, w, v in parts if f == 2), None)
        elif field == 10 and wire == 2:
            song.setdefault("countries", []).append(_maybe_utf8(value))
    if song.get("youtube_id"):
        song["youtube_url"] = "https://youtu.be/" + song["youtube_id"]
    return song


# --------------------------------------------------------------------------
# audio preparation
# --------------------------------------------------------------------------
def to_ogg_opus(path, start=0.0, duration=None, bitrate="36k"):
    """Decode any audio file to 16 kHz mono Ogg/Opus (same as the app)."""
    cmd = [FFMPEG, "-hide_banner", "-loglevel", "error", "-y"]
    if start:
        cmd += ["-ss", str(start)]
    if duration:
        cmd += ["-t", str(duration)]
    cmd += [
        "-i", path,
        "-vn", "-map", "0:a:0",
        "-ac", "1", "-ar", "16000",
        "-c:a", "libopus", "-b:a", bitrate, "-vbr", "on",
        "-f", "ogg", "pipe:1",
    ]
    # close_fds=False lets subprocess use posix_spawn() on macOS (the
    # platform lacks POSIX_SPAWN_CLOSEFROM), avoiding fork() deadlocks when
    # other threads are running.  Python fds are non-inheritable by default.
    proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          close_fds=False)
    if proc.returncode != 0:
        raise RuntimeError("ffmpeg failed: " + proc.stderr.decode(errors="replace"))
    return proc.stdout


# --------------------------------------------------------------------------
# recognition
# --------------------------------------------------------------------------
def recognize_ogg_stream(chunks, language="en-US", country="US",
                         max_seconds=20.0, debug=False):
    """Stream Ogg/Opus chunks to Google and return the first match.

    ``chunks`` is any iterable of Ogg/Opus byte strings.  It is consumed
    lazily, so live microphone audio can be fed while the user is still
    listening.  As soon as a match arrives the RPC is cancelled and the
    caller can stop producing audio.
    """
    header = build_header(language, country)
    channel = grpc.secure_channel(
        ENDPOINT,
        grpc.ssl_channel_credentials(),
        options=[
            ("grpc.primary_user_agent", USER_AGENT),
            ("grpc.max_receive_message_length", 64 << 20),
        ],
    )
    metadata = [
        ("x-goog-api-key", API_KEY),
        ("x-android-package", ANDROID_PACKAGE),
        ("x-android-cert", ANDROID_CERT),
        ("accept-language", language),
        ("x-client-pctx-bin", CLIENT_CONTEXT),
        ("grpc-accept-encoding", "gzip"),
    ]
    stub = channel.stream_stream(
        METHOD, request_serializer=lambda b: b, response_deserializer=lambda b: b
    )

    stop = threading.Event()

    def requests():
        yield header
        for chunk in chunks:
            if stop.is_set():
                return
            yield audio_message(chunk)
        if not stop.is_set():
            yield f_int(F_END_OF_AUDIO, 1)

    started = time.monotonic()
    call = stub(requests(), metadata=metadata, timeout=max_seconds + 25)
    try:
        for raw in call:
            parsed = parse_response(raw)
            if debug:
                print("[%.2fs] %s" % (time.monotonic() - started, parsed), file=sys.stderr)
            if parsed["type"] == "match":
                stop.set()
                call.cancel()
                parsed["elapsed_seconds"] = round(time.monotonic() - started, 2)
                return parsed
            if parsed["type"] == "error":
                stop.set()
                call.cancel()
                parsed["elapsed_seconds"] = round(time.monotonic() - started, 2)
                return parsed
            if parsed["type"] == "no_match":
                stop.set()
                parsed["elapsed_seconds"] = round(time.monotonic() - started, 2)
                return parsed
    except grpc.RpcError as exc:
        if debug:
            print("rpc ended: %s %s" % (exc.code(), exc.details()), file=sys.stderr)
    finally:
        stop.set()
        channel.close()
    return {"type": "no_match", "elapsed_seconds": round(time.monotonic() - started, 2)}


def recognize_ogg(ogg, language="en-US", country="US", max_seconds=20.0,
                  chunk_size=2048, pace=0.40, debug=False):
    """Stream a complete Ogg/Opus buffer to Google at roughly real time."""

    def paced():
        limit = int(max_seconds / pace) + 4
        sent = 0
        for i in range(0, len(ogg), chunk_size):
            if sent >= limit:
                return
            yield ogg[i:i + chunk_size]
            sent += 1
            time.sleep(pace)

    return recognize_ogg_stream(
        paced(), language=language, country=country,
        max_seconds=max_seconds, debug=debug,
    )


def recognize(path, start=0.0, duration=None, max_seconds=20.0,
              language="en-US", country="US", debug=False):
    # Only encode the part we are going to stream (plus a little slack).
    if duration is None:
        duration = max_seconds + 2
    ogg = to_ogg_opus(path, start=start, duration=duration)
    return recognize_ogg(
        ogg, language=language, country=country,
        max_seconds=max_seconds, debug=debug,
    )


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------
def main():
    ap = argparse.ArgumentParser(description="Identify a song from an audio file (Google sound search).")
    ap.add_argument("audio", help="audio file (mp3, m4a, wav, ogg, ...)")
    ap.add_argument("--start", type=float, default=0.0, help="skip N seconds (default 0)")
    ap.add_argument("--seconds", type=float, default=None, help="only use N seconds of audio")
    ap.add_argument("--max-listen", type=float, default=20.0,
                    help="stop listening after N seconds (default 20)")
    ap.add_argument("--language", default="en-US", help="locale, e.g. en-US (default)")
    ap.add_argument("--country", default="US", help="country code, e.g. US (default)")
    ap.add_argument("--json", action="store_true", help="print JSON")
    ap.add_argument("--all", action="store_true", help="print every candidate, not just the best")
    ap.add_argument("--debug", action="store_true", help="show raw responses")
    args = ap.parse_args()

    result = recognize(
        args.audio, start=args.start, duration=args.seconds,
        max_seconds=args.max_listen, language=args.language,
        country=args.country, debug=args.debug,
    )

    if args.json:
        print(json.dumps(result, indent=2, ensure_ascii=False))
    elif result["type"] == "match":
        songs = result["songs"]
        shown = songs if args.all else songs[:1]
        for i, song in enumerate(shown):
            if i:
                print()
            print("%s - %s" % (song.get("artist", "?"), song.get("title", "?")))
            if song.get("album"):
                print("Album:   %s" % song["album"])
            if song.get("youtube_url"):
                print("YouTube: %s" % song["youtube_url"])
            if song.get("artwork_url"):
                print("Artwork: %s" % song["artwork_url"])
        if len(songs) > len(shown):
            print("(%d more candidate%s; use --all)" % (
                len(songs) - len(shown), "" if len(songs) - len(shown) == 1 else "s"))
        print("Matched in %.1fs" % result["elapsed_seconds"])
    elif result["type"] == "no_match":
        print("No matched song.")
    else:
        print("Search failed: %s" % result)


if __name__ == "__main__":
    main()
