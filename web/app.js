(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const els = {
    recordButton: $("record-button"),
    recordTag: $("record-tag"),
    recordHint: $("record-hint"),
    recordTimer: $("record-timer"),
    recordSeconds: $("record-seconds"),
    levels: $("levels"),
    fileInput: $("file-input"),
    dropZone: $("drop-zone"),
    dropTitle: $("drop-title"),
    dropSub: $("drop-sub"),
    fileButton: $("file-button"),
    startAt: $("start-at"),
    useSeconds: $("use-seconds"),
    urlInput: $("url-input"),
    urlButton: $("url-button"),
    language: $("language"),
    country: $("country"),
    status: $("status"),
    spinner: $("spinner"),
    statusTitle: $("status-title"),
    statusDetail: $("status-detail"),
    results: $("results"),
  };

  const PLACEHOLDER =
    "data:image/svg+xml;charset=utf-8," +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120">' +
        '<rect width="120" height="120" fill="#f0f0ec"/>' +
        '<path d="M75 34v42a12 12 0 1 1-6-10.4V44l-24 5v33a12 12 0 1 1-6-10.4V40z" fill="#c9c9c2"/>' +
      "</svg>"
    );

  const state = { file: null };
  const rec = {
    liveId: null,
    active: false,
    waiting: false,
    starting: false,
    ctx: null,
    stream: null,
    source: null,
    analyser: null,
    tap: null,
    zero: null,
    raf: null,
    poll: null,
    tick: null,
    startedAt: 0,
    sampleRate: 48000,
    pcmParts: [],
    pcmSamples: 0,
    queue: [],
    sending: false,
  };
  let busy = false;

  // ---- formatting ------------------------------------------------------
  function fmt(seconds) {
    return seconds.toFixed(1) + " s";
  }

  function clock(ms) {
    const tenths = Math.max(0, Math.round(ms / 100));
    const m = Math.floor(tenths / 600);
    const s = ((tenths % 600) / 10).toFixed(1);
    return m + ":" + s.padStart(4, "0");
  }

  function formatBytes(bytes) {
    if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + " KB";
    return (bytes / 1024 / 1024).toFixed(1) + " MB";
  }

  // ---- status / controls ----------------------------------------------
  function showStatus(kind, title, detail) {
    els.status.hidden = false;
    els.status.classList.toggle("is-error", kind === "error");
    els.status.classList.toggle("is-empty", kind === "empty");
    els.spinner.hidden = kind !== "working";
    els.statusTitle.textContent = title;
    els.statusDetail.textContent = detail || "";
  }

  function hideStatus() {
    els.status.hidden = true;
  }

  function clearResults() {
    els.results.textContent = "";
  }

  function refreshControls() {
    const lock = busy || rec.starting || rec.active || rec.waiting;
    els.recordButton.disabled = busy || rec.starting || rec.waiting;
    els.fileButton.disabled = lock || !state.file;
    els.urlButton.disabled = lock;
    els.fileInput.disabled = lock;
    els.urlInput.disabled = lock;
    els.startAt.disabled = lock;
    els.useSeconds.disabled = lock;
    els.recordSeconds.disabled = lock;
    els.language.disabled = lock;
    els.country.disabled = lock;
  }

  function setBusy(value) {
    busy = value;
    refreshControls();
  }

  // ---- live recording --------------------------------------------------
  function stopCapture() {
    if (rec.tick) {
      clearInterval(rec.tick);
      rec.tick = null;
    }
    stopMeter(true);
    if (rec.tap) {
      rec.tap.stop();
      rec.tap = null;
    }
    if (rec.source) {
      try { rec.source.disconnect(); } catch (err) {}
      rec.source = null;
    }
    if (rec.analyser) {
      try { rec.analyser.disconnect(); } catch (err) {}
      rec.analyser = null;
    }
    if (rec.zero) {
      try { rec.zero.disconnect(); } catch (err) {}
      rec.zero = null;
    }
    if (rec.stream) {
      rec.stream.getTracks().forEach((track) => track.stop());
      rec.stream = null;
    }
    if (rec.ctx) {
      const ctx = rec.ctx;
      rec.ctx = null;
      ctx.close().catch(() => {});
    }
    rec.active = false;
    setRecordingUI(false);
  }

  function resetLive() {
    if (rec.poll) {
      clearTimeout(rec.poll);
      rec.poll = null;
    }
    if (rec.tick) {
      clearInterval(rec.tick);
      rec.tick = null;
    }
    rec.liveId = null;
    rec.waiting = false;
    rec.starting = false;
    rec.queue = [];
    rec.sending = false;
    rec.pcmParts = [];
    rec.pcmSamples = 0;
    refreshControls();
  }

  function setRecordingUI(on) {
    els.recordButton.classList.toggle("is-recording", on);
    els.recordButton.setAttribute("aria-label", on ? "Stop listening" : "Start listening");
    els.recordTag.textContent = on ? "Listening" : "Ready";
    els.recordTag.classList.toggle("is-live", on);
    els.recordHint.textContent = on
      ? "Tap to stop — Google is listening."
      : "Tap to start. Tap again to stop.";
    els.recordTimer.hidden = !on;
    if (!on) els.recordTimer.textContent = "0.0 s";
    els.levels.classList.toggle("is-active", on);
    refreshControls();
  }

  function onLiveSamples(channel) {
    if (!rec.active || !rec.liveId) return;
    const pcm = new Int16Array(channel.length);
    for (let i = 0; i < channel.length; i++) {
      const value = Math.max(-1, Math.min(1, channel[i]));
      pcm[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
    }
    rec.pcmParts.push(pcm);
    rec.pcmSamples += pcm.length;
    if (rec.pcmSamples >= Math.round(rec.sampleRate * 0.16)) flushLivePcm();
  }

  function flushLivePcm() {
    if (!rec.pcmSamples) return;
    const out = new Int16Array(rec.pcmSamples);
    let offset = 0;
    for (const part of rec.pcmParts) {
      out.set(part, offset);
      offset += part.length;
    }
    rec.pcmParts = [];
    rec.pcmSamples = 0;
    rec.queue.push(out.buffer);
    pumpLiveSend();
  }

  function pumpLiveSend() {
    if (rec.sending || !rec.queue.length || !rec.liveId) return;
    rec.sending = true;
    const body = rec.queue.shift();
    fetch("/api/live/chunk?id=" + encodeURIComponent(rec.liveId), {
      method: "POST",
      body,
    })
      .then((response) => {
        if (!response.ok) throw new Error("audio chunk failed (" + response.status + ")");
      })
      .catch((err) => {
        if (rec.active) failLive(err);
      })
      .finally(() => {
        rec.sending = false;
        pumpLiveSend();
      });
  }

  function waitForSendQueue(timeoutMs) {
    return new Promise((resolve) => {
      const deadline = performance.now() + timeoutMs;
      (function check() {
        if ((!rec.queue.length && !rec.sending) || performance.now() > deadline) {
          resolve();
          return;
        }
        setTimeout(check, 60);
      })();
    });
  }

  async function startLive() {
    if (busy || rec.starting || rec.active || rec.waiting) return;
    rec.starting = true;
    refreshControls();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      rec.starting = false;
      refreshControls();
      showStatus(
        "error",
        "Microphone unavailable",
        "The mic needs http://127.0.0.1 or https. You can still upload a file."
      );
      return;
    }

    let stream = null;
    let ctx = null;
    let sessionId = null;
    let tap = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      });
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state === "suspended") await ctx.resume();

      const params = new URLSearchParams();
      params.set("rate", String(Math.round(ctx.sampleRate)));
      params.set("max_listen", String(Number(els.recordSeconds.value) || 20));
      localeParams(params);
      const response = await fetch("/api/live/start?" + params.toString(), { method: "POST" });
      const session = await readJson(response);
      sessionId = session.id;

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.72;
      const zero = ctx.createGain();
      zero.gain.value = 0;
      source.connect(analyser);
      analyser.connect(zero);
      zero.connect(ctx.destination);

      try {
        tap = await createWorkletTap(ctx, onLiveSamples);
      } catch (err) {
        tap = createScriptTap(ctx, onLiveSamples);
      }
      source.connect(tap.node);
      tap.node.connect(zero);

      Object.assign(rec, {
        liveId: session.id,
        ctx,
        stream,
        source,
        analyser,
        tap,
        zero,
        sampleRate: Math.round(ctx.sampleRate),
        pcmParts: [],
        pcmSamples: 0,
        queue: [],
        sending: false,
        startedAt: performance.now(),
        starting: false,
        active: true,
        waiting: false,
      });

      clearResults();
      hideStatus();
      setRecordingUI(true);
      startMeter();
      startLivePolling();
      rec.tick = setInterval(() => {
        const elapsed = (performance.now() - rec.startedAt) / 1000;
        els.recordTimer.textContent = fmt(elapsed);
        if (elapsed >= (Number(els.recordSeconds.value) || 20)) stopLive("timeout");
      }, 100);
      refreshControls();
    } catch (err) {
      if (tap) tap.stop();
      if (stream) stream.getTracks().forEach((track) => track.stop());
      if (ctx) ctx.close().catch(() => {});
      if (sessionId) {
        fetch("/api/live/stop?id=" + encodeURIComponent(sessionId), { method: "POST" }).catch(() => {});
      }
      rec.starting = false;
      refreshControls();
      showStatus("error", "Could not start listening", err.message || String(err));
    }
  }

  function stopLive(reason) {
    if (!rec.active) return;
    rec.waiting = true;
    stopCapture();
    flushLivePcm();
    refreshControls();
    if (reason !== "match") {
      showStatus("working", "Finishing…", "Sending the last of the audio to Google.");
    }
    finalizeLive();
  }

  async function finalizeLive() {
    const id = rec.liveId;
    if (!id) return;
    await waitForSendQueue(2500);
    try {
      await fetch("/api/live/stop?id=" + encodeURIComponent(id), { method: "POST" });
    } catch (err) {}
  }

  function startLivePolling() {
    if (rec.poll) return;
    const tick = async () => {
      rec.poll = null;
      const id = rec.liveId;
      if (!id) return;
      try {
        const response = await fetch("/api/live/status?id=" + encodeURIComponent(id), {
          cache: "no-store",
        });
        if (response.status === 404) {
          failLive(new Error("live session expired"));
          return;
        }
        if (response.ok) {
          const data = await response.json();
          if (data.state === "done" && data.result) {
            finishLive(data.result);
            return;
          }
          if (data.state === "error") {
            failLive(new Error(data.message || "search failed"));
            return;
          }
          if (data.state === "processing" && rec.waiting) {
            els.statusDetail.textContent =
              "Finishing the search · " + fmt(data.elapsed_seconds || 0);
          }
        }
      } catch (err) {
        // transient; poll again
      }
      if (rec.liveId) rec.poll = setTimeout(tick, 400);
    };
    rec.poll = setTimeout(tick, 350);
  }

  function finishLive(result) {
    const id = rec.liveId;
    if (id) {
      fetch("/api/live/stop?id=" + encodeURIComponent(id), { method: "POST" }).catch(() => {});
    }
    stopCapture();
    resetLive();
    hideStatus();
    handleResult(result);
    setBusy(false);
  }

  function failLive(err) {
    const id = rec.liveId;
    if (id) {
      fetch("/api/live/stop?id=" + encodeURIComponent(id), { method: "POST" }).catch(() => {});
    }
    stopCapture();
    resetLive();
    showStatus("error", "Search failed", err.message || String(err));
    setBusy(false);
  }

  function onRecordClick() {
    if (rec.active) stopLive("user");
    else startLive();
  }

  // ---- real microphone meter ------------------------------------------
  function startMeter() {
    if (!rec.analyser) return;
    if (rec.raf) {
      cancelAnimationFrame(rec.raf);
      rec.raf = null;
    }
    const bars = Array.from(els.levels.children);
    const data = new Uint8Array(rec.analyser.frequencyBinCount);
    const levels = new Float32Array(bars.length);

    function frame() {
      if (!rec.analyser) {
        rec.raf = null;
        return;
      }
      rec.analyser.getByteFrequencyData(data);
      for (let i = 0; i < bars.length; i++) {
        const start = Math.floor(Math.pow(i / bars.length, 1.8) * data.length * 0.85);
        const end = Math.max(
          start + 1,
          Math.floor(Math.pow((i + 1) / bars.length, 1.8) * data.length * 0.85)
        );
        let peak = 0;
        for (let j = start; j < end && j < data.length; j++) {
          if (data[j] > peak) peak = data[j];
        }
        const target = Math.pow(peak / 255, 0.9);
        levels[i] = levels[i] * 0.55 + target * 0.45;
        bars[i].style.transform = "scaleY(" + (0.14 + levels[i] * 0.86).toFixed(3) + ")";
      }
      rec.raf = requestAnimationFrame(frame);
    }

    rec.raf = requestAnimationFrame(frame);
  }

  function stopMeter(reset) {
    if (rec.raf) {
      cancelAnimationFrame(rec.raf);
      rec.raf = null;
    }
    if (reset !== false) {
      Array.from(els.levels.children).forEach((bar) => {
        bar.style.transform = "scaleY(0.2)";
      });
    }
  }

  async function createWorkletTap(ctx, onSamples) {
    if (!ctx.audioWorklet) throw new Error("AudioWorklet unavailable");
    const code = [
      "class PCMTap extends AudioWorkletProcessor {",
      "  constructor() {",
      "    super();",
      "    this.size = 2048;",
      "    this.buffer = new Float32Array(this.size);",
      "    this.length = 0;",
      "  }",
      "  process(inputs) {",
      "    const channel = inputs[0] && inputs[0][0];",
      "    if (!channel) return true;",
      "    for (let i = 0; i < channel.length; i++) {",
      "      this.buffer[this.length++] = channel[i];",
      "      if (this.length === this.size) {",
      "        this.port.postMessage(this.buffer.slice(0));",
      "        this.length = 0;",
      "      }",
      "    }",
      "    return true;",
      "  }",
      "}",
      "registerProcessor('pcm-tap', PCMTap);",
    ].join("\n");
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    const node = new AudioWorkletNode(ctx, "pcm-tap", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: "explicit",
    });
    node.port.onmessage = (event) => onSamples(event.data);
    return {
      node,
      stop() {
        node.port.onmessage = null;
        try { node.disconnect(); } catch (err) {}
      },
    };
  }

  function createScriptTap(ctx, onSamples) {
    const node = ctx.createScriptProcessor(2048, 1, 1);
    node.onaudioprocess = (event) => onSamples(event.inputBuffer.getChannelData(0));
    return {
      node,
      stop() {
        node.onaudioprocess = null;
        try { node.disconnect(); } catch (err) {}
      },
    };
  }
  // ---- requests --------------------------------------------------------
  async function readJson(response) {
    const text = await response.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch (err) {
      throw new Error("Server returned " + response.status);
    }
    if (!response.ok) {
      throw new Error(data.message || "Server returned " + response.status);
    }
    return data;
  }

  function localeParams(params) {
    const language = (els.language.value || "").trim();
    const country = (els.country.value || "").trim();
    if (language) params.set("language", language);
    if (country) params.set("country", country);
  }

  function beginSearch(title) {
    setBusy(true);
    clearResults();
    showStatus("working", title, "Streaming audio to Google · 0.0 s");
  }

  async function searchBlob(blob, options) {
    if (busy) return;
    beginSearch("Listening…");

    const params = new URLSearchParams();
    params.set("name", options.name || "audio.webm");
    params.set("max_listen", String(options.max_listen || 20));
    if (options.start) params.set("start", String(options.start));
    if (options.seconds) params.set("seconds", String(options.seconds));
    localeParams(params);

    const started = performance.now();
    const ticker = setInterval(() => {
      els.statusDetail.textContent =
        "Streaming audio to Google · " + fmt((performance.now() - started) / 1000);
    }, 100);

    try {
      const response = await fetch("/api/recognize?" + params.toString(), {
        method: "POST",
        body: blob,
      });
      handleResult(await readJson(response));
    } catch (err) {
      showStatus("error", "Search failed", err.message || String(err));
    } finally {
      clearInterval(ticker);
      setBusy(false);
    }
  }

  async function searchUrl() {
    if (busy) return;
    const url = (els.urlInput.value || "").trim();
    if (!/^https?:\/\//i.test(url)) {
      showStatus("error", "Invalid link", "Paste a full http(s) URL, or upload a file instead.");
      return;
    }

    beginSearch("Fetching audio…");

    const params = new URLSearchParams();
    const start = Math.max(0, Number(els.startAt.value) || 0);
    const seconds = Number(els.useSeconds.value) || 0;
    if (start) params.set("start", String(start));
    if (seconds) params.set("seconds", String(seconds));
    params.set("max_listen", String(Math.min(60, Math.max(20, seconds + 2))));
    localeParams(params);

    const started = performance.now();
    const ticker = setInterval(() => {
      els.statusDetail.textContent =
        "Downloading and searching · " + fmt((performance.now() - started) / 1000);
    }, 100);

    try {
      const response = await fetch("/api/recognize-url?" + params.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      handleResult(await readJson(response));
    } catch (err) {
      showStatus("error", "Search failed", err.message || String(err));
    } finally {
      clearInterval(ticker);
      setBusy(false);
    }
  }

  function handleResult(data) {
    if (data.type === "match" && Array.isArray(data.songs) && data.songs.length) {
      renderSongs(data);
      return;
    }
    if (data.type === "no_match") {
      showStatus(
        "empty",
        "No match",
        "Try a longer clip, or a section with the main melody. 10–20 seconds works best."
      );
      return;
    }
    showStatus("error", "Search failed", data.message || "Unexpected response from the server.");
  }

  // ---- rendering -------------------------------------------------------
  function statsLine(song) {
    const bits = [];
    if (song.audio_offset_ms != null) {
      const end = song.audio_offset_ms + (song.audio_duration_ms || 0);
      bits.push("clip " + clock(song.audio_offset_ms) + "–" + clock(end));
    }
    if (song.song_start_ms != null) {
      bits.push("song " + clock(song.song_start_ms) + "–" + clock(song.song_end_ms || song.song_start_ms));
    }
    return bits.join(" · ");
  }

  function renderSong(song, top) {
    const article = document.createElement("article");
    article.className = "result" + (top ? " result--top" : "");

    const art = document.createElement("img");
    art.className = "art";
    art.alt = "";
    art.loading = "lazy";
    art.referrerPolicy = "no-referrer";
    art.src = song.artwork_url || PLACEHOLDER;
    art.addEventListener("error", () => { art.src = PLACEHOLDER; }, { once: true });

    const main = document.createElement("div");
    main.className = "result-main";

    const title = document.createElement("p");
    title.className = "result-title";
    title.textContent = song.title || "Unknown title";
    main.append(title);

    const artist = document.createElement("p");
    artist.className = "result-artist";
    artist.textContent = song.artist || "Unknown artist";
    main.append(artist);

    if (song.album) {
      const album = document.createElement("p");
      album.className = "result-album";
      album.textContent = song.album;
      main.append(album);
    }

    const stats = statsLine(song);
    if (stats) {
      const line = document.createElement("p");
      line.className = "result-stats";
      line.textContent = stats;
      main.append(line);
    }

    article.append(art, main);

    if (song.youtube_url) {
      const link = document.createElement("a");
      link.className = "yt";
      link.href = song.youtube_url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "YouTube ↗";
      article.append(link);
    }
    return article;
  }

  function renderSongs(data) {
    hideStatus();
    clearResults();

    const songs = data.songs;
    const head = document.createElement("div");
    head.className = "results-head";

    const label = document.createElement("h3");
    label.textContent = songs.length === 1 ? "Match" : songs.length + " candidates";
    head.append(label);

    if (data.elapsed_seconds != null) {
      const elapsed = document.createElement("span");
      elapsed.className = "results-elapsed";
      elapsed.textContent = "matched in " + data.elapsed_seconds.toFixed(1) + " s";
      head.append(elapsed);
    }

    els.results.append(head);

    const shown = songs.slice(0, 3);
    const rest = songs.slice(3);
    shown.forEach((song, index) => els.results.append(renderSong(song, index === 0)));

    if (rest.length) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "more";
      button.textContent = "Show " + rest.length + " more";
      button.addEventListener("click", () => {
        rest.forEach((song) => els.results.insertBefore(renderSong(song, false), button));
        button.remove();
      });
      els.results.append(button);
    }
  }

  // ---- file handling ---------------------------------------------------
  function setFile(file) {
    if (!file) return;
    state.file = file;
    els.dropTitle.textContent = file.name;
    els.dropSub.textContent = formatBytes(file.size) + " · click to replace";
    refreshControls();
  }

  // ---- wiring ----------------------------------------------------------
  els.recordButton.addEventListener("click", onRecordClick);
  els.fileButton.addEventListener("click", () => {
    if (!state.file) return;
    const start = Math.max(0, Number(els.startAt.value) || 0);
    const seconds = Number(els.useSeconds.value) || 0;
    searchBlob(state.file, {
      name: state.file.name,
      start,
      seconds: seconds || undefined,
      max_listen: Math.min(60, Math.max(20, seconds + 2)),
    });
  });
  els.urlButton.addEventListener("click", searchUrl);
  els.urlInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") searchUrl();
  });

  els.fileInput.addEventListener("change", (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) setFile(file);
  });

  ["dragenter", "dragover"].forEach((type) => {
    els.dropZone.addEventListener(type, (event) => {
      event.preventDefault();
      els.dropZone.classList.add("is-over");
    });
  });
  ["dragleave", "dragend"].forEach((type) => {
    els.dropZone.addEventListener(type, () => els.dropZone.classList.remove("is-over"));
  });
  els.dropZone.addEventListener("drop", (event) => {
    event.preventDefault();
    els.dropZone.classList.remove("is-over");
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) setFile(file);
  });

  window.addEventListener("pagehide", () => {
    if (rec.liveId) {
      try {
        navigator.sendBeacon("/api/live/stop?id=" + encodeURIComponent(rec.liveId));
      } catch (err) {}
    }
    stopCapture();
    resetLive();
  });

  stopMeter(true);
  refreshControls();
})();