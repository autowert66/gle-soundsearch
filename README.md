# Google sound search — unofficial client

A small Python client for the Google app's **“Play / Sing / Hum”** song
recognition.  It streams a short audio clip to the same backend the Google
app uses and prints the matched track.  No Google account is required.

```
$ .venv/bin/python soundsearch.py song.mp3 --start 55
Michael Jackson - Billie Jean
Album:   Thriller
YouTube: https://youtu.be/7CTJcHjkq0E
Artwork: https://encrypted-tbn1.gstatic.com/images?q=tbn:...
Matched in 2.3s
```

It also works on humming, whistling and singing:

```
$ .venv/bin/python soundsearch.py hum.wav
Quin Chang - Happy Birthday (House Remix 2024)
YouTube: https://youtu.be/ULj2pf7Hht0
(12 more candidates; use --all)
Matched in 12.1s
```

## Install

Needs Python 3.9+ and `ffmpeg` on `PATH`.

```sh
brew install ffmpeg
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

Then run it with `.venv/bin/python soundsearch.py …` (or activate the venv
first and use plain `python`).

## Usage

```
.venv/bin/python soundsearch.py AUDIO [--start SECONDS] [--seconds SECONDS]
                     [--max-listen SECONDS] [--language en-US]
                     [--country US] [--json] [--all] [--debug]
```

* `AUDIO` — any file ffmpeg can read (mp3, m4a, wav, ogg, flac, …).
* `--start` — skip the intro (recognition needs the actual music).
* `--seconds` — how much of the file to use (default: until `--max-listen`).
* `--max-listen` — stop the stream after N seconds (default 20).
* `--all` — print every candidate, not just the best one.
* `--json` — machine-readable output (artist, title, album, artwork, YouTube
  id, match offsets, country availability).
* `--debug` — print the raw responses as they arrive.

The library is importable too:

```python
from soundsearch import recognize

result = recognize("song.mp3", start=55)
print(result["songs"][0]["title"])
```

Recognition is streaming: Google answers as soon as it has enough audio, so a
clear chorus is often matched in ~2 s while a hummed melody may need 10–15 s.
The client stops uploading as soon as a match arrives.

## Web UI

There is a local web interface for testing — record from the microphone, drop
an audio file, or paste a YouTube/audio URL.

```sh
.venv/bin/python web.py
# Sound search UI: http://127.0.0.1:8790
```

Options: `--port 9000`, `--open` (launch the browser), `--host` (default
127.0.0.1).  The microphone needs a secure context, so use
`http://127.0.0.1`; it will not work over a plain-HTTP LAN address.  URL
fetching uses `yt-dlp`; file upload and recording work without it.

The Record panel streams while you listen: an AudioWorklet taps the
microphone, converts it to 16-bit PCM, and posts ~160 ms chunks.  The server
encodes them to Ogg/Opus on the fly and forwards them to Google, so a match
can arrive before you stop and the recording ends automatically.  The bars
under the button are a live FFT of the input — silence looks flat and music
moves them.

The page shows the best match with artwork, album, YouTube link, and where in
the clip/song the match was found.  Humming usually returns several
candidates, which can be expanded.

## How it works

The Google app streams the microphone to Google's **S3** (speech streaming)
service over gRPC, using `speechs3proto2-pa.googleapis.com` and the method
`speech.s3.S3StubbyClientConnectorService/S3Bidi`.  Audio is Ogg/Opus, mono,
16 kHz.  This client sends the same request envelope, then the Ogg pages in
2 KB chunks, and parses the match out of the response.

The full protocol — endpoint, headers, protobuf field numbers, response
schema, and how it was captured — is documented in [PROTOCOL.md](PROTOCOL.md).

## Notes

* The `x-goog-api-key` is the public key that ships inside the Google app;
  it is not a secret of yours and it is not tied to an account.
* Requests are sent with an Android 17 user agent because the
  backend is the one the app talks to; other clients may be rejected.
* This is an unofficial, undocumented endpoint. Google can change or block it
  at any time; the capture recipe in `tools/` is there for when that happens.
* Only use it on audio you are allowed to process. Audio you submit goes to
  Google.