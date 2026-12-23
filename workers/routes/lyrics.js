/**
 * Lyrics.
 *
 * GET  /lyrics?title=&artist=&duration=&videoId=   LRCLIB and YouTube Music (engine "standard")
 * POST /lyrics/ai  {path, title, artist, duration}  Gemini search with romanised text and meaning
 * GET  /lyrics/cache?path=&engine=                  Saved lyrics and timing offset, shared across devices
 * PUT  /lyrics/cache  {path, engine, data?, syncOffsetSec?}
 */
import { HttpError, getAuthorizedEdgeCache, jsonResponse, putAuthorizedEdgeCache, readJson, str } from "../common.js";

const YTM_BASE = "https://music.youtube.com/youtubei/v1";
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LRCLIB_BASE = "https://lrclib.net/api";
const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const DAY = 24 * 60 * 60;
const MAX_PAGE_BYTES = 512 * 1024;

const GEMINI_LOOP_SYSTEM_PROMPT = `You are a music lyrics research & translation agent running inside a multi-turn tool loop (max 4 iterations).
Your goal is to find REAL, ACCURATE, COMPLETE lyrics (and synced mm:ss.xx timestamps if available) for the requested song, then return them formatted with Original script, Romanized English, and Line-by-Line English Meaning.

On EVERY turn, output ONLY a JSON object using one of these actions:

1) Run searches (1-3 queries per turn across "lrclib" and/or "web"):
{
  "action": "search",
  "reason": "short note",
  "queries": [
    {"engine": "lrclib", "q": "song title artist"},
    {"engine": "web", "q": "song title artist lyrics"}
  ]
}
- Use "lrclib" to find synced LRC timestamps + clean lyrics.
- Use "web" (DuckDuckGo) if lrclib lacks the song, lacks original script (e.g. Hindi/Marathi/Punjabi/Sindhi script), or lacks lyrics.

2) Fetch clean text from 1-2 promising web URLs seen in search results:
{
  "action": "fetch",
  "reason": "short note",
  "urls": ["https://..."]
}

3) Return final result once you have verified real, complete lyrics (NEVER invent lyrics or timestamps!):
{
  "action": "done",
  "found": true,
  "title": "string",
  "artist": "string",
  "lang": "string",
  "synced": true,
  "source": "string (e.g. LRCLIB / site)",
  "lines": [
    ["00:09.40", "orig_script", "romanized_english", "english_meaning"]
  ]
}
Field rules for "lines":
- time: "mm:ss.xx" string ONLY from verified synced LRC/timestamps in tool results, else null.
- orig_script: complete lyric line in original script (Devanagari/Gurmukhi/Shahmukhi/Sindhi/English).
- romanized_english: phonetic transliteration in English alphabet (e.g. "मुझको" -> "Mujhko"). null if song is already English.
- english_meaning: accurate, concise line-by-line English translation. null if song is already English.`;

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const VISITOR_ID = "CgtwclpTdlljOTc4VSjGzJzXBjIKCgJTRxIEGgAgaA%3D%3D";

async function ytmRequest(endpoint, payload, retries = 1) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);

  try {
    const response = await fetch(`${YTM_BASE}/${endpoint}?prettyPrint=false`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Origin": "https://music.youtube.com",
        "Referer": "https://music.youtube.com/",
        "User-Agent": USER_AGENT,
        "X-Goog-Visitor-Id": VISITOR_ID
      },
      body: JSON.stringify({
        context: {
          client: {
            clientName: "WEB_REMIX",
            clientVersion: "1.20260327.10.00",
            hl: "en",
            gl: "US",
            visitorData: VISITOR_ID
          }
        },
        ...payload
      }),
      signal: controller.signal
    });

    clearTimeout(timeout);
    if (!response.ok) {
      throw new Error(`YouTube returned HTTP ${response.status}`);
    }
    return await response.json();
  } catch (err) {
    clearTimeout(timeout);
    if (retries > 0) {
      await new Promise(r => setTimeout(r, 600));
      return ytmRequest(endpoint, payload, retries - 1);
    }
    throw err;
  }
}

function findLyricsBrowseId(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (typeof obj.browseId === "string" && obj.browseId.startsWith("MPLYt")) {
    return obj.browseId;
  }
  for (const value of Object.values(obj)) {
    const result = findLyricsBrowseId(value);
    if (result) return result;
  }
  return null;
}

