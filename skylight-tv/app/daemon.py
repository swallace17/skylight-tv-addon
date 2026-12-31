#!/usr/bin/env python3
"""Skylight TV add-on daemon: Plex library, AirPlay 2 audio, remote bus & MCP.

Video strategy (zero CPU encoding on the HA VM):
  1. MP4/M4V/MOV + H.264 (t=0)  -> Range-aware HTTP passthrough from Plex
  2. H.264 in MKV (or seek t>0) -> zero-CPU stream-copy remux (-c:v copy -an)
  3. Non-H.264 (e.g. HEVC)      -> Plex universal transcoder -> zero-CPU remux to fMP4

Audio strategy (zero disk cache, instant start & seek):
  Plex HTTP -> ffmpeg (-ss <offset> [-noaccurate_seek] -vn -f s16le -ar 44100 -ac 2) -> cliairplay

Remote control & MCP:
  - Built-in Streamable HTTP MCP server at POST /mcp (JSON-RPC 2.0)
  - Long-poll command bus (/api/command + /api/command/claim) so agents or
    automations can launch/control playback on the Skylight wall panel directly.
"""
import http.client
import json
import os
import random
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

VERSION = "0.5.3"
PLEX_URL = os.environ.get("SKYLIGHT_PLEX_URL", "http://10.0.0.50:32400").rstrip("/")
PORT = int(os.environ.get("SKYLIGHT_TV_PORT", "8901"))
DATA = Path(os.environ.get("SKYLIGHT_TV_DATA", "/data"))
CARD_PATH = Path(os.environ.get("SKYLIGHT_TV_CARD", "/app/skylight-tv-card.js"))
CLI_BIN = Path(os.environ.get("SKYLIGHT_AIRPLAY_BIN", "/app/binaries/cliairplay"))


def _load_options() -> dict:
    p = DATA / "options.json"
    if p.exists():
        try:
            return json.loads(p.read_text() or "{}")
        except Exception:
            pass
    return {}


_OPTS = _load_options()


def _opt(env: str, key: str, default):
    return os.environ.get(env, _OPTS.get(key, default))


SPEAKER = str(_opt("SKYLIGHT_AIRPLAY_HOST", "speaker_host", "10.0.0.192"))
_VOLUME = max(0, min(100, int(_opt("SKYLIGHT_AIRPLAY_VOLUME", "volume", 50))))
_token_cfg = str(_opt("SKYLIGHT_TV_TOKEN", "token", "") or "")

SYNCTEST_PATH = DATA / "synctest_60s.mp4"
FIFO_PATH = DATA / "cmdpipe"
PLEX = urlparse(PLEX_URL)
PLEX_HOST, PLEX_PORT = PLEX.hostname, PLEX.port or 80
CHUNK = 64 * 1024

_LOCK = threading.Lock()
_START_LOCK = threading.Lock()
_PROC = None  # (ffmpeg, cli, fifo_fd)
_SEND_STATE = {
    "name": None,
    "title": None,
    "speaker": SPEAKER,
    "started_at": None,
    "offset_sec": 0.0,
    "audio_t0_ms": None,
    "go_pending": False,
    "lead_ms": 600,
    "device_render_ms": None,
    "shifted_ms": 0.0,
    "logs": [],
}
_HEARTBEAT = {
    "n": 0,
    "at_ms": None,
    "video_sec": None,
    "duration_sec": None,
    "playback_rate": 1.0,
    "latency_ms": None,
    "sync_err_ms": None,
    "raw_delta_ms": None,
}

# Remote command bus (long-poll + atomic claim for wall-panel clients)
_CMD_COND = threading.Condition()
_CMD_SEQ = 0
_CMD_QUEUE: list[dict] = []  # recent commands: {id, ts, claimed_by, payload}
_CLIENTS: dict[str, dict] = {}  # client_id -> {last_seen, path}

_RE_LATENCY = re.compile(r"\[STATUS\]\s+latency\s+.*lead_ms=(\d+).*device_render_ms=(-?\d+)")
_RE_STARTED = re.compile(r"\[STATUS\]\s+started\s+.*at_unix_ms=(\d+)")
_RE_ANCHOR_CORR = re.compile(
    r"\[STATUS\]\s+anchor_corrected\s+.*at_unix_ms=(\d+)(?:.*content_cut_ms=(\d+))?"
)
_RE_REANCHOR = re.compile(
    r"\[STATUS\]\s+REANCHOR\s+.*total_shifted_frames=(\d+).*sample_rate=(\d+)"
)


# ----------------------------------------------------------------- Command bus
def _prune_clients_locked(now: float):
    stale = [cid for cid, info in _CLIENTS.items() if now - info["last_seen"] > 45]
    for cid in stale:
        _CLIENTS.pop(cid, None)


def _active_clients_count() -> int:
    with _CMD_COND:
        _prune_clients_locked(time.time())
        return len(_CLIENTS)


def _push_command(payload: dict, wait_claim_sec: float = 2.5) -> dict:
    global _CMD_SEQ
    with _CMD_COND:
        _CMD_SEQ += 1
        cmd = {
            "id": _CMD_SEQ,
            "ts": time.time(),
            "claimed_by": None,
            "payload": payload,
        }
        _CMD_QUEUE.append(cmd)
        del _CMD_QUEUE[:-20]
        _CMD_COND.notify_all()
        if wait_claim_sec > 0:
            deadline = time.time() + wait_claim_sec
            while cmd["claimed_by"] is None:
                rem = deadline - time.time()
                if rem <= 0:
                    break
                _CMD_COND.wait(timeout=rem)
        _prune_clients_locked(time.time())
        return {
            "id": cmd["id"],
            "claimed": cmd["claimed_by"] is not None,
            "claimed_by": cmd["claimed_by"],
            "clients_connected": len(_CLIENTS),
        }


