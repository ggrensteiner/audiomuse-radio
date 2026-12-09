// AudioMuse Sonic Radio — an Aurral plugin.
//
// Zero dependencies by design: Node builtins + global fetch only, because
// Aurral runs each plugin in its own Node process and installs nothing.
//
// How it works:
//
// 1. A scheduled sweep pages Aurral's admin API (POST /library/tracks/queue)
//    and caches numeric Library track id -> { trackMbid, title, artist, album }
//    in the plugin data folder.
//
// 2. On radio, the seed track's recording MBID is turned into Aurral's
//    Subsonic song id ("song:recording:<mbid>"), which is exactly the item id
//    AudioMuse stored when it analyzed this Aurral instance as an
//    OpenSubsonic ("navidrome" type) music server.
//
// 3. GET /api/similar_tracks returns rows whose item_id is again an Aurral
//    song id (AudioMuse never exposes internal fp_ ids). The plugin parses
//    the recording MBID back out of each id and maps it to a numeric Library
//    track id. Tracks without a recording MBID use a fallback identity key
//    that cannot be parsed, so they are matched by unique title/artist/album
//    instead, and skipped when ambiguous.
//
// 4. Fallbacks, in order: item_id query -> title+artist query (AudioMuse
//    resolves that natively) -> unique metadata match per result row. If the
//    seed itself is unknown, the plugin returns null and Aurral plays its own
//    radio, which is the designed behavior when a plugin cannot answer.
//
// Timing: Aurral gives a radio plugin a 2.5 s soft budget (after that it
// plays its native radio) and counts anything over 10 s as broken. The radio
// path therefore runs against a 2.3 s deadline. Answers that arrive late are
// still cached in the background, so repeat radio on the same seed is instant.

import { readFile, writeFile, rename, mkdir, unlink } from "node:fs/promises";
import path from "node:path";

const SWEEP_PAGE_SIZE = 100; // the admin API caps a queue page at 100
const SWEEP_MAX_PAGES = 1000; // 100k tracks per sweep run
const SWEEP_SKIP_IF_YOUNGER_MS = 5 * 60 * 1000;
const RADIO_SOFT_BUDGET_MS = 2300; // Aurral falls back to native radio at 2.5 s
const LONG_CALL_TIMEOUT_MS = 9000; // test/scheduled calls
const BACKGROUND_CALL_TIMEOUT_MS = 8000; // late answers cached for next time
const SIMILAR_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const SIMILAR_CACHE_MAX_ENTRIES = 2000;
const MAX_RADIO_TRACKS = 500; // Aurral's radio contract cap
const STATE_RELOAD_MS = 30_000; // other processes rewrite the cache files

const MAPPING_FILE = "mapping.json";
const MAPPING_PARTIAL_FILE = "mapping.partial.json";
const SIMILAR_FILE = "similar-cache.json";

// ------------------------------------------------------------------ helpers

// Warn level on purpose: the plugin host forwards console.warn/error to the
// app logger at warn level, which reliably reaches `docker logs`.
const log = (...args) => console.warn("[audiomuse]", ...args);

function normalizeText(value) {
  return String(value == null ? "" : value).trim();
}

function normalizeKey(value) {
  return normalizeText(value).toLowerCase();
}

function metaKey(title, artist, album) {
  return `${normalizeKey(title)}\u0000${normalizeKey(artist)}\u0000${normalizeKey(album)}`;
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(value));
  await rename(tmp, file);
}

// Aurral Subsonic song ids look like "song:<identityKey>" or
// "album-song:<albumId>:<identityKey>", and the scanner builds the
// identityKey as "recording:<mbid>" for MBID-matched tracks (libraryFileScanner).
// Returns the lowercased recording MBID, or null for fallback keys.
function recordingMbidFromSongId(songId) {
  const raw = normalizeText(songId);
  let identityKey = null;
  if (raw.startsWith("song:")) {
    identityKey = raw.slice("song:".length);
  } else if (raw.startsWith("album-song:")) {
    const match = /^album-song:\d+:(.+)$/.exec(raw);
    identityKey = match ? match[1] : null;
  }
  if (!identityKey) return null;
  const match = /^recording:(.+)$/.exec(identityKey);
  return match ? normalizeKey(match[1]) : null;
}

// ------------------------------------------------------------------- state

// { cache: {builtAt, tracks}, maps: {byId, byMbid, byMeta}, similar: {} }
let state = null;
let stateAt = 0;

async function buildMaps(cache) {
  const byId = new Map();
  const byMbid = new Map();
  const byMeta = new Map();
  for (const [id, rec] of Object.entries(cache.tracks || {})) {
    byId.set(String(id), rec);
    if (rec.mbid) {
      const key = normalizeKey(rec.mbid);
      if (!byMbid.has(key)) byMbid.set(key, String(id));
    }
    const key = metaKey(rec.title, rec.artist, rec.album);
    if (!byMeta.has(key)) byMeta.set(key, []);
    byMeta.get(key).push(String(id));
  }
  return { byId, byMbid, byMeta };
}

