# Google app sound search: wire protocol

The Google app on Android recognizes music from a few seconds of microphone
audio: play a track, sing it, or hum it. The feature streams raw audio to an
undocumented gRPC service. This document describes that service, as recovered
from the app in December 2026: the endpoint, the required headers, the
protobuf envelope, the audio framing, and the response format.

The reverse was done on `com.google.android.googlequicksearchbox`
**17.82.15.sa.arm64** (versionCode 301847841). Values that identify the test
device or account (model, build fingerprint, locale, OAuth tokens) are omitted;
none of them are needed to call the service. How the traffic was captured and
reduced to the form below is in
[docs/reverse-engineering.md](docs/reverse-engineering.md).

## Triggering the feature

The app exposes the feature through an intent. `MusicSearchGatewayInternal` is
a manifest alias for `com.google.android.apps.search.soundsearch.SoundSearchActivity`
in the `:googleapp` process. The activity starts listening immediately.

```sh
adb shell am start \
  -n com.google.android.googlequicksearchbox/.MusicSearchGatewayInternal \
  -a com.google.android.googlequicksearchbox.MUSIC_SEARCH -f 4854144
```

## Transport

* gRPC bidirectional streaming over **Cronet**
  (`android.net.http.BidirectionalStream`), negotiated over HTTP/2 or QUIC.
  The capture in this project negotiated QUIC.
* Host: `speechs3proto2-pa.googleapis.com:443`
* Method: `/speech.s3.S3StubbyClientConnectorService/S3Bidi`
* Response status 200 with `grpc-encoding: gzip`.

The request headers observed from the app, with the ones that matter for a
reimplementation marked:

| Header | Value | Required |
| --- | --- | --- |
| `x-goog-api-key` | The public Google API key shipped in the app | yes |
| `x-android-package` | `com.google.android.googlequicksearchbox` | yes |
| `x-android-cert` | SHA-1 of the app's signing certificate, uppercase hex | yes |
| `content-type` | `application/grpc` | set by the gRPC library |
| `te` | `trailers` | set by the gRPC library |
| `grpc-accept-encoding` | `gzip` | no |
| `x-client-pctx-bin` | Small binary client context | no |
| `accept-language` | Requested locale | no |
| `user-agent` | The app's `GSA/... grpc-java-cronet/...` string | no |

Removing the API key, the package, or the certificate produces
`PERMISSION_DENIED`. Removing the client context, `accept-language`, or the
app's user agent does not change the result. The key is embedded in every
install of the app and is not tied to an account; the package and certificate
headers are what the backend uses to accept it.

When the user is signed in, the app also sends an OAuth token (scope
`https://www.googleapis.com/auth/webhistory`) inside the request envelope.
Recognition works with that field removed, so this client runs anonymously.

## Request envelope

The stream is a sequence of protobuf messages with no additional framing. The
first message configures the session, each following message carries a piece of
audio, and a final message closes the stream.

The field numbers are large because the envelope uses extension-style fields
from Google's internal client-connector schema. Five header fields plus the
audio messages are enough:

| Field | Type | Meaning |
| --- | --- | --- |
| `1` | string | `"sound-search"` |
| `2` | varint | `1` |
| `293000` | message | Locale: `{3 {1: language, 2: 2}}` |
| `293100` | message | Audio format: `{2: 16000.0f, 3: 10, 4: 1}` |
| `35351945` | message | Speech configuration, see below |
| `293101` | message | Audio chunk: `{1: bytes}` |
| `3` | varint | `1`, end of audio |

The speech configuration is:

```
35351945 {
  1 { 2: 0, 4: language, 7: country, 13: 3 }
  2 { 1: 1, 2: 9 }
  3: 0
  10: ""
}
```

`293100.2` is the input sample rate (16000 Hz), `293100.4` is the channel count
(1, mono), and `35351945.2.1` is the audio source (1, microphone).
`35351945.2.2` and `293100.3` both describe the codec but use different values
(9 and 10); their exact enum meaning is not established.

For `en-US` / `US` this header is 79 bytes:

```
0000  0a 0c 73 6f 75 6e 64 2d 73 65 61 72 63 68 10 01  ..sound-search..
0010  c2 88 8f 01 0b 1a 09 0a 05 65 6e 2d 55 53 10 02  .........en-US..
0020  e2 8e 8f 01 09 15 00 00 7a 46 18 0a 20 01 ca d8  ........zF.. ...
0030  ed 86 01 1b 0a 0f 10 00 22 05 65 6e 2d 55 53 3a  ........".en-US:
0040  02 55 53 68 03 12 04 08 01 10 09 18 00 52 00     .USh.........R.
```