def _poll_commands(after_id: int, wait_sec: float, client_id: str | None, path: str | None) -> tuple[int, list[dict]]:
    now = time.time()
    with _CMD_COND:
        if client_id:
            _CLIENTS[client_id] = {"last_seen": now, "path": path or ""}
        _prune_clients_locked(now)
        # First poll with after_id < 0: return current cursor plus any fresh unclaimed command (<15s)
        if after_id < 0:
            fresh = [
                {"id": c["id"], **c["payload"]}
                for c in _CMD_QUEUE
                if c["claimed_by"] is None and (now - c["ts"]) < 15
            ]
            return _CMD_SEQ, fresh
        # If the add-on restarted while a client stayed open, reset its stale cursor
        if after_id > _CMD_SEQ:
            after_id = 0

        deadline = now + min(20.0, max(0.0, wait_sec))
        while True:
            hits = [
                {"id": c["id"], **c["payload"]}
                for c in _CMD_QUEUE
                if c["id"] > after_id and c["claimed_by"] is None and (time.time() - c["ts"]) < 60
            ]
            if hits:
                return _CMD_SEQ, hits
            rem = deadline - time.time()
            if rem <= 0:
                if client_id:
                    _CLIENTS[client_id] = {"last_seen": time.time(), "path": path or ""}
                return _CMD_SEQ, []
            _CMD_COND.wait(timeout=rem)


def _claim_command(cmd_id: int, client_id: str) -> bool:
    with _CMD_COND:
        for c in _CMD_QUEUE:
            if c["id"] == cmd_id:
                if c["claimed_by"] is None:
                    c["claimed_by"] = client_id
                    _CMD_COND.notify_all()
                    return True
                return c["claimed_by"] == client_id
        return False


# ----------------------------------------------------------------- Plex helpers
if _token_cfg and not _token_cfg.startswith("/"):
    _TOKEN = _token_cfg
    _TOKEN_PATH = None
    _TOKEN_MTIME = None
else:
    _TOKEN = None
    _TOKEN_MTIME = None
    _TOKEN_PATH = Path(_token_cfg or (DATA / "token"))


def token() -> str:
    global _TOKEN, _TOKEN_MTIME
    if _TOKEN_PATH is None:
        return _TOKEN or ""
    try:
        mtime = _TOKEN_PATH.stat().st_mtime
    except OSError:
        return _TOKEN or ""
    if _TOKEN is None or mtime != _TOKEN_MTIME:
        _TOKEN = _TOKEN_PATH.read_text().strip()
        _TOKEN_MTIME = mtime
    return _TOKEN


def plex_get_raw(path: str, params: dict | None = None, timeout: int = 30) -> tuple[int, str, bytes]:
    conn = http.client.HTTPConnection(PLEX_HOST, PLEX_PORT, timeout=timeout)
    query = {**(params or {}), "X-Plex-Token": token()}
    qs = "&".join(f"{quote(str(k))}={quote(str(v), safe='')}" for k, v in query.items())
    conn.request("GET", f"{path}?{qs}", headers={"Accept": "application/xml"})
    try:
        resp = conn.getresponse()
        body = resp.read()
        ctype = resp.getheader("Content-Type") or "application/octet-stream"
        return resp.status, ctype, body
    finally:
        conn.close()


def plex_get(path: str, params: dict | None = None) -> ET.Element:
    status, _, body = plex_get_raw(path, params)
    if status != 200:
        raise RuntimeError(f"plex api {status} for {path}")
    return ET.fromstring(body)


def list_sections() -> list[dict]:
    root = plex_get("/library/sections")
    return [
        {"key": s.get("key"), "title": s.get("title"), "type": s.get("type")}
        for s in root.findall(".//Directory")
        if s.get("type") in ("movie", "show")
    ]


def search_plex(query: str, section: str | None = None, limit: int = 20) -> list[dict]:
    q = (query or "").strip()
    results = []
    seen = set()
    if section:
        params = {"X-Plex-Container-Start": 0, "X-Plex-Container-Size": limit}
        if q:
            params["title"] = q
        root = plex_get(f"/library/sections/{section}/all", params)
        elements = list(root.findall("Directory")) + list(root.findall("Video"))
    else:
        if not q:
            return []
        root = plex_get("/hubs/search", {"query": q, "limit": limit})
        elements = list(root.findall(".//Directory")) + list(root.findall(".//Video"))

    for el in elements:
        t = el.get("type")
        rk = el.get("ratingKey")
        if t not in ("show", "movie", "episode") or not rk or rk in seen:
            continue
        seen.add(rk)
        item = {
            "ratingKey": rk,
            "type": t,
            "title": el.get("title") or "",
            "year": int(el.get("year")) if (el.get("year") and el.get("year").isdigit()) else None,
            "section": el.get("librarySectionID") or section,
        }
        if t == "show":
            item["episodes"] = int(el.get("leafCount") or 0)
            item["viewed"] = int(el.get("viewedLeafCount") or 0)
        elif t == "movie":
            item["duration_ms"] = int(el.get("duration") or 0)
            item["viewed"] = int(el.get("viewCount") or 0) > 0
        elif t == "episode":
            item["show_title"] = el.get("grandparentTitle") or ""
            item["season"] = int(el.get("parentIndex") or 0)
            item["episode"] = int(el.get("index") or 0)
            item["duration_ms"] = int(el.get("duration") or 0)
        results.append(item)
    return results


def item_meta(rating_key: str) -> dict:
    root = plex_get(f"/library/metadata/{rating_key}")
    vid = root.find(".//Video")
    dir_el = root.find(".//Directory")
    if vid is None and dir_el is not None and dir_el.get("type") == "show":
        return {
            "ratingKey": rating_key,
            "type": "show",
            "title": dir_el.get("title") or "",
            "episodes": int(dir_el.get("leafCount") or 0),
        }
    media = vid.find("Media") if vid is not None else root.find(".//Media")
    part = media.find("Part") if media is not None else None
    if part is None:
        raise RuntimeError(f"no playable part for {rating_key}")
    vcodec = (media.get("videoCodec") or "").lower()
    container = (media.get("container") or "").lower()
    bitrate = int(media.get("bitrate") or 0)
    # High-bitrate (>16 Mbps) Blu-ray remuxes choke tablet Wi-Fi/WebView; offload to Plex
    if bitrate <= 16000 and container in ("mp4", "m4v", "mov") and vcodec in ("h264", "avc"):
        mode = "direct"
    elif bitrate <= 16000 and vcodec in ("h264", "avc"):
        mode = "remux"
    else:
        mode = "plex_transcode"
    return {
        "ratingKey": rating_key,
        "type": vid.get("type") if vid is not None else "movie",
        "title": vid.get("title") if vid is not None else "",
        "show_title": vid.get("grandparentTitle") if vid is not None else None,
        "show_key": vid.get("grandparentRatingKey") if vid is not None else None,
        "season": int(vid.get("parentIndex")) if (vid is not None and vid.get("parentIndex") is not None) else None,
        "episode": int(vid.get("index")) if (vid is not None and vid.get("index") is not None) else None,
        "part_key": part.get("key"),
        "vcodec": vcodec,
        "acodec": (media.get("audioCodec") or "").lower(),
        "container": container,
        "bitrate_kbps": bitrate,
        "duration_ms": int((vid.get("duration") if vid is not None else None) or media.get("duration") or 0),
        "mode": mode,
    }


