/* Skylight TV card: muted WebView video synced to AirPlay 2 PTP audio.
 *
 * Protocol-derived sync model:
 *   1. 5-sample min-RTT /ping (monotonic performance.now() RTT) aligns
 *      tablet <-> daemon clocks to ~1-2 ms.
 *   2. /start connects cliairplay with a deferred AirPlay 2 PTP anchor;
 *      on the first rendered video frame we arm START_UNIX_MS >= lead_ms
 *      ahead so Sonos's PTP clock settles cleanly before playback starts.
 *   3. A continuous requestVideoFrameCallback observer records each frame's
 *      actual glass presentation time (expectedDisplayTime) and mediaTime,
 *      while a 500 ms closed-loop controller steers muted video.playbackRate
 *      (±5%, ±25 ms deadband) against cliairplay's authoritative PTP anchor
 *      plus any AirPlay-reported device_render_ms (and optional user trim).
 */
const API = new URL(".", import.meta.url).href.replace(/\/$/, "");
const CONTROLS_HIDE_MS = 4000;
const DEFAULT_TRIM_MS = 0;
const STORAGE_KEY_TRIM = "skylight-tv-trim-ms";

class SkylightTvCard extends HTMLElement {
  setConfig(config) {
    if (!config.item && !config.url) {
      throw new Error("skylight-tv-card needs item or url");
    }
    this._config = { title: "TV", ...config };
    this._trimMs = this._loadTrim();
    this._deviceRenderMs = 0;
    this._volume = null;
    this._clockOffsetMs = 0;
    this._clockRttMs = null;
    this._streamOffset = 0;
    this._pausedAt = 0;
    this._audioT0Ms = null;
    this._audioOffsetSec = 0;
    this._audioShiftedMs = 0;
    this._playing = false;
    this._lastErrMs = null;
    this._lastFrame = null;
    this._vfcId = null;
    this._gen = 0;
    if (!this._video) this._build();
  }

  set hass(hass) {
    this._hass = hass;
  }

  disconnectedCallback() {
    this._stopTimers();
    clearTimeout(this._hideTimer);
  }