function extractLyrics(obj) {
  if (!obj || typeof obj !== "object") return null;

  function findShelf(node) {
    if (!node || typeof node !== "object") return null;
    if (node.musicDescriptionShelfRenderer) {
      return node.musicDescriptionShelfRenderer;
    }
    for (const val of Object.values(node)) {
      const found = findShelf(val);
      if (found) return found;
    }
    return null;
  }

  const shelf = findShelf(obj);
  if (shelf) {
    const description = shelf.description;
    let lyricsText = "";

    if (description?.runs && Array.isArray(description.runs)) {
      lyricsText = description.runs.map(r => r.text || "").join("");
    } else if (description?.simpleText) {
      lyricsText = description.simpleText;
    }

    if (lyricsText && lyricsText.trim()) {
      const source = shelf.footer?.runs?.map(r => r.text || "").join("") || "YouTube Music";
      return {
        lyrics: lyricsText.trim(),
        plainLyrics: lyricsText.trim(),
        source
      };
    }
  }

  return null;
}

function cleanSyncedLyrics(synced) {
  if (!synced) return "";
  return synced
    .replace(/\[\d{2}:\d{2}(?:\.\d{1,3})?\]\s*/g, "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function cleanSongTitle(str) {
  if (!str) return "";
  return str
    .replace(/\.[a-zA-Z0-9]+$/, "")
    .replace(/\(.*?\)/g, "")
    .replace(/\[.*?\]/g, "")
    .replace(/\b(?:official|lyrics?|audio|video|visualizer)\b/gi, "")
    .replace(/\b(?:ft|feat)\..*/gi, "")
    .replace(/[^\u0900-\u097F\w\s\u0600-\u06FF\u4e00-\u9fa5-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// --- Matching -----------------------------------------------------------------------------------

const words = (text) => new Set(cleanSongTitle(text).toLowerCase().split(/[\s-]+/).filter(Boolean));

/** Share of the smaller set of words found in the other one, from 0 to 1. */
function overlap(a, b) {
  const [small, large] = a.size < b.size ? [a, b] : [b, a];
  if (!small.size) return 0;
  return [...small].filter((word) => large.has(word)).length / small.size;
}

/** Best LRCLIB result for a song, or null when none is convincingly the same song. */
export function pickBestMatch(results, { title, artist, duration }) {
  // File names often hold "Artist - Title", so the artist may be missing or part of the title.
  const wanted = words(`${title} ${artist || ""}`);
  let best = null;
  for (const item of results) {
    if (!item?.plainLyrics && !item?.syncedLyrics) continue;
    const titleScore = overlap(words(item.trackName), wanted);
    const artistScore = overlap(words(item.artistName), wanted);
    const gap = duration > 0 && item.duration > 0 ? Math.abs(duration - item.duration) : null;
    if (titleScore < 0.6 || (gap !== null && gap > 15)) continue;
    // A generic title needs the artist or the length to confirm it.
    if (artistScore < 0.5 && (gap === null || gap > 3)) continue;
    const synced = item.syncedLyrics && (gap === null || gap <= 5) ? 0.5 : 0;
    const score = titleScore + artistScore + synced + (gap === null ? 0 : 1 - gap / 15);
    if (!best || score > best.score) best = { item, score };
  }
  return best?.item || null;
}

async function searchLrclib(query) {
  const res = await fetch(`${LRCLIB_BASE}/search?q=${encodeURIComponent(query)}`, {
    headers: { "User-Agent": "Trove" },
    signal: AbortSignal.timeout(10_000)
  });
  if (!res.ok) throw new Error(`LRCLIB HTTP ${res.status}`);
  const list = await res.json();
  return Array.isArray(list) ? list : [];
}

async function fromLrclib(song) {
  const title = cleanSongTitle(song.title);
  const artist = cleanSongTitle(song.artist);
  const queries = [...new Set([`${title} ${artist}`.trim(), title])].filter(Boolean);
  const lists = await Promise.all(queries.map(searchLrclib));
  const match = pickBestMatch(lists.flat(), song);
  if (!match) return null;
  const plain = match.plainLyrics || cleanSyncedLyrics(match.syncedLyrics);
  return {
    lyrics: plain, plainLyrics: plain, syncedLyrics: match.syncedLyrics || null,
    trackName: match.trackName, artistName: match.artistName, source: "LRCLIB"
  };
}

async function fromYouTube(videoId) {
  if (!VIDEO_ID_RE.test(videoId)) return null;
  const browseId = findLyricsBrowseId(await ytmRequest("next", { videoId }));
  if (!browseId) return null;
  const found = extractLyrics(await ytmRequest("browse", { browseId }));
  return found ? { ...found, syncedLyrics: null } : null;
}

async function findLyrics(song) {
  const [lrclib, youtube] = await Promise.allSettled([fromLrclib(song), fromYouTube(song.videoId)]);
  const results = [lrclib.value, youtube.value].filter(Boolean);
  const best = results.find((r) => r.syncedLyrics) || youtube.value || lrclib.value;
  if (best) return { success: true, ...best };
  return {
    success: false,
    error: "Lyrics not available for this track.",
    // A failed lookup says nothing about the song, so only a real miss may be remembered.
    certain: lrclib.status === "fulfilled" && youtube.status === "fulfilled"
  };
}

// --- Gemini -------------------------------------------------------------------------------------

function decodeHtmlEntities(str) {
  if (!str) return "";
  return String(str)
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });
}

function stripHtml(rawHtml) {
  if (!rawHtml) return "";
  const noScripts = String(rawHtml)
    .replace(/<(script|style|noscript|svg|header|footer|nav)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(noScripts)
    .split(/\r?\n/)
    .map(ln => ln.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function isSafeHttpUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || "").trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === "localhost" || host.endsWith(".local") || host === "::1" || host === "[::1]") return false;
    if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return false;
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return false;
    return true;
  } catch (_) {
    return false;
  }
}

async function searchLrclibForAgent(query) {
  if (!query) return [];
  try {
    const list = await searchLrclib(query);
    return list.filter((item) => item?.syncedLyrics || item?.plainLyrics).slice(0, 2).map((item) => ({
      trackName: item.trackName, artistName: item.artistName, albumName: item.albumName, duration: item.duration,
      lyrics: String(item.syncedLyrics || item.plainLyrics).slice(0, 4500)
    }));
  } catch (err) {
    return [{ error: err.message }];
  }
}

async function searchDuckDuckGoLite(query) {
  const cleanQ = String(query || "").trim();
  if (!cleanQ) return [];
  try {
    const res = await fetch(`https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(cleanQ)}`, {
      headers: {
        "User-Agent": USER_AGENT,
        "Accept": "text/html,application/xhtml+xml"
      }
    });
    if (!res.ok) return [{ error: `Search HTTP ${res.status}` }];
    const body = await res.text();
    const linkMatches = [...body.matchAll(/<a[^>]+class=['"]result-link['"][^>]+href=['"]([^'"]+)['"][^>]*>([\s\S]*?)<\/a>/gi)];
    const snipMatches = [...body.matchAll(/<td[^>]+class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi)];

    const results = [];
    for (let i = 0; i < Math.min(6, linkMatches.length); i++) {
      let href = linkMatches[i][1] || "";
      if (href.includes("uddg=")) {
        const m = href.match(/uddg=([^&]+)/);
        if (m && m[1]) {
          try { href = decodeURIComponent(m[1]); } catch (_) {}
        }
      }
      const resultTitle = stripHtml(linkMatches[i][2] || "").replace(/\n/g, " ").trim();
      const snippet = i < snipMatches.length
        ? stripHtml(snipMatches[i][1] || "").replace(/\n/g, " ").trim().slice(0, 300)
        : "";
      results.push({ title: resultTitle, url: href, snippet });
    }
    if (results.length === 0) {
      return [{ text: stripHtml(body).slice(0, 2000) }];
    }
    return results;
  } catch (err) {
    return [{ error: err instanceof Error ? err.message : String(err) }];
  }
}

/** Fetch a page the model asked for. Every redirect is checked, and only the start of the page is read. */
async function fetchCleanPageText(targetUrl) {
  try {
    let url = targetUrl;
    for (let hop = 0; hop < 4; hop++) {
      if (!isSafeHttpUrl(url)) throw new Error("Blocked or invalid URL.");
      const res = await fetch(url, {
        headers: { "User-Agent": USER_AGENT, "Accept": "text/html,text/plain" },
        redirect: "manual",
        signal: AbortSignal.timeout(10_000)
      });
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        url = new URL(location, url).href;
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { url, text: stripHtml(await readStart(res, MAX_PAGE_BYTES)).slice(0, 6500) };
    }
    throw new Error("Too many redirects.");
  } catch (err) {
    return { url: targetUrl, error: err.message };
  }
}

async function readStart(res, limit) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (let size = 0; size < limit;) {
    const { done, value } = await reader.read();
    if (done) return text;
    size += value.length;
    text += decoder.decode(value, { stream: true });
  }
  await reader.cancel();
  return text;
}

function parseTimeTagToSec(rawTime) {
  if (rawTime === null || rawTime === undefined || rawTime === "") return null;
  if (typeof rawTime === "number" && Number.isFinite(rawTime) && rawTime >= 0) {
    return rawTime;
  }
  const cleaned = String(rawTime).replace(/[[\]\s]/g, "").trim();
  const m = cleaned.match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (m) {
    const hrs = m[1] ? parseInt(m[1], 10) : 0;
    const mins = parseInt(m[2], 10);
    const secs = parseFloat(m[3]);
    return hrs * 3600 + mins * 60 + secs;
  }
  const mSimple = cleaned.match(/^(\d{1,3}):(\d{1,2}(?:\.\d+)?)$/);
  if (mSimple) {
    return parseInt(mSimple[1], 10) * 60 + parseFloat(mSimple[2]);
  }
  return null;
}

function formatTimeSecToTag(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(sec) || sec < 0) return null;
  const mins = Math.floor(sec / 60);
  const rem = (sec - mins * 60).toFixed(2).padStart(5, "0");
  return `${String(mins).padStart(2, "0")}:${rem}`;
}

function normalizeAiLines(rawLines) {
  if (!Array.isArray(rawLines)) return { lines: [], syncedLyrics: null, plainLyrics: "", hasSynced: false };
  const lines = [];
  const lrcLines = [];
  const plainList = [];
  let hasSynced = false;

  for (const row of rawLines) {
    let rawTime = null;
    let orig = "";
    let roman = null;
    let meaning = null;

    if (Array.isArray(row)) {
      rawTime = row[0] ?? null;
      orig = String(row[1] ?? "").trim();
      roman = row[2] ? String(row[2]).trim() : null;
      meaning = row[3] ? String(row[3]).trim() : null;
    } else if (row && typeof row === "object") {
      rawTime = row.time ?? row.timeTag ?? null;
      orig = String(row.orig ?? row.original ?? row.text ?? "").trim();
      roman = (row.roman ?? row.romanized) ? String(row.roman ?? row.romanized).trim() : null;
      meaning = (row.meaning ?? row.translation) ? String(row.meaning ?? row.translation).trim() : null;
    }

    if (!orig) continue;
    const timeSec = parseTimeTagToSec(rawTime);
    const timeTag = timeSec !== null ? formatTimeSecToTag(timeSec) : null;
    if (timeSec !== null) hasSynced = true;

    lines.push({ timeSec, timeTag, orig, roman, meaning });
    plainList.push(orig);
    if (timeTag) {
      lrcLines.push(`[${timeTag}] ${orig}`);
    }
  }

  return {
    lines,
    syncedLyrics: hasSynced && lrcLines.length > 0 ? lrcLines.join("\n") : null,
    plainLyrics: plainList.join("\n"),
    hasSynced
  };
}

async function callGeminiStep(geminiKey, contents, retries = 2) {
  const payload = {
    systemInstruction: { parts: [{ text: GEMINI_LOOP_SYSTEM_PROMPT }] },
    contents,
    generationConfig: {
      temperature: 0,
      maxOutputTokens: 8192,
      responseMimeType: "application/json",
      thinkingConfig: { thinkingLevel: "minimal" }
    }
  };

  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(GEMINI_API_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-goog-api-key": geminiKey
      },
      body: JSON.stringify(payload)
    });

    if (res.ok) {
      return await res.json();
    }

    const errText = await res.text().catch(() => "");
    if ((res.status === 429 || res.status === 500 || res.status === 503) && attempt < retries) {
      await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
      continue;
    }
    throw new Error(`Gemini API HTTP ${res.status}: ${errText.slice(0, 240)}`);
  }
  throw new Error("Gemini API exhausted retries");
}