def show_episodes(show_key: str) -> dict:
    root = plex_get(f"/library/metadata/{show_key}/allLeaves")
    show_title = root.get("parentTitle") or ""
    episodes = []
    for v in root.findall(".//Video"):
        if not show_title:
            show_title = v.get("grandparentTitle") or ""
        season = int(v.get("parentIndex") or 0)
        ep_num = int(v.get("index") or 0)
        episodes.append({
            "ratingKey": v.get("ratingKey"),
            "title": v.get("title") or f"Episode {ep_num}",
            "season": season,
            "episode": ep_num,
            "duration_ms": int(v.get("duration") or 0),
            "viewed": int(v.get("viewCount") or 0) > 0,
            "viewOffset_ms": int(v.get("viewOffset") or 0),
            "summary": (v.get("summary") or "")[:220],
        })
    episodes.sort(key=lambda e: (e["season"], e["episode"]))
    seasons = sorted({e["season"] for e in episodes})
    return {
        "ratingKey": show_key,
        "title": show_title,
        "seasons": seasons,
        "episodes": episodes,
    }


def pick_episode(show_key: str, mode: str = "next", exclude: str | None = None) -> dict:
    data = show_episodes(show_key)
    eps = data["episodes"]
    if not eps:
        raise RuntimeError(f"no episodes for show {show_key}")
    regular = [e for e in eps if e["season"] > 0] or eps

    if mode == "shuffle":
        pool = [e for e in regular if e["ratingKey"] != exclude] or regular
        chosen = random.choice(pool)
    else:
        unplayed = [e for e in regular if not e["viewed"] and e["ratingKey"] != exclude]
        if unplayed:
            chosen = unplayed[0]
        elif exclude:
            idx = next((i for i, e in enumerate(regular) if e["ratingKey"] == exclude), -1)
            chosen = regular[(idx + 1) % len(regular)]
        else:
            chosen = regular[0]

    return {
        "showKey": show_key,
        "showTitle": data["title"],
        "mode": mode,
        "episode": chosen,
    }


def resolve_play_target(query_or_key: str, mode: str = "next") -> dict:
    """Resolve a Plex ratingKey or title search into a concrete playable item payload."""
    q = str(query_or_key or "").strip()
    if not q:
        raise RuntimeError("query_or_key is required")

    if q.isdigit():
        meta = item_meta(q)
        if meta.get("type") == "show":
            pick = pick_episode(q, mode=mode)
            ep = pick["episode"]
            return {
                "key": str(ep["ratingKey"]),
                "title": pick["showTitle"],
                "subtitle": f"S{ep['season']}E{ep['episode']} · {ep['title']}",
                "durationSec": (ep.get("duration_ms") or 0) / 1000.0,
                "showKey": str(q),
                "showMode": mode,
                "matched": pick["showTitle"],
            }
        sub = ""
        if meta.get("season") is not None and meta.get("episode") is not None:
            sub = f"S{meta['season']}E{meta['episode']} · {meta['title']}"
        return {
            "key": str(meta["ratingKey"]),
            "title": meta.get("show_title") or meta.get("title") or "Video",
            "subtitle": sub,
            "durationSec": (meta.get("duration_ms") or 0) / 1000.0,
            "showKey": str(meta["show_key"]) if meta.get("show_key") else None,
            "showMode": mode if meta.get("show_key") else None,
            "matched": meta.get("title"),
        }

    hits = search_plex(q, limit=25)
    if not hits:
        raise RuntimeError(f"No Plex titles matched '{q}'")
    ql = q.lower()
    # Rank: exact title match -> prefix match -> shows & movies before episodes -> earliest year
    def _rank(h):
        tl = h["title"].lower()
        exact = 0 if tl == ql else (1 if tl.startswith(ql) else 2)
        kind = 0 if h["type"] in ("show", "movie") else 1
        yr = h.get("year") or 9999
        return (exact, kind, yr, len(tl))

    hits.sort(key=_rank)
    best = hits[0]
    res = resolve_play_target(best["ratingKey"], mode=mode)
    res["alternatives"] = [
        {"ratingKey": h["ratingKey"], "type": h["type"], "title": h["title"], "year": h.get("year")}
        for h in hits[1:5]
    ]
    return res


def plex_transcode_url(rating_key: str, start_sec: float = 0.0) -> str:
    sess = uuid.uuid4().hex
    params = {
        "path": f"/library/metadata/{rating_key}",
        "mediaIndex": "0",
        "partIndex": "0",
        "protocol": "http",
        "fastSeek": "1",
        "directPlay": "0",
        "directStream": "1",
        "offset": str(max(0, int(start_sec))),
        "videoQuality": "85",
        "videoResolution": "1920x1080",
        "maxVideoBitrate": "6000",
        "videoCodec": "h264",
        "audioCodec": "aac",
        "audioChannels": "2",
        "session": sess,
        "X-Plex-Session-Identifier": sess,
        "X-Plex-Client-Identifier": "skylight-tv-video",
        "X-Plex-Product": "SkylightTV-Video",
        "X-Plex-Platform": "Chrome",
        "X-Plex-Token": token(),
    }
    qs = "&".join(f"{quote(k)}={quote(v, safe='')}" for k, v in params.items())
    return f"http://{PLEX_HOST}:{PLEX_PORT}/video/:/transcode/universal/start.mp4?{qs}"


def ensure_synctest() -> Path:
    if SYNCTEST_PATH.exists():
        return SYNCTEST_PATH
    DATA.mkdir(parents=True, exist_ok=True)
    tmp = SYNCTEST_PATH.with_suffix(".tmp.mp4")
    subprocess.run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=black:s=640x360:r=30:d=60",
        "-f", "lavfi", "-i",
        "aevalsrc='if(lt(mod(t,2),0.12),0.5*sin(2*PI*880*t),0)':s=44100:d=60",
        "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='lt(mod(t,2),0.15)'",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "128k",
        "-movflags", "+faststart", "-shortest", str(tmp),
    ], check=True)
    tmp.replace(SYNCTEST_PATH)
    return SYNCTEST_PATH


