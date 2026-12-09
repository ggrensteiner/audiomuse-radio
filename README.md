# AudioMuse Sonic Radio — for Aurral

Sonic song radio for [Aurral](https://github.com/lklynet/aurral), powered by
[AudioMuse-AI](https://github.com/NeptuneHub/AudioMuse-AI): start radio on a
Library song and, instead of Aurral's own picks, the queue is filled with
tracks that sound similar — chosen by AudioMuse's embedding model, not by
metadata coincidence. No Navidrome anywhere in the loop: AudioMuse analyzes
Aurral directly through its Subsonic/OpenSubsonic API (the "navidrome" server
type in AudioMuse is a generic OpenSubsonic client since AudioMuse-AI v3.2.0).

**Companion plugin:** [NaviBeat AudioMuse Mixes](https://github.com/ggrensteiner/navibeat-audiomuse-mixes)
— the same AudioMuse brain, generating scheduled NaviBeat-compatible playlists
(Morning/Afternoon/Evening/Night + ten more families). Separate repos,
separate plugins; both talk to the same AudioMuse server and share no code.

Zero dependencies (Node builtins + global `fetch`), GPL-3.0 (see LICENSE), no
secrets outside Aurral's encrypted plugin settings.

## How it works

1. **Scheduled sweep (every 15 min):** the plugin pages Aurral's admin API
   (`POST /library/tracks/queue`) and caches numeric Library track id →
   `{trackMbid, title, artist, album}` in its data folder. Params are strict:
   `limit`/`offset` as numbers, `limit ≤ 100` (Aurral's `trackQueueInput`
   rejects anything else with a 400).
2. **Radio:** the seed's recording MBID becomes Aurral's Subsonic song id
   (`song:recording:<mbid>`) — exactly the item id AudioMuse stored when it
   analyzed this Aurral. The plugin calls AudioMuse
   `GET /api/similar_tracks?item_id=...&n=...`, then maps each returned item id
   back to a numeric Library track id.
3. **Fallbacks, in order:** `item_id` query → `title`+`artist` query (AudioMuse
   resolves that natively; used when a track has no recording MBID or the id is
   unknown) → unique title/artist/album metadata match per result row.
   Ambiguous matches are skipped, never guessed.
4. If the plugin cannot answer, it returns null and **Aurral plays its native
   radio** — the designed fallback, never an error queue.

Timing: Aurral gives radio plugins a 2.5 s soft budget. The plugin works
against a 2.3 s deadline; answers that arrive late are cached in the
background, so repeat radio on the same seed is instant.

Diagnostics log at **warn** level (`console.warn`): the plugin host forwards
warn/error to the app logger — those reach `docker logs` as `[plugin:<id>]`
lines — while plugin `console.log` (info) lines proved unreliable there.

## Install

1. Copy this folder (`manifest.json`, `index.js`, `LICENSE`, and optionally
   `tests/`) into the plugins directory Aurral scans — for the Docker
   deployment `/config/plugins/audiomuse/` inside the container (your mapped
   host folder). The plugin id is `audiomuse`.
2. Settings → Plugins → this plugin: AudioMuse URL (the Aurral container must
   resolve it; if tailnet names fail inside the container, use the LAN IP or
   the docker-network address) and the AudioMuse API token (AudioMuse
   Administration → Setup Wizard → Authentication).
3. Press **Test**: checks reachability, token, server name, cache state, and an
   end-to-end dry run.
4. **Enable.** The sweep runs within 15 minutes; radio answers once the cache
   (and the AudioMuse similarity index) exist.

## Fallback honesty

The similarity index only exists after a completed AudioMuse analysis run —
until then `/api/similar_tracks` answers 404 and radio stays on Aurral's
native picks. That is expected behavior, not a plugin failure. Tracks without a
recording MBID cannot use the exact-id path; the plugin leans on
title/artist resolution for those.

## Known limitations

- Beta plugin API: contracts verified against Aurral main and 3.3.0; minor
  drift possible.
- The 2.5 s radio budget bounds how many similar tracks can be mapped per
  request; late answers are cached for the next one.
- Ambiguous metadata matches are skipped, never guessed — a seed with no
  resolvable matches falls back to Aurral's native radio.

## Dev harness

```
node tests/harness.mjs
```

Runs against a stubbed fetch — no live servers. Covers: sweep, id mapping,
fallbacks, budget, caching, and schema-strict queue params. Last run:
**25/25** (Node v22.14.0).

## License

GPL-3.0-or-later (see LICENSE).

**Companion plugin:** [NaviBeat AudioMuse Mixes](https://github.com/ggrensteiner/navibeat-audiomuse-mixes).