async function runGeminiLyricsLoop({ title, artist, duration, geminiKey }) {
  const maxIters = 4;
  const promptParts = [`Find complete accurate lyrics + timestamps (if any) and produce Original, Romanized, and English Meaning for: "${title || ""}"`];
  if (artist) promptParts[0] += ` by "${artist}"`;
  if (duration && Number(duration) > 0) promptParts.push(`Track duration: ~${Math.round(Number(duration))}s`);

  const contents = [{ role: "user", parts: [{ text: promptParts.join("\n") }] }];
  let totalTokens = 0;

  for (let step = 1; step <= maxIters + 1; step++) {
    const body = await callGeminiStep(geminiKey, contents);
    totalTokens += body?.usageMetadata?.totalTokenCount || 0;

    const cand = body?.candidates?.[0] || {};
    const parts = cand?.content?.parts || [];
    const rawText = parts.filter(p => !p.thought).map(p => p.text || "").join("").trim();
    if (!rawText) {
      throw new Error("Gemini returned an empty response.");
    }

    contents.push({ role: "model", parts: [{ text: rawText }] });

    let cmd;
    try {
      const cleaned = rawText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
      cmd = JSON.parse(cleaned);
    } catch (cause) {
      throw new Error("Gemini returned invalid JSON.", { cause });
    }

    const action = cmd.action;
    if (action === "done") {
      const norm = normalizeAiLines(cmd.lines);
      if (!cmd.found || norm.lines.length === 0) {
        return {
          success: false,
          engine: "gemini",
          error: "Gemini AI could not locate verified lyrics for this track.",
          totalTokens
        };
      }
      return {
        success: true,
        engine: "gemini",
        lang: cmd.lang || null,
        synced: norm.hasSynced,
        source: cmd.source || "Auto",
        trackName: cmd.title || title || null,
        artistName: cmd.artist || artist || null,
        lines: norm.lines,
        syncedLyrics: norm.syncedLyrics,
        plainLyrics: norm.plainLyrics,
        lyrics: norm.plainLyrics,
        totalTokens
      };
    }

    if (step >= maxIters) {
      contents.push({
        role: "user",
        parts: [{ text: "Iteration limit reached. Return action='done' now using the best verified lyrics gathered so far." }]
      });
      continue;
    }

    let toolResults;
    if (action === "search" && Array.isArray(cmd.queries)) {
      const searchTasks = cmd.queries.slice(0, 3).map(async (qObj) => {
        const eng = qObj?.engine === "web" ? "web" : "lrclib";
        const qStr = String(qObj?.q || "").trim();
        const results = eng === "lrclib"
          ? await searchLrclibForAgent(qStr)
          : await searchDuckDuckGoLite(qStr);
        return { engine: eng, q: qStr, results };
      });
      toolResults = { search_results: await Promise.all(searchTasks) };
    } else if (action === "fetch" && Array.isArray(cmd.urls)) {
      const fetchTasks = cmd.urls.slice(0, 2).map(u => fetchCleanPageText(u));
      toolResults = { fetched_pages: await Promise.all(fetchTasks) };
    } else {
      throw new Error(`Unsupported agent action '${action}'`);
    }

    contents.push({
      role: "user",
      parts: [{ text: "Tool results:\n" + JSON.stringify(toolResults) }]
    });
  }

  return {
    success: false,
    engine: "gemini",
    error: "Gemini search loop exceeded maximum iterations.",
    totalTokens
  };
}

