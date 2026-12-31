#!/usr/bin/env python3
"""Skylight TV add-on daemon: the whole flow in one HA-managed process.

Merges the Plex bridge (token-holding, Range-aware video, audio cache,
synctest assets, card module) and the AirPlay audio sender (heartbeat
endpoint + managed airplay-cli pipeline) into a single service so the
entire Skylight TV flow lives under Home Assistant's supervisor.

The sender drives music-assistant/airplay-cli (cliairplay) over native
AirPlay 2 with PTP timing. PTP is not optional for Sonos: it answers
RTSP 200 and reports "playing" on NTP timing yet emits no audio; with
its PTP engine the Sonos joins our clock timeline and plays. PTP binds
UDP 319/320, so the sender needs root (the add-on container runs as
root; dev runs on a user account fall back to `sudo -n`).

Endpoints
  GET  /health
  GET  /skylight-tv-card.js          the dashboard card module
  GET  /api/items?section=<key>      Plex library listing
  GET  /api/stream/<ratingKey>       video, Range-aware; local ffmpeg
                                     transcode when not mp4/H.264
  GET  /api/sample, /api/synctest    test assets
  GET  /api/audio-prepare/<name>     background-transcode audio to cache
  GET  /api/audio-status/<name>      cache state
  GET  /api/audio-progress/<name>    sink fetch/drain telemetry
  GET  /api/audio/<name>.mp3         cached audio file (Range-aware)
  POST /heartbeat                    card video-clock heartbeats (~1 Hz)
  POST /start {"name": ...}          start the AirPlay sender pipeline;
                                     "defer": 1 holds the audio anchor for /go
  POST /go {"at_ms": ...}            arm a deferred audio anchor (video first frame)
  POST /stop                         stop it
  GET  /status                       daemon + sender + heartbeat state

Paths (add-on /data persists across updates):
  /data/token            Plex token (written by plex-pin-login, or config)
  /data/audio-cache/     cached mp3s for the speaker
  /data/synctest.mp4     flash/beep calibration clip

Config via environment (add-on options):
  SKYLIGHT_PLEX_URL, SKYLIGHT_TV_PORT (default 8901),
  SKYLIGHT_TV_TOKEN (value or path; default /data/token),
  SKYLIGHT_AIRPLAY_HOST (speaker IP), SKYLIGHT_AIRPLAY_VOLUME
"""
import http.client
import json
import os
import subprocess
import sys
import threading
import time
import xml.etree.ElementTree as ET
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

PLEX_URL = os.environ.get("SKYLIGHT_PLEX_URL", "http://10.0.0.50:32400").rstrip("/")
PORT = int(os.environ.get("SKYLIGHT_TV_PORT", "8901"))
DATA = Path(os.environ.get("SKYLIGHT_TV_DATA", "/data"))
CARD_PATH = Path(os.environ.get("SKYLIGHT_TV_CARD", "/app/skylight-tv-card.js"))
CLI_BIN = Path(os.environ.get("SKYLIGHT_AIRPLAY_BIN", "/app/binaries/cliairplay"))

# add-on options land in /data/options.json; env still wins for dev runs
_OPTS = {}
_opts_file = DATA / "options.json"
if _opts_file.exists():
    try:
        _OPTS = json.loads(_opts_file.read_text() or "{}")
    except Exception:
        _OPTS = {}


def _opt(env: str, key: str, default):
    return os.environ.get(env, _OPTS.get(key, default))


SPEAKER = _opt("SKYLIGHT_AIRPLAY_HOST", "speaker_host", "10.0.0.192")
VOLUME = str(_opt("SKYLIGHT_AIRPLAY_VOLUME", "volume", 35))
_token_opt = _opt("SKYLIGHT_TV_TOKEN", "token", "")
SYNCTEST_PATH = DATA / "synctest.mp4"
SAMPLE_PATH = DATA / "sample.mp4"
AUDIO_CACHE = DATA / "audio-cache"
MP3_BPS = 192000 / 8  # bytes per second of our cached mp3s

_AUDIO_JOBS = {}  # name -> subprocess (running transcodes)
_AUDIO_POS = {}   # name -> {"sec"/"rate"/"at"/"bps"} sink telemetry
_PROC = None      # (ffmpeg, cliairplay, fifo_fd) sender pipeline
_SEND_STATE = {"name": None, "started_at": None}
_HEARTBEAT = {"n": 0, "at": None, "video": None, "dbg": None}
_CLOCK = {"delta_ms": None, "hist": []}


