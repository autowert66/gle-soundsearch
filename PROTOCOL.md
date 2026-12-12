# Protocol: Google app sound search

Reversed from `com.google.android.googlequicksearchbox` **17.82.15.sa.arm64**
(versionCode 301847841) on an Android 17 device, in December 2026.
The app's own implementation lives in `com.google.android.apps.search.soundsearch`
and the S3 client in `com.google.android.libraries.search.s3` (obfuscated as
`dxfd`, `hzwu`, …).

## Triggering the feature

```sh
adb shell am start \
  -n com.google.android.googlequicksearchbox/.MusicSearchGatewayInternal \
  -a com.google.android.googlequicksearchbox.MUSIC_SEARCH -f 4854144
```

`MusicSearchGatewayInternal` is a manifest alias that opens
`com.google.android.apps.search.soundsearch.SoundSearchActivity` in the
`:googleapp` process.  The activity starts listening immediately; there is no
extra tap needed.

## Transport

* gRPC (bidi streaming) over **Cronet** — `android.net.http.BidirectionalStream`,
  negotiated over HTTP/2 or QUIC.
* Host: `speechs3proto2-pa.googleapis.com:443`
* Method: `/speech.s3.S3StubbyClientConnectorService/S3Bidi`

Request headers observed in the app:

```
user-agent: GSA/17.82.15.sa.arm64 GoogleApp/17.82.15.sa.arm64 com.google.android.googlequicksearchbox/301847841 (Linux; U; Android 17) grpc-java-cronet/1.87.0-SNAPSHOT
content-type: application/grpc
te: trailers
x-goog-api-key: AIzaSyDbHU30I-v5OpOJm1-uff09-NJbd6I8InU
x-android-package: com.google.android.googlequicksearchbox
x-android-cert: 58E1C4133F7441EC3D2C270270A14802DA47BA0E
accept-language: en-DE
x-client-pctx-bin: <base64: CgcSBWjR7PMq  (bytes 0a 07 12 05 68 d1 ec f3 2a)>
grpc-accept-encoding: gzip
```

The API key is the public key shipped in the app.  When the user is signed in,
the app also embeds an OAuth token (scope
`https://www.googleapis.com/auth/webhistory`) in the request body; **removing it
does not change recognition**, so the client runs anonymously.

## Request

The first message is a small protobuf envelope.  Only these fields are needed
(the client builds them from scratch, 79 bytes for `en-US`/`US`):

```
1      (string)  "sound-search"
2      (int)     1
293000 (message) locale
         3 (message) {
           1 (string)  language, e.g. "en-US"
           2 (int)     2
         }
293100 (message) audio format
         2 (float)   16000.0
         3 (int)     10          # Ogg/Opus
         4 (int)     1           # mono
35351945 (message) speech config
         1 (message) {
           2  (int)    0
           4  (string) language
           7  (string) country, e.g. "US"
           13 (int)    3
         }
         2 (message) {
           1 (int) 1             # microphone
           2 (int) 9             # Ogg/Opus
         }
         3  (int)   0
         10 (string) ""
```

Then each audio chunk is:

```
293101 (message) {
  1 (bytes) ogg_page_chunk
}
```

and the stream is closed with `3 (int) 1` (end of audio).

The real app also sends `294000` (device info: `"voice-search"`, `Android`,
build id, version code, model, two server tokens) and `77499489 {1: 1}`;
neither is required for recognition.

Audio is **Ogg/Opus, mono, 16 kHz input, ~36 kbps**, cut into 2048-byte pieces
and sent roughly in real time (the app reads 2048 bytes and sleeps ~0.5 s).
Streaming pace is not strict, but the server is a real-time recognizer and
replies only once it has heard enough.

The app has a second mode that sends on-device neural fingerprints
(`audio_ears.SoundSearchFingerprint`, native lib
`libsound_search_fingerprinter_jni_lib.so`) instead of raw audio.  The normal
“Play / Sing / Hum” UI uses raw audio, so this client does too.

## Response

Each server message is a protobuf.  Important fields:

```
35351945 (message) {
  1 (message) result
    1 (message, repeated) matched song
        1 (fixed32)   score/confidence
        3 (message)   metadata {
              1  artist
              2  title
              3  album
              9  artwork URL
              10 fixed64 track id
              19 knowledge-graph id
              20 knowledge-graph id
              21 Google "mid" (t_…)
              22 YouTube video id
              25, 26, 28  additional numeric fields
            }
        7 (message) {1 offset in submitted clip (ms), 2 length (ms)}
        8 (message) {1 song start (ms), 2 song end (ms)}
        10 (string, repeated) ISO country codes where the track is available
    2 (int) 1   # set instead of field 1 when nothing matched
}
```

Other top-level fields:

```
5 (int)   0 on a normal response, 1 on the final “done” message
1 (int)   1 on the final done message, 2 on error
2 (int)   error code (e.g. 13)
6 (message) error detail {1: 13, 4: "generic"}
```

A match is returned as soon as the recognizer is confident; the stream stays
open until the client ends it or the server's ~15–20 s limit is reached.  When
nothing matches, the server sends the `2: 1` result and then the done message.

## Capturing it again

`tools/capture_cronet.js` is the Frida script used to reverse this.  It hooks
the Cronet bidirectional-stream API and logs the URL, request headers, and the
plaintext gRPC frames:

```sh
# frida-server on the rooted device, then:
frida -U -p $(adb shell pidof com.google.android.googlequicksearchbox:googleapp) \
      -l tools/capture_cronet.js
# in another shell, trigger the intent from above and play a song
```

Why Cronet and not TLS key logs: the app talks QUIC/HTTP2 through Android's
HTTP engine (`libcrypto_httpengine.so`), whose BoringSSL symbols are hidden, so
`SSLKEYLOGFILE`/Conscrypt hooks see nothing.  Hooking `BidirectionalStream`
gives the exact gRPC payloads without touching TLS.

The Google app is also unhappy about some Java-level hooks (it can abort the
process); the Cronet hooks are comparatively gentle.