# --------------------------------------------------------------- AirPlay sender
def _audio_pos_at_ms(now_ms: int) -> float | None:
    t0 = _SEND_STATE.get("audio_t0_ms")
    if _PROC is None or t0 is None:
        return None
    offset = _SEND_STATE.get("offset_sec") or 0.0
    shifted = _SEND_STATE.get("shifted_ms") or 0.0
    return offset + (now_ms - t0 - shifted) / 1000.0


def _write_fifo(fifo_fd: int, text: str) -> bool:
    try:
        os.write(fifo_fd, text.encode())
        return True
    except OSError:
        return False


def _set_volume(vol: int) -> dict:
    global _VOLUME
    v = max(0, min(100, int(vol)))
    with _LOCK:
        _VOLUME = v
        live = False
        if _PROC is not None:
            live = _write_fifo(_PROC[2], f"VOLUME={v}\n")
    return {"ok": True, "volume": v, "applied_live": live}


def _kill_pipeline(ffmpeg, cli, fifo_fd):
    for p in (cli, ffmpeg):
        if p is not None:
            try:
                p.terminate()
            except Exception:
                pass
    for p in (cli, ffmpeg):
        if p is not None:
            try:
                p.wait(timeout=3)
            except Exception:
                try:
                    p.kill()
                    p.wait(timeout=3)
                except Exception:
                    pass
    if fifo_fd is not None:
        try:
            os.close(fifo_fd)
        except Exception:
            pass
    try:
        FIFO_PATH.unlink(missing_ok=True)
    except Exception:
        pass


def _kill_sender():
    global _PROC
    with _LOCK:
        proc = _PROC
        _PROC = None
        _SEND_STATE.update(
            name=None, title=None, started_at=None, offset_sec=0.0,
            audio_t0_ms=None, go_pending=False, shifted_ms=0.0,
        )
    if proc:
        _kill_pipeline(*proc)