def _clock_update(card_wall_ms):
    """Delta = daemon clock minus card clock (ms), median of recent samples.

    The tablet and the HA VM disagree by hundreds of ms; every card-domain
    instant handed to cliairplay (which honors START_UNIX_MS on OUR clock)
    must be shifted by this before it means anything physically."""
    if card_wall_ms is not None:
        inst = int(time.time() * 1000) - int(card_wall_ms)
        hist = _CLOCK["hist"]
        hist.append(inst)
        del hist[:-5]
        s = sorted(hist)
        _CLOCK["delta_ms"] = s[len(s) // 2]
    return _CLOCK["delta_ms"] or 0
_LOCK = threading.Lock()


# ---------------------------------------------------------------- plex side
def _note_audio_fetch(name: str, rng):
    if not rng or not rng.startswith("bytes="):
        return
    spec = rng[6:].split("-")
    end = int(spec[1]) if len(spec) > 1 and spec[1] else None
    if end is None:
        return
    _AUDIO_POS[name] = {"sec": end / MP3_BPS, "at": time.time(), "bps": MP3_BPS}


def _note_audio_drain(name: str, nbytes: float, seconds: float):
    """Speaker consumption rate: the socket drains at playback pace, so
    bytes/second here is its DAC rate (liveness / lock telemetry)."""
    pos = _AUDIO_POS.setdefault(name, {})
    rate = nbytes / seconds if seconds > 0 else 0
    prev = pos.get("rate")
    pos["rate"] = rate if prev is None else prev * 0.6 + rate * 0.4
    pos["at"] = time.time()
    pos["bps"] = MP3_BPS


def _audio_src(name: str):
    if name == "sample":
        return [str(SAMPLE_PATH)], None
    if name == "synctest":
        ensure_synctest()
        return [str(SYNCTEST_PATH)], None
    part_key, *_ = item_parts(name)  # Plex ratingKey
    return ["pipe:0"], plex_feed(part_key)


def _audio_cache_path(name: str) -> Path:
    return AUDIO_CACHE / f"{name}.mp3"


def audio_prepare(name: str):
    job = _AUDIO_JOBS.get(name)
    if job and job.poll() is None:
        return "running"
    dst = _audio_cache_path(name)
    if dst.exists():
        return "ready"
    src, feed = _audio_src(name)
    AUDIO_CACHE.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(".part")
    inp = ["-i", "pipe:0"] if feed else ["-i", src[0]]
    argv = (["ffmpeg", "-hide_banner", "-loglevel", "error"] + inp +
            ["-vn", "-acodec", "libmp3lame", "-b:a", "192k", "-f", "mp3", str(tmp)])
    proc = subprocess.Popen(argv, stdin=subprocess.PIPE if feed else subprocess.DEVNULL)
    _AUDIO_JOBS[name] = proc
    if feed:
        threading.Thread(target=feed, args=(proc.stdin,), daemon=True).start()

    def _finalize():
        proc.wait()
        _AUDIO_JOBS.pop(name, None)
        if proc.returncode == 0:
            tmp.replace(dst)
        else:
            tmp.unlink(missing_ok=True)
    threading.Thread(target=_finalize, daemon=True).start()
    return "started"


def audio_status(name: str) -> dict:
    dst = _audio_cache_path(name)
    job = _AUDIO_JOBS.get(name)
    partial = dst.with_suffix(".part")
    return {
        "ready": dst.exists(),
        "running": bool(job and job.poll() is None),
        "partial_bytes": partial.stat().st_size if partial.exists() else 0,
    }


def ensure_synctest():
    """Flash + beep at the same content times, every 2 s: tap calibration."""
    if SYNCTEST_PATH.exists():
        return
    DATA.mkdir(parents=True, exist_ok=True)
    subprocess.run([
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "lavfi", "-i", "color=c=black:s=640x360:r=30:d=10",
        "-f", "lavfi", "-i", "aevalsrc='if(lt(mod(t,2),0.12),0.5*sin(2*PI*880*t),0)':s=44100:d=10",
        "-vf", "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='lt(mod(t,2),0.15)'",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "160k",
        "-shortest", str(SYNCTEST_PATH),
    ], check=True)


_token_cfg = _token_opt
if _token_cfg and not _token_cfg.startswith("/"):
    _TOKEN = _token_cfg
    _TOKEN_PATH = None
else:
    _TOKEN = None
    _TOKEN_MTIME = None
    _TOKEN_PATH = Path(_token_cfg or DATA / "token")


def token() -> str:
    global _TOKEN, _TOKEN_MTIME
    if _TOKEN_PATH is None:
        return _TOKEN
    try:
        mtime = _TOKEN_PATH.stat().st_mtime
    except OSError:
        return _TOKEN or ""
    if _TOKEN is None or mtime != _TOKEN_MTIME:
        _TOKEN = _TOKEN_PATH.read_text().strip()
        _TOKEN_MTIME = mtime
    return _TOKEN


PLEX = urlparse(PLEX_URL)
PLEX_HOST, PLEX_PORT = PLEX.hostname, PLEX.port or 80
CHUNK = 64 * 1024


def plex_get(path: str, params: dict) -> ET.Element:
    conn = http.client.HTTPConnection(PLEX_HOST, PLEX_PORT, timeout=30)
    query = {**params, "X-Plex-Token": token()}
    qs = "&".join(f"{quote(k)}={quote(str(v))}" for k, v in query.items())
    conn.request("GET", f"{path}?{qs}", headers={"Accept": "application/xml"})
    try:
        resp = conn.getresponse()
        body = resp.read()
        if resp.status != 200:
            raise RuntimeError(f"plex api {resp.status} for {path}")
        return ET.fromstring(body)
    finally:
        conn.close()


def item_parts(rating_key: str):
    root = plex_get(f"/library/metadata/{rating_key}", {})
    media = root.find(".//Media")
    part = media.find("Part") if media is not None else None
    if part is None:
        raise RuntimeError(f"no playable part for {rating_key}")
    return (part.get("key"), media.get("videoCodec"), media.get("audioCodec"),
            media.get("container"), media.get("duration"))


def needs_web_transcode(rating_key: str) -> bool:
    """True when the panel's WebView can't play the part natively."""
    try:
        _, vcodec, _, container, _ = item_parts(rating_key)
    except Exception:
        return False
    webm = (container or "").lower() in ("", "mp4", "mov", "m4v", "avi")
    h264 = (vcodec or "").lower() in ("h264", "avc", "mpeg4")
    return not (webm and h264)


def plex_feed(part_key: str):
    def feed(stdin):
        conn = http.client.HTTPConnection(PLEX_HOST, PLEX_PORT, timeout=60)
        conn.request("GET", f"{part_key}?X-Plex-Token={quote(token())}")
        try:
            resp = conn.getresponse()
            while True:
                chunk = resp.read(CHUNK)
                if not chunk:
                    break
                stdin.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            conn.close()
            try:
                stdin.close()
            except Exception:
                pass
    return feed


# --------------------------------------------------------------- airplay side
# The sender pipeline: ffmpeg decodes the cached mp3 to s16le 44.1k stereo
# PCM on cliairplay's stdin; cliairplay streams it to the Sonos over native
# AirPlay 2 with its own PTP grandmaster (UDP 319/320). The cmdpipe FIFO is
# held open read-write by us for the lifetime of the run, which keeps a
# writer present so cliairplay's reader never races an open; START is
# written once the receiver reports connected. offset_sec resumes a track
# in place (ffmpeg -ss) so pause/resume keeps content position.
_FIFO_PATH = DATA / "cmdpipe"


def _spawn_sender(name: str, offset_sec: float = 0.0, defer: bool = False):
    global _PROC
    src = _audio_cache_path(name)
    if not src.exists():
        raise RuntimeError(f"no cached audio for {name}")
    _FIFO_PATH.unlink(missing_ok=True)
    os.mkfifo(_FIFO_PATH)
    fifo_fd = os.open(_FIFO_PATH, os.O_RDWR)  # non-blocking: writer present
    # PTP needs UDP 319/320: root in the add-on, sudo -n for dev runs
    prefix = [] if hasattr(os, "geteuid") and os.geteuid() == 0 else ["sudo", "-n"]
    seek = ["-ss", f"{offset_sec:.3f}"] if offset_sec > 0 else []
    ffmpeg = subprocess.Popen(
        ["ffmpeg", "-hide_banner", "-loglevel", "error"] + seek +
        ["-i", str(src), "-f", "s16le", "-ar", "44100", "-ac", "2", "-"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    log: list[str] = []
    connected = threading.Event()

    def _read_cli(pipe):
        for raw in iter(pipe.readline, b""):
            line = raw.decode(errors="replace").rstrip()
            log.append(line)
            del log[:-200]
            if "[STATUS] connected" in line:
                connected.set()

    cli = subprocess.Popen(
        prefix + [str(CLI_BIN), "--protocol", "airplay2", "--ptp",
                  "--port", "7000", "--volume", VOLUME,
                  "--cmdpipe", str(_FIFO_PATH), SPEAKER],
        stdin=ffmpeg.stdout, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    ffmpeg.stdout.close()  # let cliairplay own the pipe; ffmpeg gets EPIPE on stop
    threading.Thread(target=_read_cli, args=(cli.stdout,), daemon=True).start()

    if not connected.wait(timeout=25):
        tail = "\n".join(log[-15:])
        _kill_pipeline(ffmpeg, None, fifo_fd)
        raise RuntimeError(f"sender did not connect: {tail}")
    _PROC = (ffmpeg, cli, fifo_fd)
    _SEND_STATE.update(name=name, started_at=time.time(), offset_sec=offset_sec,
                       audio_t0_ms=None, go_pending=defer)
    if defer:
        # audio waits for the card's /go (video first frame); fail-safe so a
        # missed /go never leaves the pipeline parked silent forever
        threading.Thread(target=_fail_safe_start, args=(fifo_fd, name),
                         daemon=True).start()
    else:
        _write_start(fifo_fd, int(time.time() * 1000))


def _write_start(fifo_fd: int, at_ms: int):
    try:
        os.write(fifo_fd, f"START_UNIX_MS={at_ms}\nACTION=START\n".encode())
    except Exception:
        pass


def _fail_safe_start(fifo_fd: int, name: str):
    time.sleep(20)
    with _LOCK:
        if _SEND_STATE.get("name") == name and _SEND_STATE.get("go_pending"):
            at_ms = int(time.time() * 1000)
            _SEND_STATE["go_pending"] = False
            _SEND_STATE["audio_t0_ms"] = at_ms
            _write_start(fifo_fd, at_ms)


def _kill_pipeline(ffmpeg, cli, fifo_fd):
    for p in (cli, ffmpeg):
        if p is None:
            continue
        try:
            p.terminate()
        except Exception:
            pass
    for p in (cli, ffmpeg):
        if p is None:
            continue
        try:
            p.wait(timeout=3)
        except Exception:
            try:
                p.kill()
                p.wait(timeout=3)  # SIGKILL guarantees exit; reap it
            except Exception:
                pass
    if fifo_fd is not None:
        try:
            os.close(fifo_fd)
        except Exception:
            pass
    try:
        _FIFO_PATH.unlink(missing_ok=True)
    except Exception:
        pass


def _kill_sender():
    global _PROC
    if not _PROC:
        return
    ffmpeg, cli, fifo_fd = _PROC
    _PROC = None
    _kill_pipeline(ffmpeg, cli, fifo_fd)
    _SEND_STATE.update(name=None, started_at=None, offset_sec=0.0)


# ------------------------------------------------------------------ http side
class Handler(BaseHTTPRequestHandler):
    server_version = "SkylightTV/1"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass  # heartbeats are ~1 Hz; keep the add-on log readable

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.end_headers()

    def _send(self, status, body=b"", ctype="application/json", extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self._cors()
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD" and body:
            self.wfile.write(body)

    def _body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def _forward(self, path: str, params: dict, headers_to_skip=("host", "connection")):
        qs = "&".join(f"{quote(k)}={quote(str(v))}" for k, v in {**params, "X-Plex-Token": token()}.items())
        conn = http.client.HTTPConnection(PLEX_HOST, PLEX_PORT, timeout=60)
        conn.request(self.command, f"{path}?{qs}", headers={
            k: v for k, v in self.headers.items() if k.lower() not in headers_to_skip
        })
        resp = conn.getresponse()
        extra = {k: v for k, v in resp.getheaders()
                 if k.lower() in ("content-type", "content-range", "accept-ranges", "content-length")}
        try:
            self.send_response(resp.status)
            self._cors()
            for k, v in extra.items():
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

    def _send_file(self, path: Path, ctype="video/mp4", rate_name=None):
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
            win_bytes = 0.0
            win_t0 = time.time()
            while remaining > 0:
                chunk = fh.read(min(CHUNK, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                if self.command != "HEAD":
                    self.wfile.write(chunk)
                    if rate_name:
                        win_bytes += len(chunk)
                        dt = time.time() - win_t0
                        if dt >= 2.0:
                            _note_audio_drain(rate_name, win_bytes, dt)
                            win_bytes = 0.0
                            win_t0 = time.time()

    def _send_pipe(self, argv, feed=None, ctype="video/mp4"):
        proc = subprocess.Popen(argv, stdout=subprocess.PIPE,
                                stdin=subprocess.PIPE if feed else subprocess.DEVNULL)
        if feed:
            threading.Thread(target=feed, args=(proc.stdin,), daemon=True).start()
        if self.command == "HEAD":
            proc.kill()
            self._send(200, ctype=ctype, extra={"Cache-Control": "no-cache"})
            return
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
            proc.kill()

    def _send_transcode(self, rating_key: str):
        part_key, _, _, _, _ = item_parts(rating_key)
        url = f"http://{PLEX_HOST}:{PLEX_PORT}{part_key}"
        argv = ["ffmpeg", "-hide_banner", "-loglevel", "error",
                "-headers", f"X-Plex-Token: {token()}",
                "-i", url,
                "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
                "-g", "48", "-vf", "scale=1280:-2", "-crf", "23",
                "-c:a", "aac", "-b:a", "160k", "-ac", "2",
                "-movflags", "frag_keyframe+empty_moov+separate_moof",
                "-f", "mp4", "pipe:1"]
        self._send_pipe(argv, ctype="video/mp4")

    def do_GET(self):
        route = urlparse(self.path).path
        qs = {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()}
        try:
            if route == "/health":
                self._send(200, json.dumps({"ok": True, "plex": PLEX_URL}).encode())
            elif route == "/skylight-tv-card.js":
                self._send(200, CARD_PATH.read_bytes(), ctype="text/javascript",
                           extra={"Cache-Control": "no-cache"})
            elif route == "/status":
                with _LOCK:
                    self._send(200, json.dumps({
                        **_SEND_STATE,
                        "running": _PROC is not None,
                        "protocol": "airplay2+ptp" if _PROC else None,
                        "speaker": SPEAKER,
                        # emitted audio content position (our clock, exact):
                        # offset_sec + wall time since the START anchor
                        "audio_pos_sec": (_SEND_STATE.get("offset_sec") or 0.0)
                        + (time.time() - _SEND_STATE["audio_t0_ms"] / 1000)
                        if _PROC and _SEND_STATE.get("audio_t0_ms") else None,
                        "heartbeats": _HEARTBEAT["n"],
                        "heartbeat_age": (time.time() - _HEARTBEAT["at"])
                        if _HEARTBEAT["at"] else None,
                        "video_sec": _HEARTBEAT["video"],
                        "clock_ms": _CLOCK["delta_ms"],
                        "dbg": _HEARTBEAT.get("dbg"),
                    }).encode())
            elif route == "/api/items":
                root = plex_get("/library/sections", {})
                sections = [{"key": s.get("key"), "title": s.get("title"), "type": s.get("type")}
                            for s in root.findall(".//Directory") if s.get("type") == "movie"]
                items = []
                if qs.get("section"):
                    root = plex_get(f"/library/sections/{qs['section']}/all",
                                    {"X-Plex-Container-Start": 0, "X-Plex-Container-Size": 200})
                    for v in root.findall(".//Video"):
                        media = v.find("Media")
                        items.append({
                            "ratingKey": v.get("ratingKey"),
                            "title": v.get("title"),
                            "year": v.get("year"),
                            "duration_ms": int(v.get("duration") or 0),
                            "videoCodec": (media.get("videoCodec") if media is not None else None),
                        })
                self._send(200, json.dumps({"sections": sections, "items": items}).encode())
            elif route == "/api/sample":
                self._send_file(SAMPLE_PATH)
            elif route == "/api/synctest":
                ensure_synctest()
                self._send_file(SYNCTEST_PATH)
            elif route.startswith("/api/audio-progress/"):
                name = route.rsplit("/", 1)[-1].removesuffix(".mp3")
                pos = _AUDIO_POS.get(name) or {}
                self._send(200, json.dumps({
                    "sec": pos.get("sec"), "at": pos.get("at"),
                    "bps": pos.get("bps"), "rate_bps": pos.get("rate"),
                }).encode())
            elif route.startswith("/api/audio-prepare/"):
                name = route.rsplit("/", 1)[-1].removesuffix(".mp3")
                st = audio_prepare(name)
                self._send(200, json.dumps({"prepare": st, **audio_status(name)}).encode())
            elif route.startswith("/api/audio-status/"):
                name = route.rsplit("/", 1)[-1].removesuffix(".mp3")
                self._send(200, json.dumps(audio_status(name)).encode())
            elif route.startswith("/api/audio/"):
                name = route.rsplit("/", 1)[-1].removesuffix(".mp3")
                dst = _audio_cache_path(name)
                if dst.exists():
                    _note_audio_fetch(name, self.headers.get("Range"))
                    self._send_file(dst, ctype="audio/mpeg", rate_name=name)
                else:
                    self._send(404, json.dumps(
                        {"error": f"audio for {name} not cached; GET /api/audio-prepare/{name}"}).encode())
            elif route.startswith("/api/stream/"):
                rating_key = route.rsplit("/", 1)[-1]
                if needs_web_transcode(rating_key):
                    self._send_transcode(rating_key)
                else:
                    part_key, *_ = item_parts(rating_key)
                    self._forward(part_key, {})
            else:
                self._send(404, json.dumps({"error": "not found"}).encode())
        except Exception as exc:
            self._send(502, json.dumps({"error": str(exc)}).encode())

    def do_POST(self):
        route = urlparse(self.path).path
        try:
            body = self._body()
        except Exception:
            body = {}
        with _LOCK:
            try:
                if route == "/heartbeat":
                    delta_clock = _clock_update(body.get("wall"))
                    _HEARTBEAT.update(n=_HEARTBEAT["n"] + 1, at=time.time(),
                                      video=body.get("video"),
                                      dbg=body.get("dbg"))
                    # steering feedback: how far the video clock sits from
                    # the audio emission schedule (ms), + = video behind.
                    # audio_t0_ms is already in the daemon's epoch (the
                    # anchor was clock-shifted at /go), so this delta is
                    # domain-clean: content-emitted minus content-displayed.
                    delta_ms = None
                    vid = body.get("video")
                    if _PROC and _SEND_STATE.get("audio_t0_ms") and vid is not None:
                        audio_pos = (_SEND_STATE.get("offset_sec") or 0.0) \
                            + (time.time() - _SEND_STATE["audio_t0_ms"] / 1000)
                        delta_ms = round((audio_pos - vid) * 1000.0)
                    self._send(200, json.dumps({"ok": True, "delta_ms": delta_ms,
                                                "clock_ms": delta_clock}).encode())
                elif route == "/start":
                    _HEARTBEAT.update(n=0, at=None, video=None, dbg=None)
                    _kill_sender()
                    _spawn_sender(body.get("name") or "",
                                  float(body.get("offset_sec") or 0.0),
                                  defer=bool(body.get("defer")))
                    self._send(200, json.dumps({"ok": True, **_SEND_STATE}).encode())
                elif route == "/go":
                    # the card's at_ms is in the TABLET's epoch; the two
                    # machines' clocks disagree by hundreds of ms, so shift
                    # into the daemon's epoch (what cliairplay honors) with
                    # the measured offset before arming the anchor
                    # (note: do_POST already holds _LOCK — never nest it)
                    if not _PROC or not _SEND_STATE.get("go_pending"):
                        raise RuntimeError("no start pending")
                    at_ms = int(body.get("at_ms") or time.time() * 1000)
                    delta = _clock_update(body.get("wall"))
                    at_daemon = at_ms + delta
                    _SEND_STATE["go_pending"] = False
                    _SEND_STATE["audio_t0_ms"] = at_daemon
                    _write_start(_PROC[2], at_daemon)
                    self._send(200, json.dumps({"ok": True, "at_ms": at_daemon,
                                                "clock_ms": delta}).encode())
                elif route == "/stop":
                    _kill_sender()
                    self._send(200, json.dumps({"ok": True}).encode())
                else:
                    self._send(404, json.dumps({"error": "not found"}).encode())
            except Exception as exc:
                self._send(502, json.dumps({"error": str(exc)}).encode())


if __name__ == "__main__":
    DATA.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    sys.stderr.write(f"skylight-tv add-on daemon on :{PORT}, plex={PLEX_URL}, speaker={SPEAKER}\n")
    server.serve_forever()