  _loadTrim() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_TRIM);
      if (saved !== null && saved !== "" && Number.isFinite(Number(saved))) {
        return Number(saved);
      }
    } catch {}
    if (this._config && Number.isFinite(Number(this._config.trim_ms))) {
      return Number(this._config.trim_ms);
    }
    return DEFAULT_TRIM_MS;
  }

  _saveTrim(ms) {
    this._trimMs = Math.round(ms);
    try { localStorage.setItem(STORAGE_KEY_TRIM, String(this._trimMs)); } catch {}
  }

  _totalLatencyMs() {
    return (this._deviceRenderMs || 0) + this._trimMs;
  }

  _build() {
    const root = this.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        :host { display: block; height: 100%; }
        * { box-sizing: border-box; }
        .wrap { position: relative; width: 100%; height: 100%; background: #000; overflow: hidden; }
        video { position: absolute; inset: 0; width: 100%; height: 100%;
                object-fit: contain; background: #000; }
        .title { position: absolute; top: 14px; left: 18px; color: #fff; z-index: 3;
                 font: 600 20px/1.2 system-ui, sans-serif; letter-spacing: .3px;
                 text-shadow: 0 1px 4px rgba(0,0,0,.8); opacity: .9;
                 transition: opacity .4s; pointer-events: none; }
        .bar { position: absolute; left: 0; right: 0; bottom: 0; z-index: 4;
               display: flex; gap: 8px; align-items: center; flex-wrap: nowrap;
               padding: 14px 18px calc(14px + env(safe-area-inset-bottom, 0px));
               background: linear-gradient(to top, rgba(0,0,0,.85), rgba(0,0,0,.45) 70%, transparent);
               color: #fff; font: 15px system-ui, sans-serif;
               transition: opacity .35s, transform .35s; }
        .bar.hidden { opacity: 0; transform: translateY(12px); pointer-events: none; }
        .title.hidden { opacity: 0; }
        button { min-width: 52px; min-height: 48px; padding: 10px 14px;
                 background: rgba(255,255,255,.15); color: #fff; border: 0; border-radius: 10px;
                 font: 600 18px system-ui, sans-serif; cursor: pointer;
                 -webkit-tap-highlight-color: transparent; }
        button:active { background: rgba(255,255,255,.32); }
        button.small { font-size: 14px; font-weight: 500; min-width: 44px; padding: 10px 12px; }
        .spacer { flex: 1; }
        .status { opacity: .88; font-size: 14px; text-align: right; max-width: 42%;
                  overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .caltap { position: absolute; inset: 0; z-index: 6; display: flex; gap: 16px;
                  align-items: center; justify-content: center; flex-wrap: wrap;
                  background: rgba(0,0,0,.55); transition: opacity .3s; }
        .caltap.hidden { opacity: 0; pointer-events: none; }
        .caltap button.big { min-width: 200px; min-height: 88px; font-size: 22px;
                             background: rgba(255,255,255,.2); border-radius: 16px; }
        .caltap button.big:active { background: rgba(120,220,120,.5); }
        .calinfo { width: 100%; text-align: center; color: #fff; font-size: 18px;
                   text-shadow: 0 1px 3px #000; padding: 0 24px; }
      </style>
      <div class="wrap">
        <video muted playsinline></video>
        <div class="title">${this._config.title}</div>
        <div class="bar">
          <button data-a="toggle" title="Play / Pause">&#9654;</button>
          <button data-a="stop" title="Stop">&#9632;</button>
          <button data-a="skip-" class="small" title="Back 30s">&minus;30s</button>
          <button data-a="skip+" class="small" title="Forward 30s">+30s</button>
          <button data-a="vol-" class="small" title="Volume down">Vol &minus;</button>
          <button data-a="vol+" class="small" title="Volume up">Vol +</button>
          <button data-a="synctest" class="small" title="Sync calibration">&#9201; cal</button>
          <button data-a="lat-" class="small" title="Audio later">&minus;50 ms</button>
          <button data-a="lat+" class="small" title="Audio earlier">+50 ms</button>
          <div class="spacer"></div>
          <span class="status"></span>
        </div>
        <div class="caltap hidden" data-a="caldone" title="Tap outside buttons to close">
          <button data-a="tapv" class="big">&#128065; saw flash</button>
          <button data-a="tapa" class="big">&#128266; heard beep</button>
          <button data-a="caldone" class="big">Done</button>
          <span class="calinfo"></span>
        </div>
      </div>`;

    this._video = root.querySelector("video");
    this._toggleBtn = root.querySelector('button[data-a="toggle"]');
    this._status = root.querySelector(".status");
    this._bar = root.querySelector(".bar");
    this._title = root.querySelector(".title");
    this._caltap = root.querySelector(".caltap");
    this._calinfo = root.querySelector(".calinfo");

    root.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-a]");
      const a = btn && btn.dataset && btn.dataset.a;
      if (a) this._action(a);
      this._wake();
    });

    this._video.addEventListener("click", () => this._wake());
    this._video.addEventListener("waiting", () => this._say("buffering…"));
    this._video.addEventListener("playing", () => this._updateStatus());
    this._video.addEventListener("ended", () => this._stopAll());

    this._baseSrc = this._config.url || `${API}/api/stream/${this._config.item}`;
    this._fetchStatus();
    this._wake();
  }

  _wake() {
    this._bar.classList.remove("hidden");
    this._title.classList.remove("hidden");
    clearTimeout(this._hideTimer);
    this._hideTimer = setTimeout(() => {
      if (this._playing && !this._video.paused) {
        this._bar.classList.add("hidden");
        this._title.classList.add("hidden");
      }
    }, CONTROLS_HIDE_MS);
  }

  _say(msg) {
    if (this._status) this._status.textContent = msg;
  }

  _setToggleIcon() {
    if (!this._toggleBtn) return;
    this._toggleBtn.innerHTML = this._playing ? "&#10074;&#10074;" : "&#9654;";
  }

  _updateStatus() {
    const parts = [];
    if (this._volume != null) parts.push(`vol ${this._volume}`);
    const lat = this._totalLatencyMs();
    if (lat !== 0) parts.push(`trim ${lat > 0 ? "+" : ""}${lat} ms`);
    if (this._playing && this._lastErrMs != null) {
      const s = this._lastErrMs >= 0 ? `+${this._lastErrMs}` : `${this._lastErrMs}`;
      parts.push(`sync ${s} ms`);
    }
    this._say(parts.join(" · "));
  }

  _itemName() {
    if (this._config.item) return String(this._config.item);
    const m = this._baseSrc.match(/\/api\/stream\/([^?]+)/);
    return m ? m[1] : "synctest";
  }

  async _fetchStatus() {
    try {
      const st = await fetch(`${API}/status`, { cache: "no-store" }).then((r) => r.json());
      if (st && st.volume != null) this._volume = st.volume;
      if (st && st.device_render_ms != null) this._deviceRenderMs = st.device_render_ms;
      this._updateStatus();
    } catch {}
  }

  async _post(path, body) {
    const res = await fetch(`${API}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `${path} -> HTTP ${res.status}`);
    return data;
  }

  /* 5-sample min-RTT clock offset using monotonic performance.now() for RTT.
   * Result: daemon_ms ≈ Date.now() + _clockOffsetMs (typically ±1-2 ms on LAN). */
  async _syncClock(samples = 5) {
    let bestRtt = Infinity;
    let bestOff = this._clockOffsetMs;
    for (let i = 0; i < samples; i++) {
      try {
        const w0 = Date.now();
        const p0 = performance.now();
        const r = await fetch(`${API}/ping`, { cache: "no-store" });
        const j = await r.json();
        const rtt = performance.now() - p0;
        if (j && j.server_ms != null && rtt < bestRtt) {
          bestRtt = rtt;
          bestOff = j.server_ms - (w0 + rtt / 2);
        }
      } catch {}
    }
    if (bestRtt < Infinity) {
      this._clockOffsetMs = bestOff;
      this._clockRttMs = Math.round(bestRtt * 10) / 10;
    }
  }

  /* Track Chromium's actual glass presentation time via requestVideoFrameCallback. */
  _startFrameObserver() {
    this._stopFrameObserver();
    const v = this._video;
    if (!v || !v.requestVideoFrameCallback) return;
    const onFrame = (_now, meta) => {
      if (!this._playing) return;
      if (meta && meta.mediaTime != null && meta.expectedDisplayTime != null) {
        const pNow = performance.now();
        this._lastFrame = {
          mediaTime: meta.mediaTime,
          displayWallMs: Date.now() + (meta.expectedDisplayTime - pNow),
          capturedPerf: pNow,
        };
      }
      this._vfcId = v.requestVideoFrameCallback(onFrame);
    };
    this._vfcId = v.requestVideoFrameCallback(onFrame);
  }

  _stopFrameObserver() {
    if (this._vfcId != null && this._video && this._video.cancelVideoFrameCallback) {
      try { this._video.cancelVideoFrameCallback(this._vfcId); } catch {}
    }
    this._vfcId = null;
    this._lastFrame = null;
  }

  _freshFrame() {
    const f = this._lastFrame;
    if (f && (performance.now() - f.capturedPerf) < 1000) {
      return f;
    }
    return {
      mediaTime: this._video.currentTime,
      displayWallMs: Date.now(),
    };
  }

  _startTimers() {
    this._stopTimers();
    this._startFrameObserver();
    this._syncTimer = setInterval(() => this._syncTick(), 500);
    this._hbTimer = setInterval(() => this._heartbeat(), 1000);
    this._clockTimer = setInterval(() => this._syncClock(3), 30000);
    this._heartbeat();
  }

  _stopTimers() {
    this._stopFrameObserver();
    for (const k of ["_syncTimer", "_hbTimer", "_clockTimer"]) {
      if (this[k]) { clearInterval(this[k]); this[k] = null; }
    }
  }

  _syncTick() {
    const v = this._video;
    if (!this._playing || !v || v.paused || v.readyState < 3 || this._audioT0Ms == null) return;
    const f = this._freshFrame();
    const glassDaemonMs = f.displayWallMs + this._clockOffsetMs;
    const audioEmitted = this._audioOffsetSec
      + (glassDaemonMs - this._audioT0Ms - this._audioShiftedMs) / 1000;
    const audioHeard = audioEmitted - this._totalLatencyMs() / 1000;
    const videoPos = this._streamOffset + f.mediaTime;
    const errMs = (audioHeard - videoPos) * 1000;
    this._lastErrMs = Math.round(errMs);

    if (Math.abs(errMs) <= 25) {
      if (v.playbackRate !== 1) v.playbackRate = 1;
    } else if (Math.abs(errMs) <= 2500) {
      // Critically damped proportional steering (~2 s time constant, muted video)
      const adj = Math.max(-0.05, Math.min(0.05, errMs / 2000));
      v.playbackRate = +(1 + adj).toFixed(4);
    } else {
      const target = audioHeard - this._streamOffset;
      if (v.seekable && v.seekable.length > 0 && target >= v.seekable.start(0) && target <= v.seekable.end(0)) {
        v.currentTime = target;
        v.playbackRate = 1;
      } else {
        const adj = Math.max(-0.15, Math.min(0.15, errMs / 4000));
        v.playbackRate = +(1 + adj).toFixed(4);
      }
    }
    this._updateStatus();
  }

  _heartbeat() {
    const v = this._video;
    if (!this._playing || !v || v.paused) return;
    const f = this._freshFrame();
    fetch(`${API}/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        video: this._streamOffset + f.mediaTime,
        playback_rate: v.playbackRate,
        latency_ms: this._totalLatencyMs(),
        sync_err_ms: this._lastErrMs,
      }),
    })
      .then((r) => r.json())
      .then((j) => {
        if (!j || !j.ok) return;
        if (j.running === false && this._playing) {
          this._pause("speaker disconnected");
          return;
        }
        if (j.audio_t0_ms != null) this._audioT0Ms = j.audio_t0_ms;
        if (j.offset_sec != null) this._audioOffsetSec = j.offset_sec;
        if (j.shifted_ms != null) this._audioShiftedMs = j.shifted_ms;
        if (j.device_render_ms != null) this._deviceRenderMs = j.device_render_ms;
        if (j.volume != null) this._volume = j.volume;
      })
      .catch(() => {});
  }

  async _action(a) {
    if (a === "toggle") {
      if (this._playing) {
        this._pause();
      } else {
        await this._begin(this._itemName(), this._pausedAt || 0);
      }
      return;
    }
    if (a === "stop") {
      this._stopAll();
      return;
    }
    if (a === "skip-" || a === "skip+") {
      const cur = this._playing
        ? (this._streamOffset + (this._video.currentTime || 0))
        : (this._pausedAt || 0);
      const target = Math.max(0, cur + (a === "skip+" ? 30 : -30));
      this._pausedAt = target;
      await this._begin(this._itemName(), target, true);
      return;
    }
    if (a === "vol-" || a === "vol+") {
      const cur = this._volume != null ? this._volume : 50;
      const next = Math.max(0, Math.min(100, cur + (a === "vol+" ? 5 : -5)));
      this._volume = next;
      this._updateStatus();
      this._post("/volume", { volume: next }).catch((e) => this._say("vol err: " + e.message));
      return;
    }
    if (a === "lat-" || a === "lat+") {
      this._saveTrim(this._trimMs + (a === "lat+" ? 50 : -50));
      this._updateStatus();
      return;
    }
    if (a === "synctest") {
      await this._startSynctest();
      return;
    }
    if (a === "tapv" || a === "tapa") {
      this._tapCal(a);
      return;
    }
    if (a === "caldone") {
      this._stopAll();
      return;
    }
  }

  _pause(reason) {
    this._gen += 1;
    this._playing = false;
    this._stopTimers();
    this._pausedAt = this._streamOffset + (this._video.currentTime || 0);
    this._video.pause();
    this._video.playbackRate = 1;
    this._setToggleIcon();
    this._post("/stop", {}).catch(() => {});
    this._say(reason || `paused at ${Math.floor(this._pausedAt)}s`);
  }

  _stopAll() {
    this._gen += 1;
    this._playing = false;
    this._stopTimers();
    this._pausedAt = 0;
    this._streamOffset = 0;
    this._audioT0Ms = null;
    this._lastErrMs = null;
    this._video.pause();
    this._video.playbackRate = 1;
    this._video.removeAttribute("src");
    this._video.load();
    this._setToggleIcon();
    if (this._caltap) this._caltap.classList.add("hidden");
    this._post("/stop", {}).catch(() => {});
    this._updateStatus();
  }

  async _begin(name, resumeAt, forceSeek = false) {
    const gen = ++this._gen;
    this._stopTimers();
    this._playing = false;
    this._audioT0Ms = null;
    this._lastErrMs = null;
    this._video.playbackRate = 1;
    this._say("connecting…");
    this._wake();

    await this._syncClock(5);
    if (gen !== this._gen) return;

    const v = this._video;
    const isSynctest = name === "synctest";
    const wantUrl = isSynctest
      ? `${API}/api/synctest`
      : (resumeAt > 0 ? `${this._baseSrc}?t=${resumeAt.toFixed(2)}` : this._baseSrc);
    const canResumeInPlace = !forceSeek && !isSynctest && resumeAt > 0 && v.readyState >= 2
      && v.src && Math.abs((this._streamOffset + v.currentTime) - resumeAt) < 1.5;

    let startResp;
    try {
      startResp = await this._post("/start", {
        name,
        offset_sec: resumeAt,
        defer: true,
        keyframe_seek: !canResumeInPlace && resumeAt > 0,
        speaker: this._config.speaker || undefined,
        title: name === "synctest" ? "Sync Test" : this._config.title,
      });
    } catch (e) {
      this._say("audio start failed: " + e.message);
      return;
    }
    if (gen !== this._gen) return;

    if (startResp.volume != null) this._volume = startResp.volume;
    if (startResp.device_render_ms != null) this._deviceRenderMs = startResp.device_render_ms;
    const leadMs = Math.max(600, (startResp.lead_ms || 2000) + 150);

    if (!canResumeInPlace) {
      this._streamOffset = isSynctest ? 0 : resumeAt;
      v.src = wantUrl;
    }

    this._say("buffering…");
    v.play().catch(() => {});

    let anchored = false;
    const onFirstFrame = (m0) => {
      if (anchored || gen !== this._gen) return;
      anchored = true;
      v.pause();

      const nowDaemonMs = Date.now() + this._clockOffsetMs;
      const atDaemonMs = Math.round(nowDaemonMs + leadMs);
      this._post("/go", { at_ms: atDaemonMs })
        .then((g) => {
          if (gen !== this._gen) return;
          this._audioT0Ms = g.audio_t0_ms;
          this._audioOffsetSec = g.offset_sec ?? resumeAt;
          this._audioShiftedMs = g.shifted_ms ?? 0;
          if (g.device_render_ms != null) this._deviceRenderMs = g.device_render_ms;

          const now2 = Date.now() + this._clockOffsetMs;
          const delayMs = Math.max(
            0,
            (this._audioT0Ms - now2) + this._totalLatencyMs() + 1000 * (m0 - this._audioOffsetSec) - 25
          );
          setTimeout(() => {
            if (gen !== this._gen) return;
            this._playing = true;
            this._setToggleIcon();
            v.play().catch((e) => this._say("play blocked: " + e.name));
            this._startTimers();
            this._updateStatus();
            this._wake();
          }, delayMs);
        })
        .catch((e) => this._say("go failed: " + e.message));
    };

    if (v.requestVideoFrameCallback) {
      v.requestVideoFrameCallback((_t, meta) => {
        const m0 = this._streamOffset + ((meta && meta.mediaTime != null) ? meta.mediaTime : v.currentTime);
        onFirstFrame(m0);
      });
    } else {
      v.addEventListener("playing", () => onFirstFrame(this._streamOffset + v.currentTime), { once: true });
    }
  }

  async _startSynctest() {
    this._calV = null;
    this._caltap.classList.remove("hidden");
    this._calinfo.textContent =
      `Flash & beep every 2 s (trim ${this._trimMs >= 0 ? "+" : ""}${this._trimMs} ms) — tap saw flash, then heard beep`;
    await this._begin("synctest", 0);
  }

  _tapCal(which) {
    const t = performance.now();
    if (which === "tapv") {
      this._calV = t;
      this._calinfo.textContent = "Got flash — now tap heard beep on the same (or next) pulse";
      return;
    }
    if (which === "tapa" && this._calV != null) {
      let skew = t - this._calV;
      skew = ((skew + 1000) % 2000 + 2000) % 2000 - 1000;
      this._calV = null;
      this._saveTrim(this._trimMs + Math.round(skew));
      this._calinfo.textContent =
        `Measured ${skew >= 0 ? "+" : ""}${Math.round(skew)} ms → trim now ${this._trimMs >= 0 ? "+" : ""}${this._trimMs} ms (adjusting live — watch next pulse, or tap Done)`;
      this._updateStatus();
    } else {
      this._calinfo.textContent = "Tap saw flash first, then heard beep";
    }
  }

  static getStubConfig() {
    return { item: "", title: "TV" };
  }
}

customElements.define("skylight-tv-card", SkylightTvCard);
window.customCards = window.customCards || [];
window.customCards.push({
  type: "skylight-tv-card",
  name: "Skylight TV",
  description: "Plex video on the panel, AirPlay 2 audio on Sonos",
});