def _spawn_sender(
    name: str,
    offset_sec: float = 0.0,
    volume: int | None = None,
    defer: bool = False,
    speaker: str | None = None,
    title: str | None = None,
    keyframe_seek: bool = False,
):
    global _PROC, _VOLUME
    if volume is not None:
        _VOLUME = max(0, min(100, int(volume)))
    vol = _VOLUME
    target_speaker = str(speaker or SPEAKER)

    use_keyframe_seek = False
    if name == "synctest":
        src_args = ["-i", str(ensure_synctest())]
    else:
        meta = item_meta(name)
        use_keyframe_seek = bool(keyframe_seek and meta.get("mode") in ("direct", "remux"))
        url = f"http://{PLEX_HOST}:{PLEX_PORT}{meta['part_key']}"
        audio_sess = uuid.uuid4().hex
        src_args = [
            "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "2",
            "-headers", (
                f"X-Plex-Token: {token()}\r\n"
                f"X-Plex-Client-Identifier: skylight-tv-audio\r\n"
                f"X-Plex-Session-Identifier: {audio_sess}\r\n"
            ),
            "-i", url,
        ]

    seek = ["-ss", f"{offset_sec:.3f}"] if offset_sec > 0 else []
    if seek and use_keyframe_seek:
        seek.append("-noaccurate_seek")

    FIFO_PATH.unlink(missing_ok=True)
    os.mkfifo(FIFO_PATH)
    fifo_fd = os.open(FIFO_PATH, os.O_RDWR)

    prefix = [] if hasattr(os, "geteuid") and os.geteuid() == 0 else ["sudo", "-n"]
    ffmpeg = subprocess.Popen(
        ["ffmpeg", "-hide_banner", "-loglevel", "error"]
        + seek + src_args
        + ["-vn", "-f", "s16le", "-ar", "44100", "-ac", "2", "-"],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    )

    logs: list[str] = []
    connected = threading.Event()
    lead_info = {"lead_ms": 600, "device_render_ms": None}

    cli = subprocess.Popen(
        prefix + [
            str(CLI_BIN), "--protocol", "airplay2", "--ptp",
            "--port", "7000", "--volume", str(vol),
            "--client-name", "Skylight TV",
            "--cmdpipe", str(FIFO_PATH), target_speaker,
        ],
        stdin=ffmpeg.stdout,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    ffmpeg.stdout.close()
    this_proc = (ffmpeg, cli, fifo_fd)

    def _read_cli(pipe):
        global _PROC
        for raw in iter(pipe.readline, b""):
            line = raw.decode(errors="replace").rstrip()
            logs.append(line)
            del logs[:-40]
            if "[STATUS] connected" in line:
                connected.set()
            m = _RE_LATENCY.search(line)
            if m:
                lead_info["lead_ms"] = int(m.group(1))
                lead_info["device_render_ms"] = int(m.group(2))
                with _LOCK:
                    if _PROC is this_proc:
                        _SEND_STATE["lead_ms"] = lead_info["lead_ms"]
                        _SEND_STATE["device_render_ms"] = lead_info["device_render_ms"]
            m = _RE_STARTED.search(line)
            if m:
                at_u = int(m.group(1))
                with _LOCK:
                    if _PROC is this_proc:
                        _SEND_STATE["audio_t0_ms"] = at_u
            m = _RE_ANCHOR_CORR.search(line)
            if m:
                at_u = int(m.group(1))
                cut_u = int(m.group(2) or 0)
                with _LOCK:
                    if _PROC is this_proc:
                        _SEND_STATE["audio_t0_ms"] = at_u
                        if cut_u:
                            _SEND_STATE["offset_sec"] = (_SEND_STATE.get("offset_sec") or 0.0) + cut_u / 1000.0
            m = _RE_REANCHOR.search(line)
            if m:
                frames, sr = int(m.group(1)), int(m.group(2))
                if sr > 0:
                    with _LOCK:
                        if _PROC is this_proc:
                            _SEND_STATE["shifted_ms"] = frames * 1000.0 / sr
        with _LOCK:
            if _PROC is this_proc:
                _PROC = None
                _SEND_STATE["go_pending"] = False

    threading.Thread(target=_read_cli, args=(cli.stdout,), daemon=True).start()

    if not connected.wait(timeout=20):
        tail = "\n".join(logs[-10:])
        _kill_pipeline(ffmpeg, cli, fifo_fd)
        raise RuntimeError(f"sender did not connect: {tail}")

    with _LOCK:
        _PROC = this_proc
        _SEND_STATE.update(
            name=name,
            title=title,
            speaker=target_speaker,
            started_at=time.time(),
            offset_sec=offset_sec,
            audio_t0_ms=None,
            go_pending=defer,
            lead_ms=lead_info["lead_ms"],
            device_render_ms=lead_info["device_render_ms"],
            shifted_ms=0.0,
            logs=logs,
        )
        if title:
            clean_title = str(title).replace("\n", " ").replace("\r", " ")
            _write_fifo(fifo_fd, f"TITLE={clean_title}\nARTIST=Skylight TV\n")
        if not defer:
            at_ms = int(time.time() * 1000) + lead_info["lead_ms"]
            _SEND_STATE["audio_t0_ms"] = at_ms
            _write_fifo(fifo_fd, f"START_UNIX_MS={at_ms}\nACTION=START\n")

    if defer:
        def _fail_safe():
            time.sleep(15)
            with _LOCK:
                if _PROC is this_proc and _SEND_STATE.get("go_pending"):
                    at_ms = int(time.time() * 1000) + _SEND_STATE["lead_ms"]
                    _SEND_STATE["go_pending"] = False
                    _SEND_STATE["audio_t0_ms"] = at_ms
                    _write_fifo(fifo_fd, f"START_UNIX_MS={at_ms}\nACTION=START\n")
        threading.Thread(target=_fail_safe, daemon=True).start()


def _status_snapshot(include_logs: bool = False) -> dict:
    now_ms = int(time.time() * 1000)
    with _LOCK:
        st = {
            "version": VERSION,
            "running": _PROC is not None,
            "name": _SEND_STATE["name"],
            "title": _SEND_STATE["title"],
            "speaker": _SEND_STATE.get("speaker") or SPEAKER,
            "volume": _VOLUME,
            "offset_sec": _SEND_STATE["offset_sec"],
            "audio_t0_ms": _SEND_STATE["audio_t0_ms"],
            "go_pending": _SEND_STATE["go_pending"],
            "lead_ms": _SEND_STATE["lead_ms"],
            "device_render_ms": _SEND_STATE["device_render_ms"],
            "shifted_ms": _SEND_STATE["shifted_ms"],
            "audio_pos_sec": _audio_pos_at_ms(now_ms),
            "server_ms": now_ms,
            "heartbeats": _HEARTBEAT["n"],
            "video_sec": _HEARTBEAT["video_sec"],
            "duration_sec": _HEARTBEAT["duration_sec"],
            "video_age_ms": (now_ms - _HEARTBEAT["at_ms"]) if _HEARTBEAT["at_ms"] else None,
            "playback_rate": _HEARTBEAT["playback_rate"],
            "latency_ms": _HEARTBEAT["latency_ms"],
            "sync_err_ms": _HEARTBEAT["sync_err_ms"],
            "raw_delta_ms": _HEARTBEAT["raw_delta_ms"],
            "clients_connected": _active_clients_count(),
        }
        if include_logs:
            st["logs"] = list(_SEND_STATE["logs"])
        return st


# ----------------------------------------------------------- Streamable HTTP MCP
MCP_TOOLS = [
    {
        "name": "search_library",
        "description": "Search the Plex Movies and TV Shows libraries (or list sections when query is omitted).",
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Title search query (e.g. 'Scooby', 'Curious George', 'Toy Story'). Omit to list library sections."},
                "section": {"type": "string", "description": "Optional Plex section ID ('1' = Movies, '2' = TV Shows)."},
                "limit": {"type": "integer", "description": "Max results (default 20).", "default": 20},
            },
        },
    },
    {
        "name": "list_episodes",
        "description": "List seasons and episodes for a Plex TV show by its ratingKey.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "show_key": {"type": "string", "description": "Plex ratingKey of the TV show (e.g. '67729' for Curious George)."},
                "season": {"type": "integer", "description": "Optional season number filter."},
                "unplayed_only": {"type": "boolean", "description": "If true, return only unwatched episodes."},
            },
            "required": ["show_key"],
        },
    },
    {
        "name": "play",
        "description": (
            "Play a Plex movie, TV episode, or TV show directly on the Skylight wall panel "
            "with synced AirPlay 2 audio on Sonos. Automatically switches the wall panel to the TV tab. "
            "Accepts either a Plex ratingKey OR a title query (e.g. 'Curious George', 'Scooby-Doo, Where Are You!', 'Tom and Jerry', '13 Going on 30')."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Plex ratingKey OR movie/show title to play."},
                "mode": {
                    "type": "string",
                    "enum": ["next", "shuffle"],
                    "description": "For TV shows: 'next' plays the next unplayed episode (default); 'shuffle' plays a random regular episode.",
                    "default": "next",
                },
                "offset_sec": {"type": "number", "description": "Optional start offset in seconds (default 0)."},
                "volume": {"type": "integer", "description": "Optional AirPlay speaker volume 0-100."},
            },
            "required": ["query"],
        },
    },
    {
        "name": "control",
        "description": "Control Skylight TV playback on the wall panel: pause, resume, stop, next episode, seek, skip (+/- seconds), set volume (0-100), or open browse view.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["pause", "resume", "stop", "next", "seek", "skip", "volume", "browse"],
                    "description": "Playback control action.",
                },
                "value": {
                    "description": "Optional value: seconds for 'seek'/'skip', 0-100 for 'volume', or show ratingKey / 'library' for 'browse'.",
                },
            },
            "required": ["action"],
        },
    },
    {
        "name": "status",
        "description": "Get live Skylight TV playback status, current title, position, volume, sync error, and connected panel count.",
        "inputSchema": {"type": "object", "properties": {}},
    },
]