async function loadState(dataFolder) {
  await mkdir(dataFolder, { recursive: true });
  let mapping = await readJson(path.join(dataFolder, MAPPING_FILE), null);
  let partial = false;
  if (!mapping || !mapping.tracks) {
    mapping = await readJson(path.join(dataFolder, MAPPING_PARTIAL_FILE), null);
    partial = Boolean(mapping && mapping.tracks);
  }
  if (!mapping || !mapping.tracks) mapping = { builtAt: 0, tracks: {} };
  const similar = (await readJson(path.join(dataFolder, SIMILAR_FILE), {})) || {};
  const maps = await buildMaps(mapping);
  return { cache: mapping, maps, similar, dataFolder, partial };
}

async function getState(dataFolder, { force = false } = {}) {
  const now = Date.now();
  if (!force && state && state.dataFolder === dataFolder && now - stateAt < STATE_RELOAD_MS) {
    return state;
  }
  state = await loadState(dataFolder);
  stateAt = now;
  return state;
}

// ------------------------------------------------------------------ sweep

async function sweepLibrary(target, api) {
  const tracks = {};
  let offset = 0;
  let pages = 0;
  let total = 0;
  while (pages < SWEEP_MAX_PAGES) {
    const response = await fetch(`${api.url}/library/tracks/queue`, {
      method: "POST",
      headers: { "X-Api-Key": api.key, "Content-Type": "application/json" },
      body: JSON.stringify({ limit: SWEEP_PAGE_SIZE, offset }),
    });
    if (!response.ok) {
      throw new Error(`Aurral API answered ${response.status} on /library/tracks/queue`);
    }
    const body = await response.json();
    const rows = Array.isArray(body.tracks) ? body.tracks : [];
    for (const row of rows) {
      const id = row.libraryTrackId ?? Number(row.id);
      if (!Number.isInteger(id) || id <= 0) continue;
      tracks[String(id)] = {
        mbid: normalizeText(row.trackMbid) || null,
        title: normalizeText(row.title),
        artist: normalizeText(row.artist),
        album: normalizeText(row.album),
      };
      total += 1;
    }
    pages += 1;
    if (!body.hasMore || rows.length === 0) break;
    offset += SWEEP_PAGE_SIZE;
    if (pages % 100 === 0) {
      // Partial writes go to a side file so an interrupted sweep never
      // replaces a good complete cache.
      await writeJsonAtomic(
        path.join(target.dataFolder, MAPPING_PARTIAL_FILE),
        { builtAt: Date.now(), tracks },
      );
      log(`sweep progress: ${total} tracks`);
    }
  }
  if (total === 0 && Object.keys(target.cache.tracks || {}).length > 0) {
    throw new Error("Sweep returned no tracks; keeping the previous mapping cache");
  }
  const cache = { builtAt: Date.now(), tracks };
  await writeJsonAtomic(path.join(target.dataFolder, MAPPING_FILE), cache);
  try {
    await unlink(path.join(target.dataFolder, MAPPING_PARTIAL_FILE));
  } catch {
    /* partial file may not exist; fine */
  }
  // Refresh in-memory state so a radio call right after the sweep is fast.
  target.cache = cache;
  target.maps = await buildMaps(cache);
  target.partial = false;
  stateAt = Date.now();
  log(`sweep done: ${total} tracks in ${pages} pages`);
  return total;
}

// ----------------------------------------------------------- AudioMuse API

async function audioMuseCall(settings, pathname, params, { timeoutMs = LONG_CALL_TIMEOUT_MS } = {}) {
  const base = normalizeText(settings.audioMuseUrl).replace(/\/+$/, "");
  if (!base) return { status: 0, data: null, error: "AudioMuse URL is not set" };
  const url = new URL(base + pathname);
  for (const [key, value] of Object.entries(params || {})) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }
  const serverName = normalizeText(settings.serverName);
  if (serverName && !url.searchParams.has("server")) {
    url.searchParams.set("server", serverName);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url.toString(), {
      headers: { Authorization: `Bearer ${normalizeText(settings.apiToken)}` },
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { status: response.status, data };
  } catch (error) {
    // Network failures and aborts are reported, never thrown: a slow or down
    // AudioMuse must not count against the plugin's broken-call budget.
    return { status: 0, data: null, error: String((error && error.message) || error) };
  } finally {
    clearTimeout(timer);
  }
}

