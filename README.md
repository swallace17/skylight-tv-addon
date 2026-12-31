# Skylight TV add-on

One Home Assistant add-on that owns the whole Skylight wall-panel flow:
the Plex video bridge, the audio cache, the flash/beep calibration assets,
the dashboard card module, and the AirPlay audio sender with its
video-clock heartbeat endpoint. The panel itself stays a plain HA WebView;
all intelligence lives here under supervisor management.

## Install

Settings → Add-ons → Add-on store → ⋮ → Repositories → add
`https://github.com/swallace17/skylight-tv-addon`, then install **Skylight TV**.

## Configuration

| Option | Meaning | default |
|---|---|---|
| `plex_url` | Plex server URL | `http://10.0.0.50:32400` |
| `token` | X-Plex-Token (or leave empty and use the PIN flow) | — |
| `speaker_host` | Sonos speaker IP the AirPlay sender targets | `10.0.0.192` |
| `volume` | sender volume 0-100 | `35` |

`host_network: true` is required: the AirPlay event channel and any mDNS
discovery need the physical network.

## Data

`/data` persists across add-on updates: `token`, `audio-cache/` (mp3s for
the speaker), `synctest.mp4`, `sample.mp4`.

## Endpoints (port 8901)

`/health`, `/skylight-tv-card.js`, `/api/items`, `/api/stream/<key>`,
`/api/sample`, `/api/synctest`, `/api/audio-prepare|status|progress/<name>`,
`/api/audio/<name>.mp3`, `POST /heartbeat|/start|/stop`, `/status`.

## Sync architecture

Video plays on the panel; audio leaves via AirPlay 2 so the sender's clock
can master the speaker. The card POSTs video-clock heartbeats (~1 Hz);
steering of the sender pace toward those heartbeats lands in a later
increment — until then the path runs open-loop (constant offset absorbed
by tap calibration, bounded buffer behavior at ppm clock rates).

The audio sender is [music-assistant/airplay-cli](https://github.com/music-assistant/airplay-cli)
(GPL-3.0, see `binaries/LICENSE-cliairplay.txt`), driven over native
AirPlay 2 with its own PTP grandmaster. PTP timing is **required** for
Sonos: on NTP timing a Sonos answers every RTSP request with 200 and
reports "playing" while emitting no audio. PTP binds UDP 319/320, so
the sender runs as root (the add-on container's default).