def _execute_mcp_tool(name: str, args: dict) -> dict:
    if name == "search_library":
        q = (args.get("query") or "").strip()
        sec = args.get("section")
        if not q and not sec:
            return {"sections": list_sections()}
        limit = max(1, min(60, int(args.get("limit") or 20)))
        items = search_plex(q, section=str(sec) if sec else None, limit=limit)
        return {"count": len(items), "items": items}

    if name == "list_episodes":
        show_key = str(args.get("show_key") or "")
        data = show_episodes(show_key)
        eps = data["episodes"]
        if args.get("season") is not None:
            eps = [e for e in eps if e["season"] == int(args["season"])]
        if args.get("unplayed_only"):
            eps = [e for e in eps if not e["viewed"]]
        return {
            "showKey": data["ratingKey"],
            "title": data["title"],
            "seasons": data["seasons"],
            "count": len(eps),
            "episodes": eps[:80],
        }

    if name == "play":
        query = args.get("query") or args.get("key") or ""
        mode = str(args.get("mode") or "next")
        offset_sec = max(0.0, float(args.get("offset_sec") or 0.0))
        vol = args.get("volume")
        if vol is not None:
            _set_volume(int(vol))
        target = resolve_play_target(query, mode=mode)
        delivery = _push_command({
            "action": "play",
            "item": {
                "key": target["key"],
                "title": target["title"],
                "subtitle": target["subtitle"],
                "durationSec": target["durationSec"],
                "showKey": target["showKey"],
                "showMode": target["showMode"],
            },
            "offset_sec": offset_sec,
            "volume": int(vol) if vol is not None else None,
        }, wait_claim_sec=3.0)
        return {
            "ok": True,
            "playing": {
                "key": target["key"],
                "title": target["title"],
                "subtitle": target["subtitle"],
                "duration_sec": round(target["durationSec"], 1),
                "mode": target["showMode"],
                "offset_sec": offset_sec,
                "volume": _VOLUME,
            },
            "panel": delivery,
            **({"alternatives": target["alternatives"]} if target.get("alternatives") else {}),
        }

    if name == "control":
        action = str(args.get("action") or "")
        val = args.get("value")
        if action == "volume":
            if val is None:
                raise RuntimeError("volume action requires value (0-100)")
            res = _set_volume(int(val))
            _push_command({"action": "volume", "value": res["volume"]}, wait_claim_sec=0.5)
            return res
        if action == "stop":
            with _START_LOCK:
                _kill_sender()
            delivery = _push_command({"action": "stop"}, wait_claim_sec=1.5)
            return {"ok": True, "action": "stop", "panel": delivery}
        if action in ("pause", "resume", "next", "seek", "skip", "browse"):
            delivery = _push_command({"action": action, "value": val}, wait_claim_sec=2.0)
            return {"ok": True, "action": action, "value": val, "panel": delivery}
        raise RuntimeError(f"unknown control action: {action}")

    if name == "status":
        return _status_snapshot(include_logs=False)

    raise RuntimeError(f"unknown tool: {name}")


def _handle_mcp_rpc(msg: dict) -> dict | None:
    """Process one JSON-RPC 2.0 MCP message; returns response dict or None for notifications."""
    rpc_id = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}

    # Notifications (no id) get 202 Accepted with no JSON-RPC response body
    if rpc_id is None:
        return None

    try:
        if method == "initialize":
            client_ver = params.get("protocolVersion") or "2025-03-26"
            ver = client_ver if client_ver in ("2024-11-05", "2025-03-26", "2025-06-18") else "2025-03-26"
            return {
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "protocolVersion": ver,
                    "capabilities": {"tools": {"listChanged": False}},
                    "serverInfo": {"name": "skylight-tv", "version": VERSION},
                },
            }
        if method == "ping":
            return {"jsonrpc": "2.0", "id": rpc_id, "result": {}}
        if method == "tools/list":
            return {"jsonrpc": "2.0", "id": rpc_id, "result": {"tools": MCP_TOOLS}}
        if method == "tools/call":
            tname = params.get("name") or ""
            targs = params.get("arguments") or {}
            try:
                out = _execute_mcp_tool(tname, targs)
                return {
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": {
                        "content": [{"type": "text", "text": json.dumps(out, indent=2)}],
                        "isError": False,
                    },
                }
            except Exception as exc:
                return {
                    "jsonrpc": "2.0",
                    "id": rpc_id,
                    "result": {
                        "content": [{"type": "text", "text": f"Error: {exc}"}],
                        "isError": True,
                    },
                }
        return {
            "jsonrpc": "2.0",
            "id": rpc_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }
    except Exception as exc:
        return {
            "jsonrpc": "2.0",
            "id": rpc_id,
            "error": {"code": -32603, "message": str(exc)},
        }