// --- Saved lyrics -------------------------------------------------------------------------------

const engineOf = (value) => (value === "gemini" ? "gemini" : "standard");

function normalizeOffsetSec(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-120, Math.min(120, Math.round(n * 10) / 10));
}

async function readSaved(db, path, engine) {
  const row = await db.prepare("SELECT data_json, sync_offset_sec, updated_at FROM lyrics_cache WHERE cache_key = ?")
    .bind(`${path}::${engine}`).first();
  if (!row) return null;
  return { ...JSON.parse(row.data_json), syncOffsetSec: normalizeOffsetSec(row.sync_offset_sec), updatedAt: row.updated_at };
}

/** Save lyrics, an offset, or both. Whatever is left out keeps its saved value. */
async function save(db, path, engine, data, offset) {
  const existing = await readSaved(db, path, engine);
  if (!data && !existing) throw new HttpError(404, "No saved lyrics to adjust.");
  const updatedAt = Date.now();
  const syncOffsetSec = normalizeOffsetSec(offset ?? existing?.syncOffsetSec ?? 0);
  const saved = { ...(data || existing), engine, syncOffsetSec, updatedAt };
  await db.prepare(`
    INSERT INTO lyrics_cache (cache_key, track_path, engine, data_json, sync_offset_sec, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6)
    ON CONFLICT(cache_key) DO UPDATE SET data_json = ?4, sync_offset_sec = ?5, updated_at = ?6
  `).bind(`${path}::${engine}`, path, engine, JSON.stringify(saved), syncOffsetSec, updatedAt).run();
  return saved;
}

