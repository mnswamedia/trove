/**
 * Route Handler: Music Lyrics Extractor (/lyrics/*)
 */

import { jsonResponse, getAuthorizedEdgeCache, putAuthorizedEdgeCache } from "../common.js";
import { ensureSchema } from "../db.js";

const YTM_BASE = "https://music.youtube.com/youtubei/v1";
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const LRCLIB_BASE = "https://lrclib.net/api";
const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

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

function findTrackInfo(obj) {
  if (!obj || typeof obj !== "object") return null;
  if (obj.videoDetails && typeof obj.videoDetails === "object") {
    const title = obj.videoDetails.title || null;
    const author = obj.videoDetails.author || null;
    if (title) return { title, author };
  }
  for (const value of Object.values(obj)) {
    const res = findTrackInfo(value);
    if (res) return res;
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
    .replace(/official\s+video|official\s+audio|lyrics|lyric\s+video|audio|video|visualizer/gi, "")
    .replace(/ft\..*|feat\..*/gi, "")
    .replace(/[^\w\s\u0600-\u06FF\u0900-\u097F\u4e00-\u9fa5-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function getLrclibLyrics(trackName, artistName, duration = null) {
  if (!trackName && !artistName) return null;

  const headers = {
    "User-Agent": "Trove-Media-Vault/1.0 (https://github.com/mnswa/trove)"
  };

  if (trackName && artistName) {
    try {
      const params = new URLSearchParams();
      params.set("track_name", cleanSongTitle(trackName));
      params.set("artist_name", cleanSongTitle(artistName));
      if (duration && Number(duration) > 0) {
        params.set("duration", Math.round(Number(duration)).toString());
      }

      const res = await fetch(`${LRCLIB_BASE}/get?${params.toString()}`, { headers });
      if (res.ok) {
        const data = await res.json();
        if (data && (data.plainLyrics || data.syncedLyrics)) {
          const plain = data.plainLyrics || cleanSyncedLyrics(data.syncedLyrics);
          return {
            lyrics: plain,
            plainLyrics: plain,
            syncedLyrics: data.syncedLyrics || null,
            trackName: data.trackName || trackName,
            artistName: data.artistName || artistName,
            source: "LRCLIB"
          };
        }
      }
    } catch (_) {}
  }

  try {
    const cleanT = cleanSongTitle(trackName || "");
    const cleanA = cleanSongTitle(artistName || "");
    const query = [cleanT, cleanA].filter(Boolean).join(" ");
    if (!query) return null;

    const res = await fetch(`${LRCLIB_BASE}/search?q=${encodeURIComponent(query)}`, { headers });
    if (res.ok) {
      const list = await res.json();
      if (Array.isArray(list) && list.length > 0) {
        const match = list.find(x => x.plainLyrics || x.syncedLyrics) || list[0];
        if (match && (match.plainLyrics || match.syncedLyrics)) {
          const plain = match.plainLyrics || cleanSyncedLyrics(match.syncedLyrics);
          return {
            lyrics: plain,
            plainLyrics: plain,
            syncedLyrics: match.syncedLyrics || null,
            trackName: match.trackName || trackName,
            artistName: match.artistName || artistName,
            source: "LRCLIB"
          };
        }
      }
    }
  } catch (_) {}

  return null;
}

async function resolveLyrics({ videoId, title, artist, duration }) {
  let ytDetails = null;

  if (videoId && VIDEO_ID_RE.test(videoId)) {
    try {
      const nextData = await ytmRequest("next", { videoId });
      ytDetails = findTrackInfo(nextData);
      const lyricsBrowseId = findLyricsBrowseId(nextData);

      if (lyricsBrowseId) {
        const lyricsData = await ytmRequest("browse", { browseId: lyricsBrowseId });
        const extracted = extractLyrics(lyricsData);

        if (extracted && extracted.lyrics && extracted.lyrics.trim()) {
          return {
            success: true,
            videoId,
            lyricsBrowseId,
            lyrics: extracted.lyrics,
            plainLyrics: extracted.plainLyrics || extracted.lyrics,
            syncedLyrics: null,
            source: extracted.source || "YouTube Music",
            trackName: ytDetails?.title || title || null,
            artistName: ytDetails?.author || artist || null
          };
        }
      }
    } catch (err) {
      console.warn("YouTube Music lyrics extraction warning:", err);
    }
  }

  const queryTitle = title || ytDetails?.title || null;
  const queryArtist = artist || ytDetails?.author || null;

  if (queryTitle || queryArtist) {
    const lrclibResult = await getLrclibLyrics(queryTitle, queryArtist, duration);
    if (lrclibResult && lrclibResult.lyrics) {
      return {
        success: true,
        videoId: videoId || null,
        lyrics: lrclibResult.lyrics,
        plainLyrics: lrclibResult.plainLyrics,
        syncedLyrics: lrclibResult.syncedLyrics,
        source: lrclibResult.source,
        trackName: lrclibResult.trackName || queryTitle,
        artistName: lrclibResult.artistName || queryArtist
      };
    }
  }

  return {
    success: false,
    videoId: videoId || null,
    error: "Lyrics not available for this track."
  };
}

function extractVideoId(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (VIDEO_ID_RE.test(trimmed)) return trimmed;

  const urlMatch = trimmed.match(/(?:v=|youtu\.be\/|embed\/|music\.youtube\.com\/watch\?v=)([^#&?]{11})/);
  if (urlMatch && VIDEO_ID_RE.test(urlMatch[1])) {
    return urlMatch[1];
  }
  return null;
}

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
  const cleanQ = String(query || "").trim();
  if (!cleanQ) return [];
  try {
    const res = await fetch(`${LRCLIB_BASE}/search?q=${encodeURIComponent(cleanQ)}`, {
      headers: { "User-Agent": "Trove-Media-Vault/1.0 (https://github.com/mnswa/trove)" }
    });
    if (!res.ok) return [{ error: `LRCLIB HTTP ${res.status}` }];
    const data = await res.json();
    if (!Array.isArray(data)) return [];
    const out = [];
    for (const item of data) {
      if (!item || (!item.syncedLyrics && !item.plainLyrics)) continue;
      out.push({
        id: item.id,
        trackName: item.trackName,
        artistName: item.artistName,
        albumName: item.albumName,
        duration: item.duration,
        syncedLyrics: item.syncedLyrics ? String(item.syncedLyrics).slice(0, 4500) : null,
        plainLyrics: !item.syncedLyrics && item.plainLyrics ? String(item.plainLyrics).slice(0, 4500) : null
      });
      if (out.length >= 2) break;
    }
    return out;
  } catch (err) {
    return [{ error: err instanceof Error ? err.message : String(err) }];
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

async function fetchCleanPageText(targetUrl) {
  if (!isSafeHttpUrl(targetUrl)) {
    return { url: targetUrl, error: "Blocked or invalid URL." };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(targetUrl, {
      headers: { "User-Agent": USER_AGENT, "Accept": "text/html,text/plain" },
      signal: controller.signal
    });
    clearTimeout(timeout);
    if (!res.ok) return { url: targetUrl, error: `HTTP ${res.status}` };
    const raw = await res.text();
    return { url: targetUrl, text: stripHtml(raw).slice(0, 6500) };
  } catch (err) {
    clearTimeout(timeout);
    return { url: targetUrl, error: err instanceof Error ? err.message : String(err) };
  }
}

function parseTimeTagToSec(rawTime) {
  if (rawTime === null || rawTime === undefined || rawTime === "") return null;
  if (typeof rawTime === "number" && Number.isFinite(rawTime) && rawTime >= 0) {
    return rawTime;
  }
  const cleaned = String(rawTime).replace(/[\[\]\s]/g, "").trim();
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

async function runGeminiLyricsLoop({ title, artist, duration, geminiKey, videoId }) {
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
    } catch (_) {
      throw new Error("Gemini returned invalid JSON.");
    }

    const action = cmd.action;
    if (action === "done") {
      const norm = normalizeAiLines(cmd.lines);
      if (!cmd.found || norm.lines.length === 0) {
        return {
          success: false,
          engine: "gemini",
          videoId: videoId || null,
          error: "Gemini AI could not locate verified lyrics for this track.",
          totalTokens
        };
      }
      return {
        success: true,
        engine: "gemini",
        videoId: videoId || null,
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

    let toolResults = {};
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
    videoId: videoId || null,
    error: "Gemini search loop exceeded maximum iterations.",
    totalTokens
  };
}

function normalizeCacheEngine(rawEngine) {
  const e = String(rawEngine || "standard").toLowerCase();
  return (e === "gemini" || e === "ai" || e === "auto") ? "gemini" : "standard";
}

function normalizeOffsetSec(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-120, Math.min(120, Math.round(n * 10) / 10));
}

async function handleLyricsCache(request, env, url) {
  if (!env || !env.DB) {
    return jsonResponse({ success: false, d1Configured: false, error: "D1 database binding 'DB' is missing." }, 503, "no-store");
  }

  try {
    await ensureSchema(env.DB);
  } catch (err) {
    return jsonResponse({ success: false, error: "Database schema error: " + err.message }, 500, "no-store");
  }

  if (request.method === "GET") {
    const trackPath = (url.searchParams.get("path") || "").trim();
    const engine = normalizeCacheEngine(url.searchParams.get("engine"));
    if (!trackPath) {
      return jsonResponse({ success: false, error: "Missing 'path' query parameter." }, 400, "no-store");
    }

    const cacheKey = `${trackPath}::${engine}`;
    const row = await env.DB.prepare(
      "SELECT data_json, sync_offset_sec, updated_at FROM lyrics_cache WHERE cache_key = ?"
    ).bind(cacheKey).first();

    if (!row) {
      return jsonResponse({ success: false, notFound: true }, 404, "no-store");
    }

    try {
      const data = JSON.parse(row.data_json || "{}");
      const syncOffsetSec = normalizeOffsetSec(
        typeof data.syncOffsetSec === "number" ? data.syncOffsetSec : row.sync_offset_sec
      );
      data.syncOffsetSec = syncOffsetSec;
      data.updatedAt = row.updated_at;
      return jsonResponse({ success: true, data, syncOffsetSec, updatedAt: row.updated_at }, 200, "no-store");
    } catch (_) {
      return jsonResponse({ success: false, error: "Corrupted cached lyrics payload." }, 500, "no-store");
    }
  }

  if (request.method === "PUT" || request.method === "POST") {
    let body;
    try {
      body = await request.json();
    } catch (_) {
      return jsonResponse({ success: false, error: "Invalid JSON body." }, 400, "no-store");
    }

    const trackPath = String(body.path || "").trim();
    const engine = normalizeCacheEngine(body.engine || body.data?.engine);
    if (!trackPath) {
      return jsonResponse({ success: false, error: "Missing 'path' in request body." }, 400, "no-store");
    }

    const cacheKey = `${trackPath}::${engine}`;
    const updatedAt = Date.now();
    const hasExplicitOffset = typeof body.syncOffsetSec === "number" && Number.isFinite(body.syncOffsetSec);

    let dataObj = (body.data && typeof body.data === "object") ? { ...body.data } : null;
    if (!dataObj) {
      const existing = await env.DB.prepare(
        "SELECT data_json, sync_offset_sec FROM lyrics_cache WHERE cache_key = ?"
      ).bind(cacheKey).first();

      if (!existing) {
        return jsonResponse({ success: false, error: "Existing cached lyrics not found for offset update." }, 404, "no-store");
      }
      dataObj = JSON.parse(existing.data_json || "{}");
    } else if (!hasExplicitOffset && typeof dataObj.syncOffsetSec !== "number") {
      // Preserve any previously saved cross-device offset if caller uploaded lyrics without an offset
      const existing = await env.DB.prepare(
        "SELECT sync_offset_sec FROM lyrics_cache WHERE cache_key = ?"
      ).bind(cacheKey).first();
      if (existing && typeof existing.sync_offset_sec === "number") {
        dataObj.syncOffsetSec = existing.sync_offset_sec;
      }
    }

    const syncOffsetSec = normalizeOffsetSec(
      hasExplicitOffset ? body.syncOffsetSec : dataObj.syncOffsetSec
    );
    dataObj.syncOffsetSec = syncOffsetSec;
    dataObj.engine = engine;
    dataObj.updatedAt = updatedAt;

    await env.DB.prepare(`
      INSERT INTO lyrics_cache (cache_key, track_path, engine, data_json, sync_offset_sec, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(cache_key) DO UPDATE SET
        track_path = excluded.track_path,
        engine = excluded.engine,
        data_json = excluded.data_json,
        sync_offset_sec = excluded.sync_offset_sec,
        updated_at = excluded.updated_at
    `).bind(cacheKey, trackPath, engine, JSON.stringify(dataObj), syncOffsetSec, updatedAt).run();

    return jsonResponse({ success: true, cacheKey, syncOffsetSec, updatedAt }, 200, "no-store");
  }

  return jsonResponse({ success: false, error: "Method not allowed. Use GET, PUT, or POST." }, 405, "no-store");
}

export async function handleLyrics(request, env, url, ctx = null) {
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  if (pathname === "/lyrics/cache") {
    return handleLyricsCache(request, env, url);
  }

  let videoId = null;
  let title = null;
  let artist = null;
  let duration = null;
  let trackPath = (url.searchParams.get("path") || "").trim();
  let engine = (url.searchParams.get("engine") || url.searchParams.get("mode") || "standard").toLowerCase();
  let bodyGeminiKey = "";
  let isFresh = url.searchParams.get("nocache") === "1" || url.searchParams.get("fresh") === "1";

  if (pathname === "/lyrics/ai") {
    engine = "gemini";
  }

  if (request.method === "POST") {
    try {
      const body = await request.json();
      videoId = extractVideoId(body.videoId || body.id || body.v || body.url);
      title = body.title || body.trackName || body.name || null;
      artist = body.artist || body.artistName || null;
      duration = body.duration || null;
      if (body.path) trackPath = String(body.path).trim();
      if (body.fresh === true || body.fresh === 1 || body.nocache === true) {
        isFresh = true;
      }
      if (body.engine || body.mode) {
        engine = String(body.engine || body.mode).toLowerCase();
      }
      if (body.geminiKey) {
        bodyGeminiKey = String(body.geminiKey).trim();
      }
    } catch (_) {
      return jsonResponse({ success: false, error: "Invalid JSON body in POST request." }, 400);
    }
  } else if (request.method === "GET") {
    if (url.pathname.startsWith("/lyrics/") && url.pathname !== "/lyrics/ai") {
      videoId = extractVideoId(url.pathname.slice("/lyrics/".length));
    }

    if (!videoId) {
      videoId = extractVideoId(
        url.searchParams.get("videoId") ||
        url.searchParams.get("v") ||
        url.searchParams.get("id") ||
        url.searchParams.get("url")
      );
    }

    title = url.searchParams.get("title") || url.searchParams.get("track") || url.searchParams.get("name") || null;
    artist = url.searchParams.get("artist") || url.searchParams.get("author") || null;
    duration = url.searchParams.get("duration") || null;

    const q = url.searchParams.get("q");
    if (q && !title) {
      title = q;
    }
  } else {
    return jsonResponse({ success: false, error: "Method not allowed. Use GET or POST." }, 405);
  }

  if (!videoId && !title && !artist) {
    return jsonResponse(
      {
        success: false,
        error: "Missing search criteria. Provide videoId (e.g. ?videoId=...) or title/artist (e.g. ?title=...&artist=...)."
      },
      400
    );
  }

  const isGeminiMode = engine === "gemini" || engine === "ai";
  const geminiKey = (request.headers.get("X-Gemini-Key") || bodyGeminiKey || env?.GEMINI_API_KEY || "").trim();

  if (isGeminiMode) {
    if (!geminiKey) {
      return jsonResponse({
        success: false,
        engine: "gemini",
        error: "Missing Gemini API key. Enter your Gemini API key in Trove Settings."
      }, 400, "no-store");
    }

    const aiCachePath =
      `/lyrics?engine=gemini` +
      `&title=${encodeURIComponent(String(title || "").trim().toLowerCase())}` +
      `&artist=${encodeURIComponent(String(artist || "").trim().toLowerCase())}`;

    if (!isFresh) {
      if (trackPath && env && env.DB) {
        try {
          await ensureSchema(env.DB);
          const d1Row = await env.DB.prepare(
            "SELECT data_json, sync_offset_sec, updated_at FROM lyrics_cache WHERE cache_key = ?"
          ).bind(`${trackPath}::gemini`).first();
          if (d1Row && d1Row.data_json) {
            const d1Data = JSON.parse(d1Row.data_json);
            if (d1Data && d1Data.success) {
              d1Data.syncOffsetSec = normalizeOffsetSec(
                typeof d1Data.syncOffsetSec === "number" ? d1Data.syncOffsetSec : d1Row.sync_offset_sec
              );
              d1Data.updatedAt = d1Row.updated_at;
              return jsonResponse(d1Data, 200, "no-store", { "X-Trove-Cache": "D1-HIT" });
            }
          }
        } catch (_) {}
      }
      const cachedAi = await getAuthorizedEdgeCache(aiCachePath, env, url.origin);
      if (cachedAi && cachedAi.success) {
        return jsonResponse(cachedAi, 200, "no-store", { "X-Trove-Cache": "HIT" });
      }
    }

    try {
      const aiResult = await runGeminiLyricsLoop({ title, artist, duration, geminiKey, videoId });
      if (aiResult.success) {
        if (trackPath && env && env.DB) {
          const persistToD1 = (async () => {
            await ensureSchema(env.DB);
            const cacheKey = `${trackPath}::gemini`;
            const existing = await env.DB.prepare(
              "SELECT sync_offset_sec FROM lyrics_cache WHERE cache_key = ?"
            ).bind(cacheKey).first();
            const syncOffsetSec = existing ? normalizeOffsetSec(existing.sync_offset_sec) : 0;
            const updatedAt = Date.now();
            aiResult.syncOffsetSec = syncOffsetSec;
            aiResult.updatedAt = updatedAt;
            await env.DB.prepare(`
              INSERT INTO lyrics_cache (cache_key, track_path, engine, data_json, sync_offset_sec, updated_at)
              VALUES (?, ?, 'gemini', ?, ?, ?)
              ON CONFLICT(cache_key) DO UPDATE SET
                data_json = excluded.data_json,
                sync_offset_sec = excluded.sync_offset_sec,
                updated_at = excluded.updated_at
            `).bind(cacheKey, trackPath, JSON.stringify(aiResult), syncOffsetSec, updatedAt).run();
          })().catch(() => {});
          if (ctx && typeof ctx.waitUntil === "function") {
            ctx.waitUntil(persistToD1);
          } else {
            await persistToD1;
          }
        }
        putAuthorizedEdgeCache(aiCachePath, aiResult, 86400, ctx, env, url.origin);
        return jsonResponse(aiResult, 200, "no-store", { "X-Trove-Cache": isFresh ? "BYPASS" : "MISS" });
      }
      return jsonResponse(aiResult, 404, "no-store");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return jsonResponse({ success: false, engine: "gemini", error: message }, 502, "no-store");
    }
  }

  const edgeCachePath =
    `/lyrics?videoId=${encodeURIComponent(videoId || "")}` +
    `&title=${encodeURIComponent(String(title || "").trim().toLowerCase())}` +
    `&artist=${encodeURIComponent(String(artist || "").trim().toLowerCase())}`;

  if (request.method === "GET" && !isFresh) {
    const cached = await getAuthorizedEdgeCache(edgeCachePath, env, url.origin);
    if (cached && cached.success) {
      return jsonResponse(cached, 200, 24, { "X-Trove-Cache": "HIT" });
    }
  }

  try {
    const result = await resolveLyrics({ videoId, title, artist, duration });
    if (result.success) {
      if (request.method === "GET") {
        putAuthorizedEdgeCache(edgeCachePath, result, 86400, ctx, env, url.origin);
      }
      const cachePolicy = request.method === "GET" && !isFresh ? 24 : "no-store";
      return jsonResponse(result, 200, cachePolicy, {
        "X-Trove-Cache": request.method === "GET" ? (isFresh ? "BYPASS" : "MISS") : "BYPASS"
      });
    }
    return jsonResponse(result, 404, "no-store");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return jsonResponse({ success: false, error: message }, 502);
  }
}

