/* Skylight TV card: Plex library picker, pinned quick-play posters,
 * episode browser, timeline scrub bar, light/dark HA theme support,
 * remote MCP/API command listener, and AirPlay 2 PTP-synced player.
 */
const API = new URL(".", import.meta.url).href.replace(/\/$/, "");
const CONTROLS_HIDE_MS = 4500;
const LONG_PRESS_MS = 480;
const DEFAULT_TRIM_MS = 0;
const STORAGE_KEY_TRIM = "skylight-tv-trim-ms";

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return "0:00";
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n) => (n < 10 ? "0" + n : "" + n);
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* ---- Global remote-command bridge ----
 * Runs once per browser window on /skylight-panel/* so an MCP / agent `play`
 * command works even while the wall panel is on the Home or Calendar tab:
 * it claims the command atomically, switches to /skylight-panel/tv if needed,
 * and dispatches it to the mounted <skylight-tv-card>. */
const REMOTE = (window.__skylightTvRemote = window.__skylightTvRemote || {
  started: false,
  clientId: "panel-" + Math.random().toString(36).slice(2, 10),
  seq: -1,
  card: null,
  pending: null,
});

function _isSkylightPanel() {
  return location.pathname.startsWith("/skylight-panel/");
}

function _startRemoteLoop() {
  if (REMOTE.started) return;
  REMOTE.started = true;
  (async function loop() {
    while (true) {
      // Only claim remote commands on Skylight Panel sessions or when a card is mounted
      if (!_isSkylightPanel() && !REMOTE.card) {
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      try {
        const url = `${API}/api/command?after=${REMOTE.seq}&wait=15`
          + `&client=${encodeURIComponent(REMOTE.clientId)}`
          + `&path=${encodeURIComponent(location.pathname)}`;
        const r = await fetch(url, { cache: "no-store" });
        const d = await r.json();
        if (d && typeof d.seq === "number") REMOTE.seq = d.seq;
        const cmds = (d && Array.isArray(d.commands)) ? d.commands : [];
        for (const cmd of cmds) {
          const cl = await fetch(`${API}/api/command/claim`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id: cmd.id, client: REMOTE.clientId }),
          }).then((x) => x.json()).catch(() => ({ claimed: false }));
          if (!cl || !cl.claimed) continue;

          if (REMOTE.card && REMOTE.card.isConnected) {
            REMOTE.card._handleRemoteCommand(cmd);
          } else if (_isSkylightPanel() && (cmd.action === "play" || cmd.action === "browse")) {
            REMOTE.pending = cmd;
            if (location.pathname !== "/skylight-panel/tv") {
              history.pushState(null, "", "/skylight-panel/tv");
              window.dispatchEvent(new Event("location-changed"));
            }
          }
        }
      } catch {
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
  })();
}

_startRemoteLoop();

class SkylightTvCard extends HTMLElement {
  setConfig(config) {
    this._config = {
      title: "TV",
      pins: [],
      sections: null,
      ...config,
    };
    this._trimMs = this._loadTrim();
    this._deviceRenderMs = 0;
    this._volume = null;
    this._clockOffsetMs = 0;
    this._streamOffset = 0;
    this._pausedAt = 0;
    this._durationSec = 0;
    this._audioT0Ms = null;
    this._audioOffsetSec = 0;
    this._audioShiftedMs = 0;
    this._playing = false;
    this._lastErrMs = null;
    this._lastFrame = null;
    this._vfcId = null;
    this._gen = 0;
    this._scrobbled = false;

    this._nowPlaying = null;
    this._view = "browse";
    this._sections = [];
    this._activeSection = null;
    this._items = [];
    this._totalItems = 0;
    this._search = "";
    this._loadingItems = false;
    this._showData = null;
    this._activeSeason = null;
    this._scrubbing = false;
    this._syncOpen = false;

    if (!this._built) {
      this._build();
      this._built = true;
    }
    this._applyTheme();
    this._renderPins();
    this._initLibrary();
    this._consumePendingRemote();
  }

  connectedCallback() {
    REMOTE.card = this;
    this._applyTheme();
    this._consumePendingRemote();
  }

  _consumePendingRemote() {
    if (this._built && this.isConnected && REMOTE.pending) {
      const cmd = REMOTE.pending;
      REMOTE.pending = null;
      setTimeout(() => this._handleRemoteCommand(cmd), 150);
    }
  }

  disconnectedCallback() {
    if (REMOTE.card === this) REMOTE.card = null;
    this._setFullscreen(false);
    this._stopTimers();
    clearTimeout(this._hideTimer);
    clearTimeout(this._searchTimer);
  }

  set hass(hass) {
    this._hass = hass;
    this._applyTheme();
  }

