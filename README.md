# Google sound search, reverse-engineered

The Google app recognizes a song from a few seconds of audio: play it, sing it,
or hum it. The feature talks to an undocumented gRPC service. This repository
documents that service and contains a working Python implementation of it: a
command-line client and a local web page for testing.

![Sound Search web page with a Record card and an Upload card](docs/screenshot.png)

## How it was reversed

- The app's APKs were pulled with `adb` and decompiled. The feature
  lives in `classes8.dex` (`dxfd`); it captures microphone audio, encodes it as
  Ogg/Opus, and streams it to Google over gRPC.
- TLS key logging produced nothing: Cronet bundles its own BoringSSL with hidden
  symbols, and the stream negotiated QUIC. A Frida hook on Cronet's Java API
  captured the plaintext gRPC frames instead. The script is
  [tools/capture_cronet.js](tools/capture_cronet.js).
- Replaying the captured header and audio worked. Removing fields one at a time
  cut the session header from the app's full envelope to 79 bytes.
- The service requires the app's public API key, its package name, and its
  signing certificate hash. It does not require an account.
- The wire format is in [PROTOCOL.md](PROTOCOL.md). The method, the dead ends,
  and the evidence are in
  [docs/reverse-engineering.md](docs/reverse-engineering.md).

## Requirements

- Either Docker, or Python 3.9 or newer with `ffmpeg` on `PATH`.
- `yt-dlp` on `PATH` for YouTube and other URL input when running from source.
  The Docker image includes it.

The client was tested on macOS 27.2.1 with Docker 29.8.2, Python 3.15.3, and
ffmpeg 9.1.

## Run with Docker

```sh
docker compose up --build
```

Open `http://127.0.0.1:8790`. Stop it with Ctrl+C, or run
`docker compose down` from another shell.

To identify a file with the command-line client, mount the directory that holds
it. `$PWD` below is the current directory:

```sh
docker compose run --rm -v "$PWD:/audio:ro" sound-search \
  python soundsearch.py /audio/song.mp3 --start 5
```

The image runs the web UI on port 8790 by default. If you change the port inside
the container, update the mapping in `compose.yaml` to match.

## Run from source

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

`ffmpeg` is a separate program, not a Python package. If you do not already
have it, install it with Homebrew:

```sh
brew install ffmpeg
```

For URL input, install `yt-dlp` the same way:

```sh
brew install yt-dlp
```

## Identify a file

```sh
.venv/bin/python soundsearch.py path/to/audio.mp3 --start 5
```

`path/to/audio.mp3` can be any format ffmpeg reads: mp3, m4a, wav, ogg, flac.
`--start 5` skips five seconds of intro. Without `--seconds`, the client sends
up to 20 seconds of audio, controlled by `--max-listen`.

Example output from a recording of Für Elise:

```
Rousseau - Für Elise (Beethoven)
Album:   Für Elise (Beethoven)
YouTube: https://youtu.be/srf2wgkeFxs
Artwork: https://encrypted-tbn2.gstatic.com/images?q=tbn:ANd9GcSQH4ib0eVnwEwtmlotxpGRky0Rv1yE99BicIYkwg6HGBK7H2kh
Matched in 2.3s
```

The client streams the clip, and Google can answer before all of it is sent.
The run above matched after 2.3 seconds. A hummed melody may need more audio
before the service returns a result.

| Flag | What it does |
| --- | --- |
| `--start SECONDS` | Skip the first N seconds. Default 0. |
| `--seconds SECONDS` | Send only N seconds. Default: up to `--max-listen`. |
| `--max-listen SECONDS` | Stop after N seconds. Default 20. |
| `--all` | Print every candidate instead of the best one. |
| `--json` | Print JSON. |
| `--language` / `--country` | Locale hints. Default `en-US` / `US`. |
| `--debug` | Print raw responses to stderr. |

## Web UI

With Docker, `docker compose up --build` already serves the page. From source:

```sh
.venv/bin/python web.py
```

You should see:

```
Sound search UI: http://127.0.0.1:8790
Press Ctrl+C to stop.
```

Open `http://127.0.0.1:8790` in a browser. Stop the server with Ctrl+C.

The Record card streams microphone audio while you listen. A match can appear
before you press stop, and recording ends when a match arrives. The Upload
card takes an audio file. The URL field uses `yt-dlp`.

The microphone needs a secure browser context. `http://127.0.0.1` is treated
as secure; a plain `http://` address on your LAN is not, so the microphone
will not start there.

Options: `--port` changes the port (default 8790), `--host` changes the bind
address (default 127.0.0.1), and `--open` opens the page in your default
browser.

The results area shows the best match with artwork, album, YouTube link, and
the offset where the match was found. If the service returns more than one
candidate, the page lists them.

## Use as a library

```python
from soundsearch import recognize

result = recognize("song.mp3", start=55)
if result["type"] == "match":
    print(result["songs"][0]["title"])
```

`recognize()` returns a dict. `type` is `match`, `no_match`, or `error`. A
match contains `songs`, each with `artist`, `title`, `album`, `artwork_url`,
`youtube_url`, and match offsets in milliseconds.

## Notes

- The `x-goog-api-key` in `soundsearch.py` is the public key shipped in the
  Google app. It is not tied to your account.
- This is an unofficial endpoint. Google can change or block it.
  [tools/capture_cronet.js](tools/capture_cronet.js) captures a fresh request
  from the app when the protocol changes.
- Audio you submit goes to Google. Use it only on audio you have the rights to
  process.

## Cleanup

Stop the web server with Ctrl+C. With Docker, also run `docker compose down`;
`docker image rm google-sound-search` removes the image. Uploads and URL
downloads go to temporary files that are removed after each request. The
project writes no config or database. To remove the Python dependencies from a
source checkout, delete the `.venv` directory.
