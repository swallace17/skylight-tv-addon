# Skylight TV Add-on

Home Assistant add-on + Lovelace card for browsing Plex TV shows and movies on
any HA dashboard with synchronized AirPlay 2 + PTP audio on a Sonos speaker.

## Features (v0.5.0)

- **Light & Dark Mode:** Follows Home Assistant's live `hass.themes.darkMode` (including Skylight Night Mode schedule) for the Library Picker and Episode Browser, while keeping fullscreen video playback cinema-dark.
- **Built-in Streamable HTTP MCP Server (`POST http://<ha-host>:8901/mcp`):**
  - Exposes `search_library`, `list_episodes`, `play` (by title or `ratingKey`, with `next` / `shuffle` modes, optional `offset_sec` and `volume`), `control` (`pause`, `resume`, `stop`, `next`, `seek`, `skip`, `volume`, `browse`), and `status`.
  - Automatically navigates the Skylight Panel from Home/Calendar to the TV tab and starts synced playback — no manual browsing required.
- **Plex Library Picker & Quick-Play Pins:**
  - Browse TV Shows (with season/episode drill-down) and Movies with search, pagination, and server-side proxied posters (Plex token never leaves the add-on).
  - Pin favorite shows/movies at the top with `shuffle` (random episode) or `next` (next unplayed episode) modes. Tap a pin to play immediately; long-press to browse all episodes.
  - Marks episodes watched in Plex (`POST /api/scrobble`) at 90% / completion so "Next Up" advances automatically.
- **Video (zero CPU encoding on the HA VM):**
  - `MP4/M4V/MOV + H.264` (`t=0`) → Range-aware HTTP passthrough from Plex.
  - `H.264 in MKV` (or seek `t>0`) → zero-CPU stream-copy remux (`ffmpeg -c:v copy -an`) with keyframe-aligned `-noaccurate_seek`.
  - `HEVC / non-H.264` → Plex universal transcoder (H.264) piped through zero-CPU fMP4 remux.
- **Audio (instant start, zero disk cache):**
  - Streams directly from Plex via `ffmpeg -ss <t> -vn -f s16le -ar 44100 -ac 2` into [music-assistant/airplay-cli](https://github.com/music-assistant/airplay-cli) (`cliairplay`, GPL-3.0) over native AirPlay 2 + PTP (UDP 319/320).
  - Live volume changes (`POST /volume`) go directly over `cliairplay`'s `--cmdpipe` (`VOLUME=<0-100>`).
- **A/V Sync:**
  - 5-sample min-RTT `/ping` aligns browser and daemon clocks to ~1–2 ms.
  - `requestVideoFrameCallback` (`expectedDisplayTime` + `mediaTime`) tracks glass presentation time, steered by a 500 ms closed-loop `playbackRate` controller (±5%, ±25 ms deadband) against `cliairplay`'s PTP anchor.

## Lovelace Card Configuration

```yaml
type: custom:skylight-tv-card
sections: ["2", "1"]   # optional Plex section IDs (TV Shows, Movies)
pins:
  - key: "53756"
    title: "Scooby-Doo"
    mode: shuffle      # tap = random episode, hold = browse
  - key: "67729"
    title: "Curious George"
    mode: next         # tap = next unplayed episode, hold = browse
  - key: "71530"
    title: "Tom & Jerry"
    mode: shuffle
```

## Add-on Configuration

| Option | Meaning | Default |
|---|---|---|
| `plex_url` | Plex server URL | `http://10.0.0.50:32400` |
| `token` | `X-Plex-Token` (or path to token file) | `""` |
| `speaker_host` | Target Sonos AirPlay 2 speaker IP | `10.0.0.192` |
| `volume` | Initial AirPlay volume (0–100) | `50` |
