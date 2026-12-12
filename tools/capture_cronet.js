// Capture Google app sound-search traffic at the Cronet API layer.
//
// The Google app streams to speechs3proto2-pa.googleapis.com through
// android.net.http.BidirectionalStream (HTTP/2 or QUIC).  TLS key logs and
// Conscrypt hooks see nothing because Cronet bundles its own BoringSSL with
// hidden symbols, but this Java API exposes the plaintext gRPC frames.
//
// Usage:
//   frida -U -p $(adb shell pidof com.google.android.googlequicksearchbox:googleapp) \
//         -l capture_cronet.js --runtime=v8
//   adb shell am start -n com.google.android.googlequicksearchbox/.MusicSearchGatewayInternal \
//     -a com.google.android.googlequicksearchbox.MUSIC_SEARCH -f 4854144
//
// Output: REQHDR / BUILD / HDRS / SEND / RECV lines.  SEND/RECV payloads are
// base64 of the raw gRPC message bodies (not the 5-byte gRPC frame header).

var BBc = null, mGet = null;

function b64(arr) {
  return Java.use("android.util.Base64").encodeToString(arr, 2);
}

// Cronet hands us direct ByteBuffers.  duplicate() returns a Buffer whose
// methods Frida does not expose, so read through java.lang.reflect instead.
function readBuf(buf, n) {
  if (BBc === null) {
    BBc = Java.use("java.nio.ByteBuffer").class;
    mGet = BBc.getMethod("get", [Java.use("[B").class]);
  }
  var d = buf.duplicate();
  if (n === null || n === undefined) n = buf.remaining();
  var arr = Java.array("byte", new Array(n).fill(0));
  mGet.invoke(d, [arr]);
  return arr;
}

Java.perform(function () {
  var T0 = Date.now();
  function ts() { return ((Date.now() - T0) / 1000).toFixed(2); }
  console.log("ATTACHED");

  var W = Java.use("android.net.http.internal.org.chromium.net.impl.CronetBidirectionalStream");

  W.write.overload("java.nio.ByteBuffer", "boolean").implementation = function (buf, eos) {
    try {
      console.log("SEND t=" + ts() + " eos=" + eos + " len=" + buf.remaining() +
                  " b64=" + b64(readBuf(buf, null)));
    } catch (e) { console.log("SENDERR " + e); }
    return this.write(buf, eos);
  };

  W.onReadCompleted.implementation = function (buf, n, state, x, y) {
    try {
      console.log("RECV t=" + ts() + " n=" + n + " b64=" + b64(readBuf(buf, n)));
    } catch (e) { console.log("RECVERR " + e); }
    return this.onReadCompleted(buf, n, state, x, y);
  };

  W.onResponseHeadersReceived.implementation = function (code, proto, hdrs, t, x, y) {
    try {
      console.log("HDRS t=" + ts() + " code=" + code + " proto=" + proto + " " +
                  JSON.stringify(hdrs));
    } catch (e) {}
    return this.onResponseHeadersReceived(code, proto, hdrs, t, x, y);
  };

  W.onStreamReady.implementation = function (ok) {
    console.log("STREAMREADY t=" + ts() + " " + ok);
    return this.onStreamReady(ok);
  };

  var B = Java.use("android.net.http.BidirectionalStreamBuilderWrapper");
  B.addHeader.overload("java.lang.String", "java.lang.String").implementation = function (k, v) {
    console.log("REQHDR " + k + ": " + v);
    return this.addHeader(k, v);
  };
  B.build.implementation = function () {
    try { console.log("BUILD url=" + this.mUrl.value); } catch (e) {}
    return this.build();
  };
});