  _applyTheme() {
    let dark;
    if (this._hass && this._hass.themes && typeof this._hass.themes.darkMode === "boolean") {
      dark = this._hass.themes.darkMode;
    } else if (window.matchMedia) {
      dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    } else {
      dark = false;
    }
    this.toggleAttribute("dark", Boolean(dark));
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
        /* Light theme (default — matches HA daytime dashboard) */
        :host {
          display: block; height: 100%; width: 100%;
          --bg: var(--primary-background-color, #f4f6f9);
          --surface: var(--card-background-color, #ffffff);
          --surface-2: #eef1f6;
          --surface-header: var(--card-background-color, #ffffff);
          --surface-hover: #e5eaf3;
          --border: rgba(15, 23, 42, 0.10);
          --border-strong: rgba(15, 23, 42, 0.18);
          --text: var(--primary-text-color, #111827);
          --text-muted: var(--secondary-text-color, #5b6474);
          --poster-bg: #e2e8f0;
          --shadow: 0 4px 16px rgba(15, 23, 42, 0.10);
          --btn-bg: rgba(15, 23, 42, 0.08);
          --btn-active: rgba(15, 23, 42, 0.16);
          --accent: #2563eb;
          --accent-border: #3b82f6;
          --accent-soft: #2563eb;
          --toast-bg: rgba(17, 24, 39, 0.94);
          --toast-text: #ffffff;
          color: var(--text);
          font-family: system-ui, -apple-system, sans-serif;
          user-select: none; -webkit-user-select: none;
        }
        /* Dark theme (follows HA darkMode / Skylight Night Mode automatically) */
        :host([dark]) {
          --bg: var(--primary-background-color, #0d1016);
          --surface: var(--card-background-color, #171c26);
          --surface-2: #121721;
          --surface-header: #131822;
          --surface-hover: #212b3d;
          --border: rgba(255, 255, 255, 0.08);
          --border-strong: rgba(255, 255, 255, 0.15);
          --text: var(--primary-text-color, #f3f5f8);
          --text-muted: rgba(255, 255, 255, 0.58);
          --poster-bg: #1f2533;
          --shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
          --btn-bg: rgba(255, 255, 255, 0.12);
          --btn-active: rgba(255, 255, 255, 0.25);
          --accent-soft: #60a5fa;
          --toast-bg: rgba(20, 26, 38, 0.95);
          --toast-text: #ffffff;
        }

        * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }

        .app { position: relative; width: 100%; height: 100%; background: var(--bg); overflow: hidden;
               transition: background .25s ease, color .25s ease; }
        .screen { position: absolute; inset: 0; display: flex; flex-direction: column; overflow: hidden; }
        .screen.hidden { display: none; }

        /* ---- Browse Screen ---- */
        .browse-scroll { flex: 1; overflow-y: auto; -webkit-overflow-scrolling: touch;
                         padding: 18px 22px 28px; }
        .section-head { display: flex; align-items: baseline; justify-content: space-between;
                        margin: 0 0 12px; gap: 12px; }
        .section-head h2 { margin: 0; font-size: 18px; font-weight: 700; letter-spacing: .2px; color: var(--text); }
        .hint { font-size: 13px; color: var(--text-muted); }

        /* Pinned quick-play row */
        .pins-wrap { margin-bottom: 24px; }
        .pins-wrap.hidden { display: none; }
        .pins-row { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 16px; }
        .pin-card { position: relative; border-radius: 14px; overflow: hidden;
                    background: var(--surface); cursor: pointer; touch-action: pan-y;
                    -webkit-touch-callout: none;
                    box-shadow: var(--shadow);
                    transition: transform .15s ease, box-shadow .15s ease;
                    border: 1px solid var(--border); }
        .pin-card.pressing { transform: scale(.96); box-shadow: 0 0 0 3px rgba(59,130,246,.75); }
        .pin-poster { width: 100%; aspect-ratio: 2 / 3; object-fit: cover; display: block;
                      background: var(--poster-bg); pointer-events: none; }
        .pin-badge { position: absolute; top: 10px; left: 10px; padding: 5px 10px; border-radius: 999px;
                     background: rgba(13,16,22,.85); color: #fff; font-size: 12px; font-weight: 700;
                     border: 1px solid rgba(255,255,255,.18); letter-spacing: .2px; }
        .pin-badge.shuffle { background: rgba(124,58,237,.92); }
        .pin-badge.next { background: rgba(37,99,235,.94); }
        .pin-meta { padding: 10px 12px 12px; background: var(--surface); }
        .pin-title { font-size: 15px; font-weight: 700; color: var(--text);
                     white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .pin-sub { font-size: 12px; color: var(--text-muted); margin-top: 2px; }

        /* Library toolbar */
        .lib-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
                   margin-bottom: 16px; position: sticky; top: 0; z-index: 3;
                   padding: 6px 0; background: var(--bg); }
        .tabs { display: flex; gap: 8px; flex-wrap: wrap; }
        .tab-btn { min-height: 42px; padding: 8px 18px; border-radius: 999px; border: 1px solid var(--border-strong);
                   background: var(--surface); color: var(--text); font-size: 15px; font-weight: 600; cursor: pointer; }
        .tab-btn.active { background: var(--accent); border-color: var(--accent-border); color: #fff; }
        .search-box { margin-left: auto; display: flex; align-items: center; gap: 6px;
                      background: var(--surface); border: 1px solid var(--border-strong); border-radius: 999px;
                      padding: 0 12px; min-height: 42px; min-width: 220px; flex: 0 1 280px; }
        .search-box input { flex: 1; background: transparent; border: 0; outline: none; color: var(--text);
                            font-size: 15px; min-width: 0; }
        .search-box input::placeholder { color: var(--text-muted); }
        .search-clear { background: none; border: 0; color: var(--text-muted); font-size: 18px;
                        cursor: pointer; padding: 4px; display: none; }
        .search-clear.visible { display: inline-block; }

        /* Library poster grid */
        .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(136px, 1fr)); gap: 14px; }
        .poster-card { background: var(--surface); border-radius: 12px; overflow: hidden; cursor: pointer;
                       border: 1px solid var(--border); box-shadow: var(--shadow);
                       transition: transform .12s ease; }
        .poster-card:active { transform: scale(.96); }
        .poster-img { width: 100%; aspect-ratio: 2 / 3; object-fit: cover; display: block;
                      background: var(--poster-bg); pointer-events: none; }
        .poster-info { padding: 8px 10px 10px; }
        .poster-title { font-size: 14px; font-weight: 600; line-height: 1.25; color: var(--text);
                        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
        .poster-sub { font-size: 12px; color: var(--text-muted); margin-top: 3px; }
        .more-wrap { display: flex; justify-content: center; margin-top: 18px; }
        .more-btn { min-height: 46px; padding: 10px 26px; border-radius: 12px; border: 1px solid var(--border-strong);
                    background: var(--surface); color: var(--text); font-size: 15px; font-weight: 600; cursor: pointer; }
        .empty { text-align: center; padding: 40px 16px; color: var(--text-muted); font-size: 16px; }

        /* ---- Show / Episode Browser Screen ---- */
        .show-header { display: flex; align-items: center; gap: 16px; padding: 16px 22px;
                       background: var(--surface-header); border-bottom: 1px solid var(--border); flex-wrap: wrap; }
        .back-btn { min-height: 46px; padding: 8px 16px; border-radius: 12px; border: 0;
                    background: var(--btn-bg); color: var(--text); font-size: 15px; font-weight: 600; cursor: pointer; }
        .back-btn:active { background: var(--btn-active); }
        .show-thumb { width: 52px; height: 78px; border-radius: 8px; object-fit: cover;
                      background: var(--poster-bg); flex-shrink: 0; }
        .show-titles { flex: 1; min-width: 160px; }
        .show-titles h2 { margin: 0; font-size: 20px; font-weight: 700; color: var(--text); }
        .show-titles p { margin: 3px 0 0; font-size: 13px; color: var(--text-muted); }
        .show-actions { display: flex; gap: 10px; }
        .act-btn { min-height: 46px; padding: 10px 18px; border-radius: 12px; border: 0;
                   color: #fff; font-size: 15px; font-weight: 700; cursor: pointer; }
        .act-btn.primary { background: #2563eb; }
        .act-btn.purple { background: #7c3aed; }
        .act-btn:active { opacity: .82; }

        .seasons-bar { display: flex; gap: 8px; overflow-x: auto; padding: 12px 22px;
                       background: var(--surface-2); border-bottom: 1px solid var(--border);
                       -webkit-overflow-scrolling: touch; }
        .season-pill { flex-shrink: 0; min-height: 38px; padding: 6px 15px; border-radius: 999px;
                       border: 1px solid var(--border-strong); background: var(--surface);
                       color: var(--text); font-size: 14px; font-weight: 600; cursor: pointer; }
        .season-pill.active { background: var(--accent); border-color: var(--accent-border); color: #fff; }

        .ep-list { flex: 1; overflow-y: auto; -webkit-overflow-scrolling: touch; padding: 12px 22px 28px;
                   display: flex; flex-direction: column; gap: 8px; }
        .ep-row { display: flex; align-items: center; gap: 14px; padding: 13px 16px; border-radius: 12px;
                  background: var(--surface); border: 1px solid var(--border); cursor: pointer; }
        .ep-row:active { background: var(--surface-hover); }
        .ep-num { min-width: 56px; font-size: 14px; font-weight: 700; color: var(--accent-soft); }
        .ep-body { flex: 1; min-width: 0; }
        .ep-title { font-size: 15px; font-weight: 600; color: var(--text); }
        .ep-summary { font-size: 12px; color: var(--text-muted); margin-top: 3px;
                      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .ep-right { display: flex; align-items: center; gap: 10px; font-size: 13px; color: var(--text-muted); flex-shrink: 0; }
        .ep-dot { width: 10px; height: 10px; border-radius: 50%; background: #3b82f6; }
        .ep-check { color: #10b981; font-weight: 700; font-size: 15px; }

        /* ---- Player Screen (always cinema-dark) ---- */
        .player-wrap { position: relative; width: 100%; height: 100%; background: #000; color: #fff; }
        video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #000; }

        .player-wrap .back-btn { background: rgba(255,255,255,.16); color: #fff; }
        .player-wrap .back-btn:active { background: rgba(255,255,255,.3); }

        .p-top { position: absolute; top: 0; left: 0; right: 0; z-index: 4;
                 display: flex; align-items: center; gap: 14px; padding: 14px 18px 24px;
                 background: linear-gradient(to bottom, rgba(0,0,0,.82), rgba(0,0,0,.35) 70%, transparent);
                 transition: opacity .35s, transform .35s; }
        .p-top.hidden { opacity: 0; transform: translateY(-10px); pointer-events: none; }
        .p-titles { flex: 1; min-width: 0; }
        .p-title { font-size: 19px; font-weight: 700; color: #fff; text-shadow: 0 1px 4px rgba(0,0,0,.8);
                   white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .p-sub { font-size: 13px; color: rgba(255,255,255,.78); margin-top: 2px;
                 white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .p-status { font-size: 13px; color: rgba(255,255,255,.88); background: rgba(0,0,0,.48);
                    padding: 6px 12px; border-radius: 999px; white-space: nowrap; }

        .p-bottom { position: absolute; left: 0; right: 0; bottom: 0; z-index: 4;
                    padding: 18px 18px calc(14px + env(safe-area-inset-bottom, 0px));
                    background: linear-gradient(to top, rgba(0,0,0,.9), rgba(0,0,0,.55) 72%, transparent);
                    transition: opacity .35s, transform .35s; }
        .p-bottom.hidden { opacity: 0; transform: translateY(14px); pointer-events: none; }

        .scrub-row { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; }
        .scrub-time { font-size: 13px; font-variant-numeric: tabular-nums; color: rgba(255,255,255,.88); min-width: 44px; }
        .scrub-time.right { text-align: right; }
        .scrub-hit { flex: 1; height: 34px; display: flex; align-items: center; cursor: pointer; touch-action: none; }
        .scrub-track { position: relative; width: 100%; height: 6px; border-radius: 999px; background: rgba(255,255,255,.24); }
        .scrub-fill { position: absolute; left: 0; top: 0; bottom: 0; width: 0%; border-radius: 999px; background: #3b82f6; }
        .scrub-thumb { position: absolute; top: 50%; left: 0%; width: 18px; height: 18px; border-radius: 50%;
                       background: #fff; transform: translate(-50%, -50%); box-shadow: 0 2px 6px rgba(0,0,0,.6); }

        .ctrl-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .p-btn { min-width: 50px; min-height: 46px; padding: 8px 14px; border: 0; border-radius: 10px;
                 background: rgba(255,255,255,.16); color: #fff; font: 600 16px system-ui, sans-serif; cursor: pointer; }
        .p-btn:active { background: rgba(255,255,255,.32); }
        .p-btn.small { font-size: 14px; min-width: 44px; padding: 8px 12px; }
        .p-btn.hidden { display: none; }
        .p-btn.active { background: #2563eb; }
        .spacer { flex: 1; }

        .sync-bar { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; padding: 8px 12px;
                    border-radius: 12px; background: rgba(20,25,36,.92); border: 1px solid rgba(255,255,255,.12); }
        .sync-bar.hidden { display: none; }
        .sync-label { font-size: 13px; color: rgba(255,255,255,.8); margin-right: 4px; }

        .caltap { position: absolute; inset: 0; z-index: 6; display: flex; gap: 16px;
                  align-items: center; justify-content: center; flex-wrap: wrap;
                  background: rgba(0,0,0,.6); transition: opacity .3s; }
        .caltap.hidden { opacity: 0; pointer-events: none; }
        .caltap button.big { min-width: 190px; min-height: 84px; font-size: 21px; border: 0; color: #fff;
                             background: rgba(255,255,255,.22); border-radius: 16px; font-weight: 700; cursor: pointer; }
        .caltap button.big:active { background: rgba(120,220,120,.5); }
        .calinfo { width: 100%; text-align: center; color: #fff; font-size: 18px;
                   text-shadow: 0 1px 3px #000; padding: 0 24px; }

        .toast { position: absolute; top: 18px; left: 50%; transform: translateX(-50%); z-index: 10;
                 background: var(--toast-bg); color: var(--toast-text); padding: 10px 18px; border-radius: 999px;
                 border: 1px solid rgba(255,255,255,.16); font-size: 14px; font-weight: 600;
                 opacity: 0; pointer-events: none; transition: opacity .25s; }
        .toast.visible { opacity: 1; }
      </style>

      <div class="app">
        <!-- View 1: Library Picker -->
        <div class="screen" data-screen="browse">
          <div class="browse-scroll">
            <div class="pins-wrap hidden">
              <div class="section-head">
                <h2>Quick Play</h2>
                <span class="hint">Tap to play · Hold poster to browse episodes</span>
              </div>
              <div class="pins-row"></div>
            </div>

            <div class="lib-bar">
              <div class="tabs"></div>
              <div class="search-box">
                <input type="text" placeholder="Search library…" />
                <button class="search-clear" title="Clear">&times;</button>
              </div>
            </div>
            <div class="grid"></div>
            <div class="more-wrap"></div>
          </div>
        </div>

        <!-- View 2: Show Episode Browser -->
        <div class="screen hidden" data-screen="show">
          <div class="show-header">
            <button class="back-btn" data-a="show-back">&larr; Library</button>
            <img class="show-thumb" alt="" />
            <div class="show-titles">
              <h2 class="show-name"></h2>
              <p class="show-stats"></p>
            </div>
            <div class="show-actions">
              <button class="act-btn primary" data-a="show-next">&#9654; Next Up</button>
              <button class="act-btn purple" data-a="show-shuffle">&#128256; Shuffle</button>
            </div>
          </div>
          <div class="seasons-bar"></div>
          <div class="ep-list"></div>
        </div>

        <!-- View 3: Fullscreen Player -->
        <div class="screen hidden" data-screen="player">
          <div class="player-wrap">
            <video muted playsinline></video>

            <div class="p-top">
              <button class="back-btn" data-a="player-back">&larr; Library</button>
              <div class="p-titles">
                <div class="p-title"></div>
                <div class="p-sub"></div>
              </div>
              <div class="p-status"></div>
            </div>

            <div class="p-bottom">
              <div class="sync-bar hidden">
                <span class="sync-label">A/V Sync:</span>
                <button class="p-btn small" data-a="lat-">&minus;50 ms</button>
                <button class="p-btn small" data-a="lat+">+50 ms</button>
                <button class="p-btn small" data-a="synctest">&#9201; Tap Cal</button>
                <div class="spacer"></div>
                <span class="sync-readout" style="font-size:13px;opacity:.85;"></span>
              </div>

              <div class="scrub-row">
                <span class="scrub-time left">0:00</span>
                <div class="scrub-hit">
                  <div class="scrub-track">
                    <div class="scrub-fill"></div>
                    <div class="scrub-thumb"></div>
                  </div>
                </div>
                <span class="scrub-time right">0:00</span>
              </div>

              <div class="ctrl-row">
                <button class="p-btn" data-a="toggle" title="Play / Pause">&#9654;</button>
                <button class="p-btn small" data-a="skip-" title="Back 30s">&minus;30s</button>
                <button class="p-btn small" data-a="skip+" title="Forward 30s">+30s</button>
                <button class="p-btn small hidden" data-a="next-ep" title="Next episode">&#9197; Next</button>
                <button class="p-btn small" data-a="vol-" title="Volume down">Vol &minus;</button>
                <button class="p-btn small" data-a="vol+" title="Volume up">Vol +</button>
                <div class="spacer"></div>
                <button class="p-btn small" data-a="sync-toggle" title="Sync calibration">&#9881; Sync</button>
              </div>
            </div>

            <div class="caltap hidden" data-a="caldone">
              <button data-a="tapv" class="big">&#128065; Saw Flash</button>
              <button data-a="tapa" class="big">&#128266; Heard Beep</button>
              <button data-a="caldone" class="big">Done</button>
              <span class="calinfo"></span>
            </div>
          </div>
        </div>

        <div class="toast"></div>
      </div>`;

    this._screens = {
      browse: root.querySelector('[data-screen="browse"]'),
      show: root.querySelector('[data-screen="show"]'),
      player: root.querySelector('[data-screen="player"]'),
    };
    this._pinsWrap = root.querySelector(".pins-wrap");
    this._pinsRow = root.querySelector(".pins-row");
    this._tabsEl = root.querySelector(".tabs");
    this._searchInput = root.querySelector(".search-box input");
    this._searchClear = root.querySelector(".search-clear");
    this._gridEl = root.querySelector(".grid");
    this._moreWrap = root.querySelector(".more-wrap");

    this._showThumb = root.querySelector(".show-thumb");
    this._showName = root.querySelector(".show-name");
    this._showStats = root.querySelector(".show-stats");
    this._seasonsBar = root.querySelector(".seasons-bar");
    this._epList = root.querySelector(".ep-list");

    this._video = root.querySelector("video");
    this._pTop = root.querySelector(".p-top");
    this._pBottom = root.querySelector(".p-bottom");
    this._pTitle = root.querySelector(".p-title");
    this._pSub = root.querySelector(".p-sub");
    this._statusEl = root.querySelector(".p-status");
    this._toggleBtn = root.querySelector('button[data-a="toggle"]');
    this._nextBtn = root.querySelector('button[data-a="next-ep"]');
    this._syncToggleBtn = root.querySelector('button[data-a="sync-toggle"]');
    this._syncBar = root.querySelector(".sync-bar");
    this._syncReadout = root.querySelector(".sync-readout");
    this._scrubLeft = root.querySelector(".scrub-time.left");
    this._scrubRight = root.querySelector(".scrub-time.right");
    this._scrubHit = root.querySelector(".scrub-hit");
    this._scrubFill = root.querySelector(".scrub-fill");
    this._scrubThumb = root.querySelector(".scrub-thumb");
    this._caltap = root.querySelector(".caltap");
    this._calinfo = root.querySelector(".calinfo");
    this._toastEl = root.querySelector(".toast");

    root.addEventListener("click", (ev) => {
      const el = ev.target.closest("[data-a]");
      if (el) {
        this._action(el.dataset.a, el);
        if (this._view === "player") this._wake();
      }
    });

    this._searchInput.addEventListener("input", () => {
      this._search = this._searchInput.value;
      this._searchClear.classList.toggle("visible", !!this._search);
      clearTimeout(this._searchTimer);
      this._searchTimer = setTimeout(() => this._loadItems(true), 280);
    });
    this._searchClear.addEventListener("click", () => {
      this._searchInput.value = "";
      this._search = "";
      this._searchClear.classList.remove("visible");
      this._loadItems(true);
    });

    this._video.addEventListener("click", () => this._wake());
    this._video.addEventListener("waiting", () => this._say("buffering…"));
    this._video.addEventListener("playing", () => this._updateStatus());
    this._video.addEventListener("ended", () => this._onEnded());
    this._wireScrubBar();

    this._fetchStatus();
  }

  // ------------------------------------------------------------------ Remote command handler
  async _handleRemoteCommand(cmd) {
    if (!cmd || !cmd.action) return;
    const a = cmd.action;
    if (a === "play" && cmd.item) {
      if (cmd.volume != null) this._volume = Number(cmd.volume);
      this._nowPlaying = {
        key: String(cmd.item.key),
        title: cmd.item.title || "TV",
        subtitle: cmd.item.subtitle || "",
        durationSec: Number(cmd.item.durationSec || 0),
        showKey: cmd.item.showKey ? String(cmd.item.showKey) : null,
        showMode: cmd.item.showMode || null,
      };
      this._enterPlayer(Number(cmd.offset_sec || 0));
      return;
    }
    if (a === "pause") {
      if (this._playing) this._pause();
      return;
    }
    if (a === "resume") {
      if (!this._playing && this._nowPlaying) {
        await this._begin(this._nowPlaying.key, this._pausedAt || 0, false);
      }
      return;
    }
    if (a === "stop") {
      this._stopAll();
      this._showScreen("browse");
      return;
    }
    if (a === "next") {
      await this._action("next-ep");
      return;
    }
    if (a === "seek" && cmd.value != null && this._nowPlaying) {
      const target = Math.max(0, Math.min(this._durationSec || 1e9, Number(cmd.value)));
      this._pausedAt = target;
      await this._begin(this._nowPlaying.key, target, true);
      return;
    }
    if (a === "skip" && cmd.value != null && this._nowPlaying) {
      const cur = this._playing
        ? (this._streamOffset + (this._video.currentTime || 0))
        : (this._pausedAt || 0);
      const target = Math.max(0, Math.min(this._durationSec || 1e9, cur + Number(cmd.value)));
      this._pausedAt = target;
      await this._begin(this._nowPlaying.key, target, true);
      return;
    }
    if (a === "volume" && cmd.value != null) {
      this._volume = Number(cmd.value);
      this._updateStatus();
      return;
    }
    if (a === "browse") {
      this._stopAll();
      if (cmd.value && cmd.value !== "library") {
        await this._openShow(String(cmd.value));
      } else {
        this._showScreen("browse");
      }
      return;
    }
  }

  _toast(msg) {
    this._toastEl.textContent = msg;
    this._toastEl.classList.add("visible");
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => this._toastEl.classList.remove("visible"), 2200);
  }

  _showScreen(name) {
    this._view = name;
    for (const k of Object.keys(this._screens)) {
      this._screens[k].classList.toggle("hidden", k !== name);
    }
    this._setFullscreen(name === "player");
  }

  _findHuiRoot(root = document) {
    const hit = root && root.querySelector && root.querySelector("hui-root");
    if (hit) return hit;
    for (const el of (root && root.querySelectorAll ? root.querySelectorAll("*") : [])) {
      if (el.shadowRoot) {
        const f = this._findHuiRoot(el.shadowRoot);
        if (f) return f;
      }
    }
    return null;
  }

  _setFullscreen(on) {
    try {
      const hr = this._findHuiRoot(document);
      const sr = hr && hr.shadowRoot;
      if (!sr) return;
      const existing = sr.getElementById("skylight-tv-fs");
      if (on) {
        if (!existing) {
          const st = document.createElement("style");
          st.id = "skylight-tv-fs";
          st.textContent = `
            :host { --header-height: 0px !important; }
            .header { display: none !important; }
            #view { padding-top: 0 !important; height: 100vh !important; min-height: 100vh !important; }
          `;
          sr.appendChild(st);
        }
      } else if (existing) {
        existing.remove();
      }
    } catch {}
  }

  // ------------------------------------------------------------------ Library & Pins
  _renderPins() {
    const pins = Array.isArray(this._config.pins) ? this._config.pins : [];
    if (!pins.length) {
      this._pinsWrap.classList.add("hidden");
      return;
    }
    this._pinsWrap.classList.remove("hidden");
    this._pinsRow.innerHTML = pins.map((p, idx) => {
      const mode = p.mode || "next";
      const badgeText = mode === "shuffle" ? "&#128256; Shuffle"
        : mode === "movie" ? "&#9654; Movie"
        : "&#9654; Next Up";
      const badgeCls = mode === "shuffle" ? "shuffle" : "next";
      const sub = mode === "movie" ? "Tap to play" : "Tap to play · Hold to browse";
      return `
        <div class="pin-card" data-pin="${idx}">
          <img class="pin-poster" src="${API}/api/poster/${encodeURIComponent(p.key)}?w=320" loading="lazy" alt="${esc(p.title || "")}" />
          <div class="pin-badge ${badgeCls}">${badgeText}</div>
          <div class="pin-meta">
            <div class="pin-title">${esc(p.title || "Pinned")}</div>
            <div class="pin-sub">${sub}</div>
          </div>
        </div>`;
    }).join("");

    this._pinsRow.querySelectorAll(".pin-card").forEach((el) => {
      const pin = pins[Number(el.dataset.pin)];
      let timer = null;
      let held = false;
      let moved = false;
      let startX = 0;
      let startY = 0;

      const cancel = () => {
        clearTimeout(timer);
        timer = null;
        el.classList.remove("pressing");
      };

      el.addEventListener("pointerdown", (ev) => {
        if (ev.button && ev.button !== 0) return;
        held = false;
        moved = false;
        startX = ev.clientX;
        startY = ev.clientY;
        el.classList.add("pressing");
        if (pin.mode !== "movie") {
          timer = setTimeout(() => {
            held = true;
            el.classList.remove("pressing");
            this._openShow(pin.key, pin.title);
          }, LONG_PRESS_MS);
        }
      });

      el.addEventListener("pointermove", (ev) => {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) > 12) {
          moved = true;
          cancel();
        }
      });

      el.addEventListener("pointerup", () => {
        const wasHeld = held;
        const wasMoved = moved;
        cancel();
        if (!wasHeld && !wasMoved) {
          this._launchPin(pin);
        }
      });

      el.addEventListener("pointercancel", cancel);
      el.addEventListener("contextmenu", (ev) => ev.preventDefault());
    });
  }

  async _launchPin(pin) {
    if (pin.mode === "movie") {
      await this._playMovie(pin.key, pin.title);
      return;
    }
    const mode = pin.mode === "shuffle" ? "shuffle" : "next";
    this._toast(mode === "shuffle" ? `Shuffling ${pin.title || "show"}…` : `Finding next ${pin.title || "episode"}…`);
    try {
      const pick = await this._getJson(`${API}/api/show/${encodeURIComponent(pin.key)}/pick?mode=${mode}`);
      await this._playEpisode(pick.showKey, pick.showTitle || pin.title, pick.episode, mode);
    } catch (e) {
      this._toast("Failed: " + e.message);
    }
  }

  async _initLibrary() {
    try {
      const res = await this._getJson(`${API}/api/sections`);
      let secs = res.sections || [];
      if (Array.isArray(this._config.sections) && this._config.sections.length) {
        const want = this._config.sections.map(String);
        secs = want.map((id) => secs.find((s) => String(s.key) === id)).filter(Boolean);
      } else {
        const tv = secs.find((s) => s.type === "show" && /tv/i.test(s.title)) || secs.find((s) => s.type === "show");
        const mv = secs.find((s) => s.type === "movie" && /movie/i.test(s.title)) || secs.find((s) => s.type === "movie");
        secs = [tv, mv].filter(Boolean);
      }
      this._sections = secs;
      if (!this._activeSection && secs.length) {
        this._activeSection = secs[0].key;
      }
      this._renderTabs();
      if (this._activeSection) await this._loadItems(true);
    } catch (e) {
      this._gridEl.innerHTML = `<div class="empty">Could not load Plex library (${esc(e.message)})</div>`;
    }
  }

  _renderTabs() {
    this._tabsEl.innerHTML = this._sections.map((s) => `
      <button class="tab-btn ${String(s.key) === String(this._activeSection) ? "active" : ""}"
              data-a="tab" data-key="${esc(s.key)}">${esc(s.title)}</button>
    `).join("");
  }

  async _loadItems(reset = false) {
    if (!this._activeSection || this._loadingItems) return;
    this._loadingItems = true;
    const start = reset ? 0 : this._items.length;
    if (reset) {
      this._items = [];
      this._gridEl.innerHTML = `<div class="empty">Loading…</div>`;
      this._moreWrap.innerHTML = "";
    }
    try {
      const q = this._search.trim();
      const url = `${API}/api/items?section=${encodeURIComponent(this._activeSection)}&start=${start}&size=48`
        + (q ? `&q=${encodeURIComponent(q)}` : "");
      const res = await this._getJson(url);
      this._totalItems = res.total || 0;
      this._items = reset ? (res.items || []) : this._items.concat(res.items || []);
      this._renderGrid();
    } catch (e) {
      if (reset) this._gridEl.innerHTML = `<div class="empty">Load failed: ${esc(e.message)}</div>`;
    } finally {
      this._loadingItems = false;
    }
  }

  _renderGrid() {
    if (!this._items.length) {
      this._gridEl.innerHTML = `<div class="empty">No titles found</div>`;
      this._moreWrap.innerHTML = "";
      return;
    }
    this._gridEl.innerHTML = this._items.map((it, i) => {
      const sub = it.type === "show"
        ? `${it.episodes || 0} eps${it.year ? " · " + it.year : ""}`
        : `${it.year || ""}${it.duration_ms ? (it.year ? " · " : "") + Math.round(it.duration_ms / 60000) + "m" : ""}`;
      return `
        <div class="poster-card" data-a="pick-item" data-idx="${i}">
          <img class="poster-img" src="${API}/api/poster/${encodeURIComponent(it.ratingKey)}?w=240" loading="lazy" alt="${esc(it.title)}" />
          <div class="poster-info">
            <div class="poster-title">${esc(it.title)}</div>
            <div class="poster-sub">${esc(sub)}</div>
          </div>
        </div>`;
    }).join("");

    if (this._items.length < this._totalItems) {
      this._moreWrap.innerHTML = `
        <button class="more-btn" data-a="load-more">
          Load more (${this._items.length} / ${this._totalItems})
        </button>`;
    } else {
      this._moreWrap.innerHTML = "";
    }
  }

  // ------------------------------------------------------------------ Episode Browser
  async _openShow(showKey, fallbackTitle = "") {
    this._showData = null;
    this._showName.textContent = fallbackTitle || "Loading…";
    this._showStats.textContent = "";
    this._showThumb.src = `${API}/api/poster/${encodeURIComponent(showKey)}?w=180`;
    this._seasonsBar.innerHTML = "";
    this._epList.innerHTML = `<div class="empty">Loading episodes…</div>`;
    this._showScreen("show");

    try {
      const data = await this._getJson(`${API}/api/show/${encodeURIComponent(showKey)}/episodes`);
      this._showData = data;
      const regular = data.episodes.filter((e) => e.season > 0);
      const watched = regular.filter((e) => e.viewed).length;
      this._showName.textContent = data.title || fallbackTitle;
      this._showStats.textContent = `${data.episodes.length} episodes · ${watched} watched`;

      const nextUnplayed = regular.find((e) => !e.viewed);
      this._activeSeason = nextUnplayed ? nextUnplayed.season
        : (data.seasons.find((s) => s > 0) ?? data.seasons[0] ?? 1);
      this._renderShowBrowser();
    } catch (e) {
      this._epList.innerHTML = `<div class="empty">Failed to load show: ${esc(e.message)}</div>`;
    }
  }

  _renderShowBrowser() {
    const data = this._showData;
    if (!data) return;
    this._seasonsBar.innerHTML = data.seasons.map((s) => `
      <button class="season-pill ${s === this._activeSeason ? "active" : ""}"
              data-a="season" data-s="${s}">${s === 0 ? "Specials" : "Season " + s}</button>
    `).join("");

    const eps = data.episodes.filter((e) => e.season === this._activeSeason);
    this._epList.innerHTML = eps.map((e) => {
      const mins = e.duration_ms ? `${Math.round(e.duration_ms / 60000)}m` : "";
      const marker = e.viewed ? `<span class="ep-check">&#10003;</span>` : `<span class="ep-dot"></span>`;
      return `
        <div class="ep-row" data-a="pick-ep" data-key="${esc(e.ratingKey)}">
          <div class="ep-num">S${e.season}E${e.episode}</div>
          <div class="ep-body">
            <div class="ep-title">${esc(e.title)}</div>
            ${e.summary ? `<div class="ep-summary">${esc(e.summary)}</div>` : ""}
          </div>
          <div class="ep-right">
            <span>${mins}</span>
            ${marker}
          </div>
        </div>`;
    }).join("");
  }

  // ------------------------------------------------------------------ Playback entrypoints
  async _playMovie(key, title, durationMs = 0) {
    let durSec = durationMs ? durationMs / 1000 : 0;
    if (!durSec) {
      try {
        const meta = await this._getJson(`${API}/api/meta/${encodeURIComponent(key)}`);
        durSec = (meta.duration_ms || 0) / 1000;
        if (!title && meta.title) title = meta.title;
      } catch {}
    }
    this._nowPlaying = {
      key: String(key),
      title: title || "Movie",
      subtitle: "",
      durationSec: durSec,
      showKey: null,
      showMode: null,
    };
    this._enterPlayer(0);
  }

  async _playEpisode(showKey, showTitle, ep, mode = "next") {
    this._nowPlaying = {
      key: String(ep.ratingKey),
      title: showTitle || "TV Show",
      subtitle: `S${ep.season}E${ep.episode} · ${ep.title}`,
      durationSec: (ep.duration_ms || 0) / 1000,
      showKey: String(showKey),
      showMode: mode,
    };
    this._enterPlayer(0);
  }

  _enterPlayer(startAt = 0) {
    const np = this._nowPlaying;
    if (!np) return;
    this._pTitle.textContent = np.title;
    this._pSub.textContent = np.subtitle || "";
    this._nextBtn.classList.toggle("hidden", !np.showKey);
    this._durationSec = np.durationSec || 0;
    this._scrobbled = false;
    this._updateScrubUI(startAt);
    this._showScreen("player");
    this._begin(np.key, startAt, true);
  }

  // ------------------------------------------------------------------ Scrub bar
  _wireScrubBar() {
    let targetSec = 0;
    const calcSec = (clientX) => {
      const rect = this._scrubHit.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      return frac * (this._durationSec || 0);
    };

    this._scrubHit.addEventListener("pointerdown", (ev) => {
      if (!this._durationSec || !this._nowPlaying) return;
      this._scrubbing = true;
      this._scrubHit.setPointerCapture(ev.pointerId);
      targetSec = calcSec(ev.clientX);
      this._updateScrubUI(targetSec);
      this._wake();
    });

    this._scrubHit.addEventListener("pointermove", (ev) => {
      if (!this._scrubbing) return;
      targetSec = calcSec(ev.clientX);
      this._updateScrubUI(targetSec);
    });

    const commit = () => {
      if (!this._scrubbing) return;
      this._scrubbing = false;
      this._pausedAt = targetSec;
      this._begin(this._nowPlaying.key, targetSec, true);
    };
    this._scrubHit.addEventListener("pointerup", commit);
    this._scrubHit.addEventListener("pointercancel", () => { this._scrubbing = false; });
  }

  _updateScrubUI(curSec) {
    const dur = this._durationSec || 0;
    const pct = dur > 0 ? Math.max(0, Math.min(100, (curSec / dur) * 100)) : 0;
    this._scrubLeft.textContent = fmtTime(curSec);
    this._scrubRight.textContent = dur > 0 ? fmtTime(dur) : "--:--";
    this._scrubFill.style.width = `${pct.toFixed(2)}%`;
    this._scrubThumb.style.left = `${pct.toFixed(2)}%`;
  }

  // ------------------------------------------------------------------ Controls & Actions
  _wake() {
    this._pTop.classList.remove("hidden");
    this._pBottom.classList.remove("hidden");
    clearTimeout(this._hideTimer);
    this._hideTimer = setTimeout(() => {
      if (this._playing && !this._video.paused && !this._scrubbing && !this._syncOpen) {
        this._pTop.classList.add("hidden");
        this._pBottom.classList.add("hidden");
      }
    }, CONTROLS_HIDE_MS);
  }

  _say(msg) {
    if (this._statusEl) this._statusEl.textContent = msg;
  }

  _setToggleIcon() {
    if (this._toggleBtn) {
      this._toggleBtn.innerHTML = this._playing ? "&#10074;&#10074;" : "&#9654;";
    }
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
    if (this._syncReadout) {
      this._syncReadout.textContent = `trim ${this._trimMs >= 0 ? "+" : ""}${this._trimMs} ms`;
    }
  }

  async _getJson(url) {
    const r = await fetch(url, { cache: "no-store" });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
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

  async _fetchStatus() {
    try {
      const st = await this._getJson(`${API}/status`);
      if (st && st.volume != null) this._volume = st.volume;
      if (st && st.device_render_ms != null) this._deviceRenderMs = st.device_render_ms;
      this._updateStatus();
    } catch {}
  }

  async _action(a, el) {
    if (a === "tab") {
      this._activeSection = el.dataset.key;
      this._renderTabs();
      await this._loadItems(true);
      return;
    }
    if (a === "load-more") {
      await this._loadItems(false);
      return;
    }
    if (a === "pick-item") {
      const it = this._items[Number(el.dataset.idx)];
      if (!it) return;
      if (it.type === "show") await this._openShow(it.ratingKey, it.title);
      else await this._playMovie(it.ratingKey, it.title, it.duration_ms);
      return;
    }
    if (a === "show-back") {
      this._showScreen("browse");
      return;
    }
    if (a === "season") {
      this._activeSeason = Number(el.dataset.s);
      this._renderShowBrowser();
      return;
    }
    if (a === "pick-ep") {
      if (!this._showData) return;
      const ep = this._showData.episodes.find((x) => String(x.ratingKey) === String(el.dataset.key));
      if (ep) await this._playEpisode(this._showData.ratingKey, this._showData.title, ep, "next");
      return;
    }
    if (a === "show-next" || a === "show-shuffle") {
      if (!this._showData) return;
      const mode = a === "show-shuffle" ? "shuffle" : "next";
      const pick = await this._getJson(
        `${API}/api/show/${encodeURIComponent(this._showData.ratingKey)}/pick?mode=${mode}`
      );
      await this._playEpisode(pick.showKey, pick.showTitle, pick.episode, mode);
      return;
    }
    if (a === "player-back") {
      this._stopAll();
      this._showScreen("browse");
      return;
    }
    if (a === "toggle") {
      if (this._playing) this._pause();
      else if (this._nowPlaying) await this._begin(this._nowPlaying.key, this._pausedAt || 0, false);
      return;
    }
    if (a === "skip-" || a === "skip+") {
      if (!this._nowPlaying) return;
      const cur = this._playing
        ? (this._streamOffset + (this._video.currentTime || 0))
        : (this._pausedAt || 0);
      const target = Math.max(0, Math.min(this._durationSec || 1e9, cur + (a === "skip+" ? 30 : -30)));
      this._pausedAt = target;
      await this._begin(this._nowPlaying.key, target, true);
      return;
    }
    if (a === "next-ep") {
      const np = this._nowPlaying;
      if (!np || !np.showKey) return;
      const mode = np.showMode || "next";
      try {
        const pick = await this._getJson(
          `${API}/api/show/${encodeURIComponent(np.showKey)}/pick?mode=${mode}&exclude=${encodeURIComponent(np.key)}`
        );
        await this._playEpisode(pick.showKey, pick.showTitle || np.title, pick.episode, mode);
      } catch (e) {
        this._say("next failed: " + e.message);
      }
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
    if (a === "sync-toggle") {
      this._syncOpen = !this._syncOpen;
      this._syncBar.classList.toggle("hidden", !this._syncOpen);
      this._syncToggleBtn.classList.toggle("active", this._syncOpen);
      this._updateStatus();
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
      this._caltap.classList.add("hidden");
      this._stopAll();
      if (this._nowPlaying) this._enterPlayer(0);
      else this._showScreen("browse");
      return;
    }
  }

  // ------------------------------------------------------------------ AirPlay 2 Sync Engine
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
    if (bestRtt < Infinity) this._clockOffsetMs = bestOff;
  }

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
    if (f && (performance.now() - f.capturedPerf) < 1000) return f;
    return { mediaTime: this._video.currentTime, displayWallMs: Date.now() };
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

    if (!this._scrubbing) this._updateScrubUI(videoPos);

    if (!this._scrobbled && this._nowPlaying && this._durationSec > 60 && videoPos >= this._durationSec * 0.9) {
      this._scrobbled = true;
      this._post("/api/scrobble", { key: this._nowPlaying.key }).catch(() => {});
    }

    if (Math.abs(errMs) <= 25) {
      if (v.playbackRate !== 1) v.playbackRate = 1;
    } else if (Math.abs(errMs) <= 2500) {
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
        duration_sec: this._durationSec || null,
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

  _onEnded() {
    const pos = this._streamOffset + (this._video.currentTime || 0);
    const nearEnd = !this._durationSec || pos >= this._durationSec * 0.85;
    if (nearEnd && !this._scrobbled && this._nowPlaying && this._nowPlaying.key !== "synctest") {
      this._scrobbled = true;
      this._post("/api/scrobble", { key: this._nowPlaying.key }).catch(() => {});
    }
    this._stopAll();
    this._wake();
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
    this._say(reason || `paused at ${fmtTime(this._pausedAt)}`);
    this._wake();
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
    this._setToggleIcon();
    this._say("connecting…");
    this._wake();

    await this._syncClock(5);
    if (gen !== this._gen) return;

    const v = this._video;
    const isSynctest = name === "synctest";
    const baseSrc = `${API}/api/stream/${encodeURIComponent(name)}`;
    const wantUrl = isSynctest
      ? `${API}/api/synctest`
      : (resumeAt > 0 ? `${baseSrc}?t=${resumeAt.toFixed(2)}` : baseSrc);
    const canResumeInPlace = !forceSeek && !isSynctest && resumeAt > 0 && v.readyState >= 2
      && v.src && Math.abs((this._streamOffset + v.currentTime) - resumeAt) < 1.5;

    const np = this._nowPlaying;
    const titleStr = isSynctest ? "Sync Test" : (np ? (np.subtitle ? `${np.title} — ${np.subtitle}` : np.title) : "Skylight TV");

    let startResp;
    try {
      startResp = await this._post("/start", {
        name,
        offset_sec: resumeAt,
        defer: true,
        keyframe_seek: !canResumeInPlace && resumeAt > 0,
        speaker: this._config.speaker || undefined,
        title: titleStr,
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
    await this._begin("synctest", 0, true);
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
        `Measured ${skew >= 0 ? "+" : ""}${Math.round(skew)} ms → trim now ${this._trimMs >= 0 ? "+" : ""}${this._trimMs} ms (watch next pulse, or tap Done)`;
      this._updateStatus();
    } else {
      this._calinfo.textContent = "Tap saw flash first, then heard beep";
    }
  }

  static getStubConfig() {
    return { sections: ["2", "1"], pins: [] };
  }
}

customElements.define("skylight-tv-card", SkylightTvCard);
window.customCards = window.customCards || [];
window.customCards.push({
  type: "skylight-tv-card",
  name: "Skylight TV",
  description: "Plex TV & movie picker with AirPlay 2 synced playback on Sonos",
});