# ------------------------------------------------------------------ HTTP server
class Handler(BaseHTTPRequestHandler):
    server_version = f"SkylightTV/{VERSION}"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, DELETE, OPTIONS")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def do_DELETE(self):
        if urlparse(self.path).path == "/mcp":
            self.send_response(204)
            self._cors()
            self.end_headers()
            return
        self._json(404, {"error": "not found"})

    def _send(self, status, body=b"", ctype="application/json", extra=None):
        self.send_response(status)
        if ctype:
            self.send_header("Content-Type", ctype)
        self._cors()
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD" and body:
            self.wfile.write(body)

    def _json(self, status, obj):
        self._send(status, json.dumps(obj).encode())

    def _body(self) -> dict:
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def _forward(self, path: str):
        qs = f"X-Plex-Token={quote(token())}"
        conn = http.client.HTTPConnection(PLEX_HOST, PLEX_PORT, timeout=60)
        fwd_hdrs = {
            k: v for k, v in self.headers.items()
            if k.lower() not in ("host", "connection")
        }
        conn.request(self.command, f"{path}?{qs}", headers=fwd_hdrs)
        resp = conn.getresponse()
        keep = ("content-type", "content-range", "accept-ranges", "content-length")
        try:
            self.send_response(resp.status)
            self._cors()
            for k, v in resp.getheaders():
                if k.lower() in keep:
                    self.send_header(k, v)
            self.end_headers()
            while True:
                chunk = resp.read(CHUNK)
                if not chunk:
                    break
                if self.command != "HEAD":
                    self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            conn.close()

    def _send_file(self, path: Path, ctype="video/mp4"):
        size = path.stat().st_size
        start, end = 0, size - 1
        rng = self.headers.get("Range")
        if rng and rng.startswith("bytes="):
            spec = rng[6:].split("-")
            if spec[0]:
                start = int(spec[0])
                end = int(spec[1]) if len(spec) > 1 and spec[1] else size - 1
            end = min(end, size - 1)
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        else:
            self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        self._cors()
        self.end_headers()
        with path.open("rb") as fh:
            fh.seek(start)
            remaining = end - start + 1
            while remaining > 0:
                chunk = fh.read(min(CHUNK, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                if self.command != "HEAD":
                    self.wfile.write(chunk)

    def _send_pipe(self, argv: list[str], ctype="video/mp4"):
        if self.command == "HEAD":
            self._send(200, ctype=ctype, extra={"Cache-Control": "no-cache"})
            return
        proc = subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self._cors()
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.close_connection = True
        self.end_headers()
        try:
            while True:
                chunk = proc.stdout.read(CHUNK)
                if not chunk:
                    break
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            try:
                proc.terminate()
                proc.wait(timeout=2)
            except Exception:
                try:
                    proc.kill()
                    proc.wait(timeout=2)
                except Exception:
                    pass

    def _send_video(self, rating_key: str, start_sec: float = 0.0):
        meta = item_meta(rating_key)
        if meta["mode"] == "direct" and start_sec <= 0:
            self._forward(meta["part_key"])
            return
        if meta["mode"] in ("direct", "remux"):
            url = f"http://{PLEX_HOST}:{PLEX_PORT}{meta['part_key']}"
            seek = ["-ss", f"{start_sec:.3f}", "-noaccurate_seek"] if start_sec > 0 else []
            argv = [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "2",
                "-headers", f"X-Plex-Token: {token()}\r\n",
                *seek, "-i", url,
                "-c:v", "copy", "-an",
                "-movflags", "frag_keyframe+empty_moov+default_base_moof",
                "-f", "mp4", "pipe:1",
            ]
        else:
            url = plex_transcode_url(rating_key, start_sec)
            argv = [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-i", url,
                "-c:v", "copy", "-an",
                "-movflags", "frag_keyframe+empty_moov+default_base_moof",
                "-f", "mp4", "pipe:1",
            ]
        self._send_pipe(argv)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        parsed = urlparse(self.path)
        route = parsed.path
        qs = {k: v[0] for k, v in parse_qs(parsed.query).items()}
        try:
            if route == "/mcp":
                self._send(405, b"", ctype="", extra={"Allow": "POST, DELETE, OPTIONS"})
            elif route == "/ping":
                self._json(200, {"server_ms": int(time.time() * 1000)})
            elif route == "/health":
                self._json(200, {"ok": True, "version": VERSION, "plex": PLEX_URL, "mcp": "/mcp"})
            elif route == "/skylight-tv-card.js":
                self._send(200, CARD_PATH.read_bytes(), ctype="text/javascript",
                           extra={"Cache-Control": "no-cache"})
            elif route == "/status":
                self._json(200, _status_snapshot(include_logs=bool(qs.get("logs"))))
            elif route == "/api/command":
                after = int(qs.get("after") or -1)
                wait = float(qs.get("wait") or 15)
                cid = qs.get("client")
                cpath = qs.get("path")
                seq, cmds = _poll_commands(after, wait, cid, cpath)
                self._json(200, {"seq": seq, "commands": cmds})
            elif route == "/api/sections":
                self._json(200, {"sections": list_sections()})
            elif route == "/api/items":
                sec = qs.get("section")
                if not sec:
                    self._json(200, {"sections": list_sections(), "items": [], "total": 0})
                    return
                start = max(0, int(qs.get("start") or 0))
                size = max(1, min(120, int(qs.get("size") or 60)))
                params = {
                    "X-Plex-Container-Start": start,
                    "X-Plex-Container-Size": size,
                }
                q = (qs.get("q") or "").strip()
                if q:
                    params["title"] = q
                root = plex_get(f"/library/sections/{sec}/all", params)
                total = int(root.get("totalSize") or root.get("size") or 0)
                items = []
                for el in list(root.findall("Directory")) + list(root.findall("Video")):
                    t = el.get("type")
                    if t == "show":
                        items.append({
                            "ratingKey": el.get("ratingKey"),
                            "type": "show",
                            "title": el.get("title") or "",
                            "year": el.get("year"),
                            "episodes": int(el.get("leafCount") or 0),
                            "viewed": int(el.get("viewedLeafCount") or 0),
                        })
                    elif t == "movie":
                        media = el.find("Media")
                        items.append({
                            "ratingKey": el.get("ratingKey"),
                            "type": "movie",
                            "title": el.get("title") or "",
                            "year": el.get("year"),
                            "duration_ms": int(el.get("duration") or 0),
                            "viewed": int(el.get("viewCount") or 0) > 0,
                            "videoCodec": media.get("videoCodec") if media is not None else None,
                        })
                self._json(200, {
                    "section": sec,
                    "title": root.get("librarySectionTitle") or "",
                    "total": total,
                    "start": start,
                    "size": size,
                    "items": items,
                })
            elif route.startswith("/api/show/") and route.endswith("/episodes"):
                key = route.split("/")[3]
                self._json(200, show_episodes(key))
            elif route.startswith("/api/show/") and route.endswith("/pick"):
                key = route.split("/")[3]
                mode = qs.get("mode") or "next"
                exclude = qs.get("exclude")
                self._json(200, pick_episode(key, mode=mode, exclude=exclude))
            elif route.startswith("/api/poster/"):
                key = route.rsplit("/", 1)[-1]
                w = max(80, min(600, int(qs.get("w") or 300)))
                h = int(w * 1.5)
                status, ctype, data = plex_get_raw("/photo/:/transcode", {
                    "width": w,
                    "height": h,
                    "minSize": 1,
                    "upscale": 1,
                    "url": f"/library/metadata/{key}/thumb",
                }, timeout=15)
                if status == 200:
                    self._send(200, data, ctype=ctype,
                               extra={"Cache-Control": "public, max-age=86400"})
                else:
                    self._send(404, b"")
            elif route.startswith("/api/meta/"):
                key = route.rsplit("/", 1)[-1]
                self._json(200, item_meta(key))
            elif route.startswith("/api/stream/"):
                key = route.rsplit("/", 1)[-1]
                start_sec = max(0.0, float(qs.get("t") or 0.0))
                self._send_video(key, start_sec)
            elif route == "/api/synctest":
                self._send_file(ensure_synctest())
            else:
                self._json(404, {"error": "not found"})
        except Exception as exc:
            self._json(502, {"error": str(exc)})

    def do_POST(self):
        route = urlparse(self.path).path
        try:
            body = self._body()
        except Exception:
            body = {}
        try:
            if route == "/mcp":
                if isinstance(body, list):
                    resps = [r for m in body if (r := _handle_mcp_rpc(m)) is not None]
                    if not resps:
                        self._send(202, b"", ctype="")
                    else:
                        self._json(200, resps)
                else:
                    resp = _handle_mcp_rpc(body)
                    if resp is None:
                        self._send(202, b"", ctype="")
                    else:
                        self._json(200, resp)
            elif route == "/api/command":
                action = body.get("action")
                if action == "play" and body.get("query") and not body.get("item"):
                    res = _execute_mcp_tool("play", body)
                    self._json(200, res)
                elif action in ("pause", "resume", "stop", "next", "seek", "skip", "volume", "browse"):
                    res = _execute_mcp_tool("control", body)
                    self._json(200, res)
                else:
                    delivery = _push_command(body, wait_claim_sec=2.0)
                    self._json(200, {"ok": True, "panel": delivery})
            elif route == "/api/command/claim":
                cid = str(body.get("client") or "unknown")
                cmd_id = int(body.get("id") or 0)
                won = _claim_command(cmd_id, cid)
                self._json(200, {"ok": True, "claimed": won})
            elif route == "/api/scrobble":
                key = str(body.get("key") or "")
                if not key:
                    raise RuntimeError("key required")
                status, _, _ = plex_get_raw("/:/scrobble", {
                    "key": key,
                    "identifier": "com.plexapp.plugins.library",
                })
                self._json(200, {"ok": status == 200, "status": status})
            elif route == "/heartbeat":
                now_ms = int(time.time() * 1000)
                vid = body.get("video")
                with _LOCK:
                    ap = _audio_pos_at_ms(now_ms)
                    raw_delta = round((ap - vid) * 1000.0) if (ap is not None and vid is not None) else None
                    _HEARTBEAT.update(
                        n=_HEARTBEAT["n"] + 1,
                        at_ms=now_ms,
                        video_sec=vid,
                        duration_sec=body.get("duration_sec"),
                        playback_rate=body.get("playback_rate", 1.0),
                        latency_ms=body.get("latency_ms"),
                        sync_err_ms=body.get("sync_err_ms"),
                        raw_delta_ms=raw_delta,
                    )
                    resp = {
                        "ok": True,
                        "running": _PROC is not None,
                        "server_ms": now_ms,
                        "audio_t0_ms": _SEND_STATE["audio_t0_ms"],
                        "offset_sec": _SEND_STATE["offset_sec"],
                        "shifted_ms": _SEND_STATE["shifted_ms"],
                        "device_render_ms": _SEND_STATE["device_render_ms"] or 0,
                        "volume": _VOLUME,
                    }
                self._json(200, resp)
            elif route == "/start":
                with _START_LOCK:
                    with _LOCK:
                        _HEARTBEAT.update(
                            n=0, at_ms=None, video_sec=None, playback_rate=1.0,
                            latency_ms=None, sync_err_ms=None, raw_delta_ms=None,
                        )
                    _kill_sender()
                    _spawn_sender(
                        name=str(body.get("name") or ""),
                        offset_sec=max(0.0, float(body.get("offset_sec") or 0.0)),
                        volume=body.get("volume"),
                        defer=bool(body.get("defer")),
                        speaker=body.get("speaker"),
                        title=body.get("title"),
                        keyframe_seek=bool(body.get("keyframe_seek")),
                    )
                with _LOCK:
                    resp = {
                        "ok": True,
                        "name": _SEND_STATE["name"],
                        "offset_sec": _SEND_STATE["offset_sec"],
                        "audio_t0_ms": _SEND_STATE["audio_t0_ms"],
                        "go_pending": _SEND_STATE["go_pending"],
                        "lead_ms": _SEND_STATE["lead_ms"],
                        "device_render_ms": _SEND_STATE["device_render_ms"],
                        "volume": _VOLUME,
                        "server_ms": int(time.time() * 1000),
                    }
                self._json(200, resp)
            elif route == "/go":
                now_ms = int(time.time() * 1000)
                with _LOCK:
                    if not _PROC or not _SEND_STATE.get("go_pending"):
                        raise RuntimeError("no start pending")
                    lead = _SEND_STATE["lead_ms"] or 600
                    if body.get("at_ms") is not None:
                        at_ms = max(now_ms + 150, int(body["at_ms"]))
                    else:
                        in_ms = max(150, int(body.get("in_ms") or lead))
                        at_ms = now_ms + in_ms
                    _SEND_STATE["go_pending"] = False
                    _SEND_STATE["audio_t0_ms"] = at_ms
                    _write_fifo(_PROC[2], f"START_UNIX_MS={at_ms}\nACTION=START\n")
                    resp = {
                        "ok": True,
                        "audio_t0_ms": at_ms,
                        "offset_sec": _SEND_STATE["offset_sec"],
                        "shifted_ms": _SEND_STATE["shifted_ms"],
                        "device_render_ms": _SEND_STATE["device_render_ms"] or 0,
                        "server_ms": now_ms,
                    }
                self._json(200, resp)
            elif route == "/volume":
                if body.get("volume") is None:
                    raise RuntimeError("volume required (0-100)")
                self._json(200, _set_volume(int(body["volume"])))
            elif route == "/stop":
                with _START_LOCK:
                    _kill_sender()
                self._json(200, {"ok": True})
            else:
                self._json(404, {"error": "not found"})
        except Exception as exc:
            self._json(502, {"error": str(exc)})


def _cleanup_legacy_files():
    shutil.rmtree(DATA / "audio-cache", ignore_errors=True)
    (DATA / "synctest.mp4").unlink(missing_ok=True)


if __name__ == "__main__":
    DATA.mkdir(parents=True, exist_ok=True)
    _cleanup_legacy_files()
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    sys.stderr.write(
        f"skylight-tv {VERSION} on :{PORT} (plex={PLEX_URL}, speaker={SPEAKER}, vol={_VOLUME}, mcp=/mcp)\n"
    )
    server.serve_forever()
