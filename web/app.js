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
  const rec = { recorder: null, stream: null, chunks: [], tick: null, started: 0, starting: false };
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
    const recording = rec.recorder !== null && rec.recorder.state === "recording";
    els.recordButton.disabled = busy;
    els.fileButton.disabled = busy || recording || !state.file;
    els.urlButton.disabled = busy || recording;
    els.fileInput.disabled = busy || recording;
    els.urlInput.disabled = busy || recording;
    els.startAt.disabled = busy || recording;
    els.useSeconds.disabled = busy || recording;
    els.recordSeconds.disabled = busy || recording;
    els.language.disabled = busy || recording;
    els.country.disabled = busy || recording;
  }

  function setBusy(value) {
    busy = value;
    refreshControls();
  }

  // ---- recording -------------------------------------------------------
  function pickMime() {
    const candidates = [
      "audio/webm;codecs=opus",
      "audio/webm",
      "audio/mp4",
      "audio/ogg;codecs=opus",
    ];
    if (typeof MediaRecorder === "undefined") return null;
    for (const type of candidates) {
      if (MediaRecorder.isTypeSupported(type)) return type;
    }
    return "";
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

  function cleanupRecording() {
    if (rec.tick !== null) {
      clearInterval(rec.tick);
      rec.tick = null;
    }
    if (rec.stream) {
      rec.stream.getTracks().forEach((track) => track.stop());
      rec.stream = null;
    }
    rec.recorder = null;
    rec.chunks = [];
    rec.starting = false;
    setRecordingUI(false);
  }

  function stopRecording() {
    if (rec.recorder && rec.recorder.state === "recording") {
      rec.recorder.stop();
    }
  }

  async function toggleRecording() {
    if (busy || rec.starting) return;
    if (rec.recorder && rec.recorder.state === "recording") {
      stopRecording();
      return;
    }
    rec.starting = true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showStatus(
        "error",
        "Microphone unavailable",
        "The mic needs http://127.0.0.1 or https. You can still upload a file."
      );
      return;
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
      });
    } catch (err) {
      rec.starting = false;
      showStatus("error", "Microphone unavailable", err.message || "Permission was denied.");
      return;
    }

    const mime = pickMime();
    let recorder;
    try {
      recorder = mime
        ? new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 128000 })
        : new MediaRecorder(stream);
    } catch (err) {
      rec.starting = false;
      stream.getTracks().forEach((track) => track.stop());
      showStatus("error", "Recorder unavailable", err.message || String(err));
      return;
    }

    rec.starting = false;
    rec.stream = stream;
    rec.recorder = recorder;
    rec.chunks = [];
    rec.started = performance.now();

    recorder.addEventListener("dataavailable", (event) => {
      if (event.data && event.data.size) rec.chunks.push(event.data);
    });

    recorder.addEventListener("stop", () => {
      const type = recorder.mimeType || mime || "audio/webm";
      const blob = new Blob(rec.chunks, { type });
      const ext = /mp4/.test(type) ? "m4a" : /ogg/.test(type) ? "ogg" : "webm";
      const maxListen = Number(els.recordSeconds.value) || 20;
      cleanupRecording();
      if (blob.size < 1200) {
        showStatus("empty", "Nothing recorded", "That was too short. Try holding it for a few seconds.");
        return;
      }
      searchBlob(blob, { name: "recording." + ext, max_listen: maxListen });
    });

    recorder.start(250);
    setRecordingUI(true);
    rec.tick = setInterval(() => {
      const elapsed = (performance.now() - rec.started) / 1000;
      els.recordTimer.textContent = fmt(elapsed);
      if (elapsed >= (Number(els.recordSeconds.value) || 20)) stopRecording();
    }, 100);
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
  els.recordButton.addEventListener("click", toggleRecording);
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
    if (rec.recorder && rec.recorder.state === "recording") stopRecording();
    cleanupRecording();
  });

  refreshControls();
})();