// --- Routes -------------------------------------------------------------------------------------

async function lookUp(env, url, ctx) {
  const get = (name) => str(url.searchParams.get(name), 300);
  const song = { videoId: get("videoId"), title: get("title"), artist: get("artist"), duration: Number(get("duration")) || 0 };
  if (!song.title && !song.videoId) throw new HttpError(400, "Send a title or a videoId.");
  const cachePath = `/lyrics/v2?${new URLSearchParams({ ...song, duration: Math.round(song.duration) })}`;
  if (!url.searchParams.has("fresh")) {
    const cached = await getAuthorizedEdgeCache(cachePath, env, url.origin);
    if (cached) return jsonResponse(cached, cached.success ? 200 : 404);
  }
  const { certain, ...result } = await findLyrics(song);
  if (result.success) putAuthorizedEdgeCache(cachePath, result, 30 * DAY, ctx, env, url.origin);
  else if (certain) putAuthorizedEdgeCache(cachePath, result, 3 * DAY, ctx, env, url.origin);
  return jsonResponse(result, result.success ? 200 : 404);
}

async function askGemini(request, env) {
  const body = await readJson(request);
  const path = str(body.path, 1000);
  if (!path || !body.title) throw new HttpError(400, "Send a path and a title.");
  if (!env.GEMINI_API_KEY) throw new HttpError(503, "The GEMINI_API_KEY secret is not set on the Worker.");
  if (!body.fresh) {
    const saved = await readSaved(env.DB, path, "gemini");
    if (saved?.success) return jsonResponse(saved);
  }
  let result;
  try {
    result = await runGeminiLyricsLoop({
      title: str(body.title, 300), artist: str(body.artist, 300), duration: Number(body.duration) || 0,
      geminiKey: env.GEMINI_API_KEY
    });
  } catch (err) {
    console.warn("Gemini lyrics failed:", err);
    throw new HttpError(502, "The AI lyrics search failed. Try again later.");
  }
  if (!result.success) return jsonResponse(result, 404);
  return jsonResponse(await save(env.DB, path, "gemini", result));
}

export async function handleLyrics(request, env, url, ctx) {
  const route = `${request.method} ${url.pathname}`;
  if (route === "GET /lyrics") return lookUp(env, url, ctx);
  if (route === "POST /lyrics/ai") return askGemini(request, env);
  if (route === "GET /lyrics/cache") {
    const data = await readSaved(env.DB, str(url.searchParams.get("path"), 1000), engineOf(url.searchParams.get("engine")));
    return data ? jsonResponse({ success: true, data }) : jsonResponse({ success: false, notFound: true }, 404);
  }
  if (route === "PUT /lyrics/cache") {
    const body = await readJson(request);
    const path = str(body.path, 1000);
    if (!path) throw new HttpError(400, "Missing 'path'.");
    const offset = Number.isFinite(body.syncOffsetSec) ? body.syncOffsetSec : undefined;
    const data = body.data && typeof body.data === "object" ? body.data : null;
    return jsonResponse({ success: true, data: await save(env.DB, path, engineOf(body.engine), data, offset) });
  }
  throw new HttpError(404, "Unknown lyrics route.");
}