The app also sends fields that the service does not require:

* `293000.9`: the OAuth token described above.
* `294000`: a client and device description, with product name, platform,
  build fingerprint, version code, model, and two server-issued tokens.
* `77499489`: `{1: 1}`, purpose unknown.

Dropping `294000` and `77499489` leaves the 79-byte header above. Dropping
`35351945` as well makes the service return error code 13.

## Audio

Audio is **Ogg/Opus, mono, 16 kHz input, about 36 kbps**. The app reads 2048-byte
pieces and sends each one roughly 0.4 to 0.5 seconds apart, which is real time
at that bitrate. The pace is not strict, but the service is a real-time
recognizer: it answers once it has heard enough, not when the file ends.

The stream stays open until the client sends `3: 1` or cancels. A client can
stop uploading as soon as a match arrives.

The APK also contains an on-device fingerprinter
(`audio_ears.SoundSearchFingerprint`, `libsound_search_fingerprinter_jni_lib.so`
in a split APK) and a code path that streams fingerprints instead of audio.
The intent-triggered flow captured here sends raw audio, and this document
covers only that path.

## Response

Each server message is a protobuf. The top-level field `35351945` carries the
result:

```
35351945 {
  1 {
    1 (message, repeated) matched song
        1 (fixed32)  score
        3 (message)  metadata {
             1  artist
             2  title
             3  album
             9  artwork URL
             10 fixed64 track id
             19 knowledge-graph id
             20 knowledge-graph id
             21 Google "mid" (t_...)
             22 YouTube video id
             25, 26, 28  numeric fields, meaning unknown
           }
        7 (message) {1: offset in submitted clip (ms), 2: length (ms)}
        8 (message) {1: song start (ms), 2: song end (ms)}
        10 (string, repeated) ISO country codes where the track is available
    2 (int) 1   # present instead of field 1 when nothing matched
  }
}
```

Other top-level fields:

```
5 (int)    0 on a normal response, 1 on the final "done" message
1 (int)    1 on the done message, 2 on error
2 (int)    error code, for example 13
6 (message) error detail {1: 13, 4: "generic"}
```

A missing speech configuration produces `1: 2`, `2: 13`, `5: 1`, and
`6 {1: 13, 4: "generic"}`. A rejected key, package, or certificate fails
earlier, at the gRPC layer, with `PERMISSION_DENIED`.

## Behaviour

* A clear recording of a produced track usually matches in 2 to 3 seconds.
  Hummed or sung melodies take longer, often 10 to 15 seconds.
* Humming can return more than one candidate. A synthesized "Happy Birthday"
  hum returned 13.
* Silence or speech ends with the `2: 1` no-match result followed by the done
  message.
* The server closes the stream after roughly 15 to 20 seconds if the client
  has not.
* Locale is sent in both `293000` and `35351945`; only `en-US` / `US` was tested
  against this client.

## Capturing it again

`tools/capture_cronet.js` is the Frida script used for the original capture. It
hooks the Cronet bidirectional-stream API and prints the URL, request headers,
and the plaintext gRPC message bodies. See
[docs/reverse-engineering.md](docs/reverse-engineering.md) for why this layer
is used instead of TLS key logging.

```sh
# frida-server running on a rooted device, then:
frida -U -p $(adb shell pidof com.google.android.googlequicksearchbox:googleapp) \
      -l tools/capture_cronet.js --runtime=v8
# in another shell, trigger the intent above and play a song
```

Output lines are `REQHDR`, `BUILD`, `HDRS`, `SEND`, and `RECV`; `SEND` and
`RECV` carry base64 of the message bodies. Remove headers and fields that
identify the device or account before sharing a capture.

## Open questions

* The difference between codec value 9 (`35351945.2.2`) and 10 (`293100.3`).
* The meaning of `293000.3.2`, which is 2 in every capture.
* The purpose of `77499489`.
* What the two tokens inside `294000` are used for.
* Whether other locales change the language of returned metadata.

## Legal

This is an unofficial reverse of an undocumented endpoint. Google can change or
block it without notice. Audio you submit is sent to Google. Use it only on
audio you have the rights to process, and follow the terms that apply to you.
