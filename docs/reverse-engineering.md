# Reverse-engineering notes

This is the working record of how the Google app's sound search protocol was
recovered: what was tried, what failed, and what the evidence supports. The
resulting wire format is in [../PROTOCOL.md](../PROTOCOL.md).

Target: `com.google.android.googlequicksearchbox` **17.82.15.sa.arm64**
(versionCode 301847841), December 2026. No device identifiers, account tokens,
or build fingerprints from the test device are reproduced here.

## Starting point

The feature is reachable from an intent that opens
`SoundSearchActivity` in the `:googleapp` process:

```sh
adb shell am start \
  -n com.google.android.googlequicksearchbox/.MusicSearchGatewayInternal \
  -a com.google.android.googlequicksearchbox.MUSIC_SEARCH -f 4854144
```

Listening starts immediately. The activity runs until it gets a result or the
user stops it, and the duration is not fixed: a produced track can match in a
couple of seconds while a hummed melody needs ten or more.

## Prior art

Public Android projects that recognize music either run the on-device Now
Playing engine, which matches against a local fingerprint database, or call a
third-party service such as AudD. Neither uses the Google app's server-side
recognizer. A search in December 2026 found no public write-up of this endpoint,
so the protocol was recovered from the app itself.

## Getting the code

The installed APKs were pulled with `adb`:

```sh
adb shell pm path com.google.android.googlequicksearchbox
adb pull <path>/base.apk
adb pull <path>/split_sound_search_fingerprinter_split.apk
```

The feature is split across the base APK and an additional fingerprinter split.
Static analysis of the base APK covered the native libraries, the dex files, and
the resources. In this build the sound search code is in `classes8.dex`.

## Static analysis

`strings` over the dex files found the intent action and the activity class.
Decompiling `classes8.dex` with jadx exposed the feature's obfuscated classes.
Names change between app versions; in this build the session is `dxfd`, the
request wrappers are `hzvz` and `hzut`, and the stream and response handling are
in `dxjz` and `dxfc`.

The decompiled session showed that it encodes audio as mono Ogg/Opus at 16 kHz
and writes it in 2048-byte pieces to a streaming call. It also showed that the
OAuth token is optional and that the app contains a second path that streams
on-device neural fingerprints.

Static analysis identified the shape of the request but not the endpoint or the
exact headers. Those came from a live capture.

## Capturing the traffic

### TLS key logging did not work

The first choice was `SSLKEYLOGFILE` plus a packet capture, which needs no
instrumentation of the app. It produced nothing. Cronet bundles its own
BoringSSL in `libcrypto_httpengine.so` with hidden symbols, so the usual
key-log hooks in Conscrypt or OpenSSL never fire. The connection also negotiated
QUIC, which the available key-log path did not cover. The encrypted packets were
captured only to confirm that the stream was QUIC and to see which hosts were
contacted.

### Hooking Cronet instead

Cronet's Java API sits above TLS and receives plaintext. Hooking
`android.net.http.BidirectionalStreamBuilderWrapper` and
`CronetBidirectionalStream` gives the request URL, the headers as the app adds
them, and the gRPC message bodies in both directions. The script is
`tools/capture_cronet.js`.

Three details cost time and are worth recording:

* Cronet passes direct `ByteBuffer`s. Frida does not expose their methods on the
  duplicated buffer, so the script reads them through `java.lang.reflect`.
* Frida's Python bindings did not provide the Java bridge in the default QJS
  runtime. The CLI with `--runtime=v8` did.
* Some Java-level hooks make the app abort. The Cronet hooks above did not.

The capture produced `REQHDR`, `BUILD`, `HDRS`, `SEND`, and `RECV` lines. The
first useful result was:

```
BUILD url=https://speechs3proto2-pa.googleapis.com:443/speech.s3.S3StubbyClientConnectorService/S3Bidi
HDRS code=200 proto=quic/1+spdy/3
```

## Replay

The captured messages were decoded with `protoc --decode_raw`, which showed a
small session header followed by audio messages. The header contained a signed-in
OAuth token, a device description, and the speech configuration.

To replay it, the header and the Ogg/Opus payload were fed to the same endpoint
with `grpcio`, using raw byte serializers so no `.proto` file was needed. The
first replay matched. That confirmed the captured bytes were enough and that the
endpoint accepted a client that was not the app.

## Reducing the header

Each optional part was removed in turn and the replay repeated with the same
audio file:

| Variant | Removed | Result |
| --- | --- | --- |
| A | OAuth token | match |
| B | OAuth token, `294000` device description | match |
| C | B plus `77499489` | match, 79-byte header |
| D | C plus `35351945` speech configuration | error 13 |

The header was then rebuilt from scratch in Python. The result is the 79-byte
header in [../PROTOCOL.md](../PROTOCOL.md). Header-level removals were tested
separately:

| Removed header | Result |
| --- | --- |
| `x-goog-api-key` | `PERMISSION_DENIED` |
| `x-android-package` | `PERMISSION_DENIED` |
| `x-android-cert` | `PERMISSION_DENIED` |
| `x-client-pctx-bin` | match |
| `accept-language` | match |
| `grpc-accept-encoding` | match |
| app user agent | match |

So the service requires the app's public API key, its package name, and its
signing certificate hash. Everything that identified the person or the device
could be dropped.

## Verification runs

The client was tested against real recordings, feeding the encoded audio over
the reconstructed stream:

| Input | Result | Time |
| --- | --- | --- |
| Michael Jackson, "Billie Jean", from 0:55 | matched | 2.3 s |
| The Beatles, "Here Comes The Sun", from 0:40 | matched | 2.4 s |
| Rousseau, "Für Elise" | matched | 2.3 s |
| Synthesized hummed "Happy Birthday" | 13 candidates | 12.1 s |
| Speech, then silence | no match | no-match result |

## What remains unknown

The protocol document lists the fields whose meaning is not established: the
two codec values, one locale flag, `77499489`, the two tokens inside `294000`,
and whether locales other than `en-US` change returned metadata. The on-device
fingerprint path was identified but not reversed.

## Use

The API key is the public key shipped in every install of the app; it is not an
account credential. The endpoint is unofficial and undocumented, and Google can
change or block it. Audio submitted through it goes to Google, so only process
audio you have the rights to use.