function cacheSimilar(target, seedId, rows) {
  target.similar[seedId] = { at: Date.now(), rows };
  const keys = Object.keys(target.similar);
  if (keys.length > SIMILAR_CACHE_MAX_ENTRIES) {
    keys.sort((a, b) => (target.similar[a].at || 0) - (target.similar[b].at || 0));
    for (const key of keys.slice(0, keys.length - SIMILAR_CACHE_MAX_ENTRIES + 500)) {
      delete target.similar[key];
    }
  }
  writeJsonAtomic(path.join(target.dataFolder, SIMILAR_FILE), target.similar).catch(() => {});
}

function similarParams(rec, n) {
  const params = { n };
  if (rec.mbid) params.item_id = `song:recording:${normalizeText(rec.mbid)}`;
  if (rec.title && rec.artist) {
    params.title = rec.title;
    params.artist = rec.artist;
  }
  return params;
}

// Best-effort late answer: the radio call already missed Aurral's budget,
// but caching the result makes the NEXT radio on this seed instant.
function backgroundSimilar(settings, rec, seedId, n, target) {
  if (!rec.mbid && !(rec.title && rec.artist)) return;
  const params = rec.mbid
    ? { n, item_id: `song:recording:${normalizeText(rec.mbid)}` }
    : { n, title: rec.title, artist: rec.artist };
  audioMuseCall(settings, "/api/similar_tracks", params, {
    timeoutMs: BACKGROUND_CALL_TIMEOUT_MS,
  })
    .then((result) => {
      if (result.status === 200 && Array.isArray(result.data) && result.data.length > 0) {
        cacheSimilar(target, seedId, result.data);
        log(`cached late similar_tracks answer for seed ${seedId} (${result.data.length} rows)`);
      }
    })
    .catch(() => {});
}

async function fetchSimilarRows(settings, rec, seedId, want, deadline, target) {
  const n = Math.min(500, want * 3 + 25);
  const attempts = [];
  if (rec.mbid) attempts.push({ item_id: `song:recording:${normalizeText(rec.mbid)}`, n });
  if (rec.title && rec.artist) attempts.push({ title: rec.title, artist: rec.artist, n });
  if (attempts.length === 0) return null;

  let rows = null;
  let timedOut = false;
  for (const params of attempts) {
    const remaining = deadline - Date.now();
    if (remaining <= 250) {
      timedOut = true;
      break;
    }
    const result = await audioMuseCall(settings, "/api/similar_tracks", params, {
      timeoutMs: remaining,
    });
    if (result.status === 0) {
      timedOut = true;
      break;
    }
    if (result.status === 200 && Array.isArray(result.data) && result.data.length > 0) {
      rows = result.data;
      break;
    }
    if (result.status !== 200) {
      log(`similar_tracks(${Object.keys(params).filter((k) => k !== "n").join("+")}) answered ${result.status}`);
    }
    // 200-with-empty or error: try the next attempt (e.g. unknown item_id).
  }

  if (rows) {
    cacheSimilar(target, seedId, rows);
    return rows;
  }
  if (timedOut) backgroundSimilar(settings, rec, seedId, n, target);
  return null;
}

function mapRowsToTrackIds(rows, seedId, rec, want, maps) {
  const ids = [];
  const seen = new Set([String(seedId)]);
  const seedMbid = rec.mbid ? normalizeKey(rec.mbid) : null;
  for (const row of rows) {
    if (ids.length >= want) break;
    const songId = normalizeText(row && row.item_id);
    if (!songId) continue;
    let numericId = null;
    const mbid = recordingMbidFromSongId(songId);
    if (mbid) {
      if (mbid === seedMbid) continue; // the seed's own recording
      numericId = maps.byMbid.get(mbid) || null;
    }
    if (!numericId) {
      const candidates = maps.byMeta.get(metaKey(row.title, row.author, row.album));
      if (candidates && candidates.length === 1) numericId = candidates[0];
    }
    if (!numericId) continue;
    if (seen.has(numericId)) continue;
    const numeric = Number(numericId);
    if (!Number.isInteger(numeric) || numeric <= 0) continue;
    seen.add(numericId);
    ids.push(numeric);
  }
  return ids;
}

// ----------------------------------------------------------------- exports

