# Skylight TV Add-on

Home Assistant add-on that pairs muted Plex video in the Skylight wall panel's
WebView with synchronized AirPlay 2 + PTP audio on a Sonos speaker.

## Architecture (v0.3.0)

- **Video (zero CPU encoding on the HA VM):**
  - `MP4/M4V/MOV + H.264` → Range-aware HTTP passthrough from Plex.
  - `MKV/other + H.264` → zero-CPU stream-copy remux (`ffmpeg -c:v copy -an`) to fragmented MP4.
  - `HEVC / non-H.264` → Plex universal transcoder (H.264) piped through zero-CPU fMP4 remux, keeping the Plex token server-side.
- **Audio (instant start, zero disk cache):**
  - Streams directly from Plex via `ffmpeg -ss <t> -vn -f s16le -ar 44100 -ac 2` into [music-assistant/airplay-cli](https://github.com/music-assistant/airplay-cli) (`cliairplay`, GPL-3.0) over native AirPlay 2 with PTP timing (UDP 319/320).
  - Live volume changes (`POST /volume`) go directly over `cliairplay`'s `--cmdpipe` (`VOLUME=<0-100>`).
- **A/V Sync:**
  - 5-sample min-RTT `/ping` aligns the tablet and daemon clocks to ~2 ms.
  - On first video frame, `/go` arms `START_UNIX_MS` and the card releases video at `anchor + latency_ms`.
  - A 500 ms closed-loop controller steers muted `video.playbackRate` (±5%, ±25 ms deadband) against `(audio_emitted - latency_ms)`, automatically absorbing startup jitter, clock drift, buffering stalls, and live ±50 ms tweaks.

## Configuration

| Option | Meaning | Default |
|---|---|---|
| `plex_url` | Plex server URL | `http://10.0.0.50:32400` |
| `token` | `X-Plex-Token` (or path to token file) | `""` |
| `speaker_host` | Target Sonos speaker IP | `10.0.0.192` |
| `volume` | Initial AirPlay volume (0–100) | `50` |

`host_network: true` is required for AirPlay 2 PTP timing (UDP 319/320) and event channels.

## Endpoints (port 8901)

`GET /health`, `GET /ping`, `GET /status`, `GET /skylight-tv-card.js`,
`GET /api/items`, `GET /api/meta/<key>`, `GET /api/stream/<key>?t=`,
`GET /api/synctest`, `POST /start`, `POST /go`, `POST /volume`,
`POST /heartbeat`, `POST /stop`.