export default {
  async test(input) {
    const { settings, dataFolder } = input;
    const base = normalizeText(settings.audioMuseUrl).replace(/\/+$/, "");
    if (!base) throw new Error("AudioMuse URL is not set.");

    const health = await audioMuseCall(settings, "/api/health", {}, { timeoutMs: 8000 });
    if (health.status !== 200) {
      throw new Error(
        `AudioMuse at ${base} did not answer /api/health (${health.status || health.error}).`,
      );
    }
    let message = `AudioMuse reachable at ${base}.`;

    const servers = await audioMuseCall(settings, "/api/servers", {}, { timeoutMs: 8000 });
    if (servers.status === 401 || servers.status === 403) {
      throw new Error(
        "AudioMuse rejected the API token. Set one under Administration > Setup Wizard > Authentication (API_TOKEN), restart AudioMuse, then paste it here.",
      );
    }
    if (servers.status === 200) {
      const list = Array.isArray(servers.data && servers.data.servers) ? servers.data.servers : [];
      const names = list.map((s) => normalizeText(s && s.name)).filter(Boolean);
      if (names.length) message += ` Music servers: ${names.join(", ")}.`;
      const wanted = normalizeText(settings.serverName);
      if (wanted && names.length && !names.includes(wanted)) {
        throw new Error(`No AudioMuse server named "${wanted}" (known: ${names.join(", ")}).`);
      }
      if (!wanted && names.length > 1) {
        message += ` Note: several servers are configured; set the server name if this Aurral is not the default.`;
      }
    }

    const fresh = await loadState(dataFolder);
    const total = Object.keys(fresh.cache.tracks || {}).length;
    message += total
      ? ` Mapping cache: ${total} tracks (swept ${new Date(fresh.cache.builtAt || 0).toISOString()}).`
      : " Mapping cache: empty — enable the plugin and wait up to 15 minutes for the first sweep.";

    if (total > 0) {
      const sample = Object.entries(fresh.cache.tracks).find(
        ([, rec]) => rec.mbid && rec.title && rec.artist,
      );
      if (sample) {
        const [id, rec] = sample;
        const result = await audioMuseCall(
          settings,
          "/api/similar_tracks",
          { n: 5, item_id: `song:recording:${normalizeText(rec.mbid)}` },
          { timeoutMs: 8000 },
        );
        if (result.status === 200 && Array.isArray(result.data)) {
          let mapped = 0;
          for (const row of result.data) {
            const mbid = recordingMbidFromSongId(normalizeText(row && row.item_id));
            if (mbid && fresh.maps.byMbid.has(mbid)) mapped += 1;
          }
          message += ` Dry run on track ${id}: ${result.data.length} similar returned, ${mapped} mapped back to Library ids.`;
          if (result.data.length > 0 && mapped === 0) {
            message +=
              " WARNING: nothing mapped — check the server name setting and that AudioMuse finished analyzing this Aurral.";
          }
          if (result.data.length === 0) {
            message +=
              " NOTE: no similar tracks yet — AudioMuse rebuilds its similarity index when an analysis run finishes; if one is still running, radio stays on Aurral's native picks until it completes.";
          }
        } else {
          message += ` Dry run: AudioMuse answered ${result.status || result.error} for the item_id query; radio will try the title/artist fallback.`;
        }
      } else {
        message += " No cached track has a recording MBID yet; radio will lean on title/artist matching.";
      }
    }
    return { message };
  },

  async radio(input) {
    const { settings, seed, count, dataFolder } = input;
    const seedId = String((seed && seed.trackId) ?? "");
    if (!seedId) return null;
    const want = Math.max(1, Math.min(MAX_RADIO_TRACKS, Math.trunc(Number(count)) || 25));

    const target = await getState(dataFolder);
    const rec = target.maps.byId.get(seedId);
    if (!rec) {
      log(`radio: track ${seedId} is not in the mapping cache yet; leaving radio to Aurral`);
      return null;
    }

    let rows = null;
    const cached = target.similar[seedId];
    if (cached && Array.isArray(cached.rows) && Date.now() - (cached.at || 0) < SIMILAR_CACHE_TTL_MS) {
      rows = cached.rows;
    }
    if (!rows) {
      rows = await fetchSimilarRows(settings, rec, seedId, want, Date.now() + RADIO_SOFT_BUDGET_MS, target);
    }
    if (!rows || rows.length === 0) return null;

    const ids = mapRowsToTrackIds(rows, seedId, rec, want, target.maps);
    if (ids.length === 0) {
      log(`radio: got ${rows.length} similar rows for seed ${seedId} but none mapped to Library ids`);
      return null;
    }
    return { trackIds: ids };
  },

  async scheduled(input) {
    const { settings, api, dataFolder } = input;
    const health = await audioMuseCall(settings, "/api/health", {}, { timeoutMs: 5000 });
    if (health.status !== 200) {
      throw new Error(
        `AudioMuse health check answered ${health.status || health.error}`,
      );
    }
    const servers = await audioMuseCall(settings, "/api/servers", {}, { timeoutMs: 5000 });
    if (servers.status === 401 || servers.status === 403) {
      throw new Error("AudioMuse rejected the API token.");
    }
    const target = await getState(dataFolder, { force: true });
    const age = Date.now() - (target.cache.builtAt || 0);
    if (!target.partial && age < SWEEP_SKIP_IF_YOUNGER_MS) return;
    await sweepLibrary(target, api);
  },
};