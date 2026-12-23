/**
 * YouTube recommendations.
 * Supports modern InnerTube `lockupViewModel`, `shortsLockupViewModel`, and legacy renderers.
 */

import { HttpError, getAuthorizedEdgeCache, jsonResponse, putAuthorizedEdgeCache, str } from "../common.js";

const CLIENT_VERSION = "2.20261001.00.00";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const VISITOR_ID = "CgtwclpTdlljOTc4VSjGzJzXBjIKCgJTRxIEGgAgaA%3D%3D";
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

const KNOWN_GENRES = new Set([
  "acoustic", "ambient", "blues", "classical", "country", "electronic", "folk",
  "hip hop", "house", "indie", "instrumental", "jazz", "latin", "lofi", "lo-fi",
  "metal", "orchestral", "piano", "pop", "punk", "r&b", "reggae", "rock", "sitar",
  "soul", "synthwave", "techno", "trap", "vocal", "chill", "meditation", "healing",
  "live", "remix", "cover", "unplugged", "soundtrack", "ost", "devotional"
]);

const VIDEO_RENDERERS = new Set([
  "videoRenderer",
  "compactVideoRenderer",
  "gridVideoRenderer",
  "playlistVideoRenderer",
  "playlistPanelVideoRenderer",
  "reelItemRenderer",
  "tileRenderer",
]);

const PLAYLIST_RENDERERS = new Set([
  "playlistRenderer",
  "compactPlaylistRenderer",
  "gridPlaylistRenderer",
  "radioRenderer",
]);

/* --------------------------------------------------------------------------
 * Tree & Node Traversal Helpers
 * -------------------------------------------------------------------------- */

function* walk(value, path = "$", depth = 0) {
  if (depth > 100 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      yield* walk(value[i], `${path}[${i}]`, depth + 1);
    }
    return;
  }
  yield [value, path];
  for (const [key, child] of Object.entries(value)) {
    if (child !== null && typeof child === "object") {
      yield* walk(child, `${path}.${key}`, depth + 1);
    }
  }
}

function getPath(obj, ...keys) {
  for (const key of keys) {
    if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
      return undefined;
    }
    obj = obj[key];
  }
  return obj;
}

function asText(value) {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (typeof value.content === "string") return value.content;
  if (typeof value.simpleText === "string") return value.simpleText;
  if (Array.isArray(value.runs)) {
    const result = value.runs
      .filter((x) => x && typeof x.text === "string")
      .map((x) => x.text)
      .join("")
      .trim();
    return result || null;
  }
  return null;
}

function firstText(obj, ...keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of keys) {
    const result = asText(obj[key]);
    if (result) return result;
  }
  return null;
}

function getThumbnails(value) {
  const found = new Set();
  for (const [node] of walk(value)) {
    if (Array.isArray(node.thumbnails)) {
      for (const t of node.thumbnails) {
        if (t && typeof t.url === "string") found.add(t.url);
      }
    }
    if (typeof node.url === "string" && (node.url.includes("ytimg.com/") || node.url.includes("ggpht.com/"))) {
      found.add(node.url);
    }
  }
  return Array.from(found);
}

function isShorts(node) {
  for (const [sub] of walk(node)) {
    for (const key of ["url", "webPageType", "iconType", "contentType"]) {
      if (typeof sub[key] === "string" && sub[key].toLowerCase().includes("short")) {
        return true;
      }
    }
  }
  return false;
}

function parseDurationSeconds(durationStr) {
  if (!durationStr || typeof durationStr !== "string") return null;
  const parts = durationStr.trim().split(":").map((p) => parseInt(p, 10));
  if (parts.some(isNaN)) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function extractVideoTags(title, badges = []) {
  const tags = new Set();

  for (const b of badges) {
    if (b && typeof b === "string" && b.length <= 20) {
      const cleanBadge = b.trim();
      if (!/^\d+:\d+$/.test(cleanBadge) && !cleanBadge.toLowerCase().includes("now playing")) {
        tags.add(cleanBadge);
      }
    }
  }

  if (typeof title === "string") {
    const hashMatches = title.match(/#([a-zA-Z0-9_-]+)/g);
    if (hashMatches) {
      for (const h of hashMatches) {
        tags.add(h.slice(1));
      }
    }

    const bracketMatches = title.match(/[([{]([^)\]}]+)[)\]}]/g);
    if (bracketMatches) {
      for (const m of bracketMatches) {
        const inner = m.slice(1, -1).trim();
        if (inner.length >= 3 && inner.length <= 22 && !/^\d+$/.test(inner)) {
          if (!inner.toLowerCase().startsWith("feat") && !inner.toLowerCase().startsWith("ft")) {
            tags.add(inner);
          }
        }
      }
    }

    const lower = title.toLowerCase();
    for (const genre of KNOWN_GENRES) {
      const regex = new RegExp(`\\b${genre}\\b`, "i");
      if (regex.test(lower)) {
        const formatted = genre.split(" ").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
        tags.add(formatted);
      }
    }
  }

  return Array.from(tags).slice(0, 3);
}

/* --------------------------------------------------------------------------
 * Card Parsers: Lockup, Shorts & Legacy Renderers
 * -------------------------------------------------------------------------- */

function extractLockupVideo(lockup, seedVideoId) {
  if (!lockup || typeof lockup !== "object") return null;

  let videoId = lockup.contentId;
  if (!videoId || !VIDEO_ID_RE.test(videoId)) {
    videoId = getPath(lockup, "rendererContext", "commandContext", "onTap", "innertubeCommand", "watchEndpoint", "videoId");
  }
  if (!videoId || !VIDEO_ID_RE.test(videoId)) {
    videoId = getPath(lockup, "contentImage", "thumbnailViewModel", "overlays", 0, "thumbnailBottomOverlayViewModel", "badges", 0, "thumbnailBadgeViewModel", "animationActivationTargetId");
  }

  if (!videoId || !VIDEO_ID_RE.test(videoId) || videoId === seedVideoId) {
    return null;
  }

  const title = getPath(lockup, "metadata", "lockupMetadataViewModel", "title", "content") ||
    firstText(lockup.metadata?.lockupMetadataViewModel?.title) ||
    "Untitled Track";

  const metaRows = getPath(lockup, "metadata", "lockupMetadataViewModel", "metadata", "contentMetadataViewModel", "metadataRows") || [];
  let channel = null;
  let views = null;
  let published = null;
  const badges = [];

  for (const row of metaRows) {
    const parts = row.metadataParts || [];
    for (const p of parts) {
      const txt = p?.text?.content || "";
      const a11y = p?.accessibilityLabel || "";
      if (!txt && !a11y) continue;

      if (!channel && txt) {
        channel = txt;
        const attach = p?.text?.attachmentRuns || [];
        for (const at of attach) {
          const imgName = at?.element?.type?.imageType?.image?.sources?.[0]?.clientResource?.imageName;
          if (imgName === "AUDIO_BADGE") badges.push("Music");
        }
      } else if (a11y && a11y.toLowerCase().includes("view")) {
        views = a11y;
      } else if (txt.toLowerCase().includes("view") || p?.leadingIcon?.name === "PLAY_ARROW_OUTLINED") {
        views = txt.includes("view") ? txt : `${txt} views`;
      } else if (txt.toLowerCase().includes("ago") || a11y.toLowerCase().includes("ago") || txt.toLowerCase().includes("streamed")) {
        published = a11y || txt;
      }
    }
  }

  const tvm = getPath(lockup, "contentImage", "thumbnailViewModel") || {};
  let duration = null;
  const overlays = tvm.overlays || [];
  for (const ov of overlays) {
    const bList = ov?.thumbnailBottomOverlayViewModel?.badges || [];
    for (const b of bList) {
      const dur = b?.thumbnailBadgeViewModel?.text;
      if (dur && /^\d+:\d+(:\d+)?$/.test(dur.trim())) {
        duration = dur.trim();
        break;
      }
      const icon = b?.thumbnailBadgeViewModel?.icon?.sources?.[0]?.clientResource?.imageName;
      if (icon === "MUSIC") badges.push("Music");
    }
    if (duration) break;
  }

  if (!duration) {
    for (const [node] of walk(overlays)) {
      if (typeof node?.text === "string" && /^\d+:\d+(:\d+)?$/.test(node.text.trim())) {
        duration = node.text.trim();
        break;
      }
    }
  }

  const sources = tvm.image?.sources || [];
  const thumbs = sources.map((s) => s.url).filter(Boolean);
  const bestThumbnail = thumbs[thumbs.length - 1] || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

  const isShort = lockup.contentType === "LOCKUP_CONTENT_TYPE_SHORTS" || isShorts(lockup);
  const videoTags = extractVideoTags(title, badges);

  return {
    type: "video",
    id: videoId,
    title,
    channel: channel || "YouTube",
    duration: duration || null,
    duration_seconds: parseDurationSeconds(duration),
    views: views || null,
    published: published || null,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    thumbnails: thumbs.length > 0 ? thumbs : [bestThumbnail],
    thumbnail: bestThumbnail,
    best_thumbnail: bestThumbnail,
    tags: videoTags,
    is_short: isShort,
  };
}

function extractLegacyVideo(renderer, rendererName, seedVideoId) {
  let videoId = renderer.videoId;
  if (!videoId || typeof videoId !== "string") {
    videoId = getPath(renderer, "navigationEndpoint", "watchEndpoint", "videoId");
  }
  if (!videoId || !VIDEO_ID_RE.test(videoId) || videoId === seedVideoId) return null;

  const title = firstText(renderer, "title", "headline") || "Untitled Track";
  const channel = firstText(renderer, "shortBylineText", "longBylineText", "ownerText") || "YouTube";
  let duration = firstText(renderer, "lengthText");

  if (!duration && renderer.thumbnailOverlays) {
    for (const [node] of walk(renderer.thumbnailOverlays)) {
      if (node?.thumbnailOverlayTimeStatusRenderer?.text) {
        duration = asText(node.thumbnailOverlayTimeStatusRenderer.text);
        if (duration) break;
      }
      if (typeof node?.text === "string" && /^\d+:\d+/.test(node.text.trim())) {
        duration = node.text.trim();
        break;
      }
    }
  }

  const views = firstText(renderer, "viewCountText", "shortViewCountText");
  const published = firstText(renderer, "publishedTimeText");
  const thumbs = getThumbnails(renderer);
  const bestThumbnail = thumbs[thumbs.length - 1] || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  const isShort = isShorts(renderer);
  const videoTags = extractVideoTags(title);

  return {
    type: "video",
    id: videoId,
    title,
    channel,
    duration: duration || null,
    duration_seconds: parseDurationSeconds(duration),
    views: views || null,
    published: published || null,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    thumbnails: thumbs.length > 0 ? thumbs : [bestThumbnail],
    thumbnail: bestThumbnail,
    best_thumbnail: bestThumbnail,
    tags: videoTags,
    is_short: isShort,
  };
}

function normalizePlaylist(node, rendererName) {
  let playlistId = node.playlistId;
  if (!playlistId || typeof playlistId !== "string") {
    playlistId = getPath(node, "navigationEndpoint", "watchEndpoint", "playlistId");
  }

  // Reject missing, radio/mix (RD...), or video IDs
  if (!playlistId || typeof playlistId !== "string" || playlistId.startsWith("RD") || VIDEO_ID_RE.test(playlistId)) {
    return null;
  }

  const title = firstText(node, "title", "headline");
  if (!title || typeof title !== "string" || !title.trim()) {
    return null;
  }

  const channel = firstText(node, "longBylineText", "shortBylineText");
  const videoCount = firstText(node, "videoCountText", "videoCountShortText");
  const thumbs = getThumbnails(node);

  return {
    type: "playlist",
    id: playlistId,
    title: title.trim(),
    channel: channel ?? "YouTube",
    video_count: videoCount ?? null,
    url: `https://www.youtube.com/playlist?list=${playlistId}`,
    thumbnails: thumbs,
    thumbnail: thumbs[thumbs.length - 1] ?? null,
    best_thumbnail: thumbs[thumbs.length - 1] ?? null,
    renderer: rendererName,
  };
}

function extractLockupPlaylist(lockup) {
  if (!lockup || typeof lockup !== "object") return null;

  // Videos and Shorts are never playlists
  if (lockup.contentType === "LOCKUP_CONTENT_TYPE_VIDEO" || lockup.contentType === "LOCKUP_CONTENT_TYPE_SHORTS") {
    return null;
  }

  let playlistId = lockup.contentId;
  // If contentId looks like a 11-char video ID, do NOT treat as a playlist
  if (playlistId && VIDEO_ID_RE.test(playlistId)) {
    return null;
  }

  if (!playlistId || typeof playlistId !== "string") {
    playlistId =
      getPath(lockup, "rendererContext", "commandContext", "onTap", "innertubeCommand", "browseEndpoint", "browseId") ||
      getPath(lockup, "rendererContext", "commandContext", "onTap", "innertubeCommand", "watchEndpoint", "playlistId");
  }

  if (typeof playlistId === "string" && playlistId.startsWith("VL")) {
    playlistId = playlistId.slice(2);
  }

  // Radio/Mix "RD..." is dynamic autoplay context for a video, NOT a browsable playlist
  if (!playlistId || typeof playlistId !== "string" || playlistId.startsWith("RD") || VIDEO_ID_RE.test(playlistId)) {
    return null;
  }

  const isPlaylistType =
    lockup.contentType === "LOCKUP_CONTENT_TYPE_PLAYLIST" ||
    playlistId.startsWith("PL") ||
    playlistId.startsWith("OLAK");

  if (!isPlaylistType) {
    return null;
  }

  const title =
    getPath(lockup, "metadata", "lockupMetadataViewModel", "title", "content") ||
    firstText(lockup.metadata?.lockupMetadataViewModel?.title);

  if (!title || typeof title !== "string" || !title.trim()) {
    return null;
  }

  const metaRows = getPath(lockup, "metadata", "lockupMetadataViewModel", "metadata", "contentMetadataViewModel", "metadataRows") || [];
  let channel = null;
  let videoCount = null;

  for (const row of metaRows) {
    const parts = row.metadataParts || [];
    for (const p of parts) {
      const txt = p?.text?.content || "";
      if (!txt) continue;
      if (!channel) {
        channel = txt;
      } else if (txt.toLowerCase().includes("video") || txt.toLowerCase().includes("track") || /^\d+\s+(video|track)/i.test(txt)) {
        videoCount = txt;
      }
    }
  }

  const tvm =
    getPath(lockup, "contentImage", "thumbnailViewModel") ||
    getPath(lockup, "contentImage", "collectionThumbnailViewModel", "primaryThumbnail", "thumbnailViewModel") ||
    {};
  const sources = tvm.image?.sources || [];
  const thumbs = sources.map((s) => s.url).filter(Boolean);
  const bestThumbnail = thumbs[thumbs.length - 1] || null;

  return {
    type: "playlist",
    id: playlistId,
    title: title.trim(),
    channel: channel || "YouTube",
    video_count: videoCount || null,
    url: `https://www.youtube.com/playlist?list=${playlistId}`,
    thumbnails: thumbs,
    thumbnail: bestThumbnail,
    best_thumbnail: bestThumbnail,
    renderer: "lockupViewModel",
  };
}

/* --------------------------------------------------------------------------
 * Main Recommendations Parser
 * -------------------------------------------------------------------------- */

function parseRecommendations(data, seedVideoId) {
  const seenIds = new Set();
  const videos = [];
  const playlists = [];
  const globalTags = new Map();

  // Specifically scope to secondaryResults (the recommendation sidebar)
  const sec =
    getPath(data, "contents", "twoColumnWatchNextResults", "secondaryResults", "secondaryResults", "results") ||
    getPath(data, "contents", "twoColumnWatchNextResults", "secondaryResults", "results") ||
    [];

  // Look for continuation items in onResponseReceivedEndpoints
  const contItems = [];
  const eps = data?.onResponseReceivedEndpoints || [];
  for (const ep of eps) {
    const items = ep?.appendContinuationItemsAction?.continuationItems ||
      ep?.reloadContinuationItemsCommand?.continuationItems || [];
    for (const it of items) contItems.push(it);
  }

  const itemsToParse = sec.length > 0 ? sec : (contItems.length > 0 ? contItems : (Array.isArray(data) ? data : [data]));

  for (const item of itemsToParse) {
    if (!item || typeof item !== "object") continue;

    // 1. Modern lockupViewModel
    if (item.lockupViewModel) {
      const v = extractLockupVideo(item.lockupViewModel, seedVideoId);
      if (v && !seenIds.has(v.id)) {
        seenIds.add(v.id);
        videos.push(v);
        v.tags.forEach((t) => globalTags.set(t, (globalTags.get(t) || 0) + 1));
        continue;
      }
      const p = extractLockupPlaylist(item.lockupViewModel);
      if (p && !seenIds.has(p.id)) {
        seenIds.add(p.id);
        playlists.push(p);
        continue;
      }
      continue;
    }

    // 2. Legacy renderers inside item
    for (const [key, val] of Object.entries(item)) {
      if (val === null || typeof val !== "object") continue;

      if (VIDEO_RENDERERS.has(key)) {
        const v = extractLegacyVideo(val, key, seedVideoId);
        if (v && !seenIds.has(v.id)) {
          seenIds.add(v.id);
          videos.push(v);
          v.tags.forEach((t) => globalTags.set(t, (globalTags.get(t) || 0) + 1));
        }
      } else if (PLAYLIST_RENDERERS.has(key)) {
        const p = normalizePlaylist(val, key);
        if (p && !seenIds.has(p.id)) {
          seenIds.add(p.id);
          playlists.push(p);
        }
      }
    }
  }

  // Fallback: if secondaryResults was empty, walk the whole response
  if (videos.length === 0) {
    for (const [node] of walk(data)) {
      if (!node || typeof node !== "object") continue;
      if (node.lockupViewModel) {
        const v = extractLockupVideo(node.lockupViewModel, seedVideoId);
        if (v && !seenIds.has(v.id)) {
          seenIds.add(v.id);
          videos.push(v);
          v.tags.forEach((t) => globalTags.set(t, (globalTags.get(t) || 0) + 1));
          continue;
        }
        const p = extractLockupPlaylist(node.lockupViewModel);
        if (p && !seenIds.has(p.id)) {
          seenIds.add(p.id);
          playlists.push(p);
          continue;
        }
      } else {
        for (const [key, val] of Object.entries(node)) {
          if (VIDEO_RENDERERS.has(key)) {
            const v = extractLegacyVideo(val, key, seedVideoId);
            if (v && !seenIds.has(v.id)) {
              seenIds.add(v.id);
              videos.push(v);
              v.tags.forEach((t) => globalTags.set(t, (globalTags.get(t) || 0) + 1));
            }
          }
        }
      }
    }
  }

  const sortedTags = Array.from(globalTags.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([t]) => t)
    .slice(0, 8);

  return { videos, playlists, tags: sortedTags };
}

function findContinuation(data) {
  // 1. Restrict continuation search strictly to secondaryResults (avoid comments section)
  const sec = getPath(data, "contents", "twoColumnWatchNextResults", "secondaryResults");
  if (sec) {
    for (const [node] of walk(sec)) {
      const token =
        node?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token ||
        node?.continuationEndpoint?.continuationCommand?.token ||
        node?.nextContinuationData?.continuation;
      if (typeof token === "string" && token) {
        return token;
      }
    }
  }

  // 2. Check onResponseReceivedEndpoints (for continuation page responses)
  const eps = data?.onResponseReceivedEndpoints || [];
  for (const ep of eps) {
    const items = ep?.appendContinuationItemsAction?.continuationItems ||
      ep?.reloadContinuationItemsCommand?.continuationItems || [];
    for (const item of items) {
      const token = item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token ||
        item?.continuationEndpoint?.continuationCommand?.token;
      if (typeof token === "string" && token) {
        return token;
      }
    }
  }

  return null;
}

const CONTEXT = {
  client: { clientName: "WEB", clientVersion: CLIENT_VERSION, hl: "en", gl: "US", visitorData: VISITOR_ID }
};

async function innertube(endpoint, payload, retries = 2) {
  try {
    const res = await fetch(`https://www.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Origin": "https://www.youtube.com",
        "Referer": "https://www.youtube.com/",
        "User-Agent": USER_AGENT,
        "X-Goog-Visitor-Id": VISITOR_ID
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(12_000)
    });
    if (!res.ok) throw new Error(`YouTube returned status ${res.status}`);
    return await res.json();
  } catch (err) {
    if (retries <= 0) throw err;
    await new Promise((resolve) => setTimeout(resolve, 800));
    return innertube(endpoint, payload, retries - 1);
  }
}

const fetchNext = (payload) => innertube("next", payload);
const fetchBrowse = (payload) => innertube("browse", payload);

function extractPlaylistId(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  const m = trimmed.match(/[?&]list=([A-Za-z0-9_-]+)/);
  if (m && m[1]) return m[1];
  if (/^[A-Za-z0-9_-]{10,}$/.test(trimmed)) return trimmed;
  return null;
}

async function fetchPlaylistTracks(playlistId) {
  const cleanId = String(playlistId || "").trim();
  const browseId = cleanId.startsWith("VL") ? cleanId : `VL${cleanId}`;

  const basePayload = { context: CONTEXT };

  let data = null;
  try {
    data = await fetchBrowse({ ...basePayload, browseId });
  } catch (browseErr) {
    console.warn("Browse failed, will try next endpoint:", browseErr);
  }

  const seenIds = new Set();
  const tracks = [];
  let playlistTitle = null;
  let channel = null;
  let videoCount = null;

  if (data) {
    const header = data?.header?.playlistHeaderRenderer || data?.header || {};
    playlistTitle = firstText(header, "title") || null;
    channel = firstText(header, "ownerText") || null;
    videoCount = firstText(header, "numVideosText") || null;

    for (const [node] of walk(data)) {
      if (!node || typeof node !== "object") continue;

      if (node.playlistVideoRenderer) {
        const v = extractLegacyVideo(node.playlistVideoRenderer, "playlistVideoRenderer");
        if (v && !seenIds.has(v.id)) {
          seenIds.add(v.id);
          tracks.push(v);
        }
      } else if (node.playlistPanelVideoRenderer) {
        const v = extractLegacyVideo(node.playlistPanelVideoRenderer, "playlistPanelVideoRenderer");
        if (v && !seenIds.has(v.id)) {
          seenIds.add(v.id);
          tracks.push(v);
        }
      } else if (node.lockupViewModel) {
        const v = extractLockupVideo(node.lockupViewModel);
        if (v && !seenIds.has(v.id)) {
          seenIds.add(v.id);
          tracks.push(v);
        }
      }
    }
  }

  // Fallback: If browse returned 0 tracks, try /next with playlistId (works for radio mixes & watch mixes)
  if (tracks.length === 0) {
    try {
      const nextData = await fetchNext({ ...basePayload, playlistId: cleanId });
      if (nextData) {
        for (const [node] of walk(nextData)) {
          if (!node || typeof node !== "object") continue;
          if (node.playlistPanelVideoRenderer) {
            const v = extractLegacyVideo(node.playlistPanelVideoRenderer, "playlistPanelVideoRenderer");
            if (v && !seenIds.has(v.id)) {
              seenIds.add(v.id);
              tracks.push(v);
            }
          }
        }
        const panel = getPath(nextData, "contents", "twoColumnWatchNextResults", "playlist", "playlist");
        if (panel) {
          if (!playlistTitle) playlistTitle = panel.title || null;
          if (!channel) channel = panel.ownerName?.simpleText || firstText(panel, "ownerName") || null;
        }
      }
    } catch (_) {}
  }

  return {
    success: true,
    playlist_id: cleanId,
    title: playlistTitle || "Playlist",
    channel: channel || "YouTube",
    video_count: videoCount || `${tracks.length} tracks`,
    track_count: tracks.length,
    tracks,
  };
}

async function fetchRelated(target, videoId, excludeShorts) {
  const data = await fetchNext({ context: CONTEXT, ...target });
  const { videos, playlists, tags } = parseRecommendations(data, videoId);
  return {
    success: true,
    videoId,
    videos: excludeShorts ? videos.filter((v) => !v.is_short) : videos,
    playlists,
    tags,
    continuation_token: findContinuation(data)
  };
}

/**
 * YouTube refuses some kinds of app from some servers, and that changes over time. So a search tries
 * one after another. The fields say where each of them keeps a video.
 */
const SEARCH_CLIENTS = {
  WEB: { host: "www.youtube.com", version: CLIENT_VERSION, params: "EgIQAQ==", node: "videoRenderer" },
  MWEB: { host: "m.youtube.com", version: CLIENT_VERSION, params: "EgIQAQ==", node: "videoWithContextRenderer" },
  WEB_REMIX: { host: "music.youtube.com", version: "1.20261001.01.00", params: "EgWKAQIIAWoKEAkQBRAKEAMQBA==", node: "musicResponsiveListItemRenderer" }
};

/** Collects every value of the given keys. Lighter than walk(), because search answers are large. */
function collect(value, keys, found = {}) {
  if (value === null || typeof value !== "object") return found;
  for (const [key, child] of Object.entries(value)) {
    if (keys.includes(key) && !Array.isArray(value)) (found[key] ||= []).push(child);
    else if (child !== null && typeof child === "object") collect(child, keys, found);
  }
  return found;
}

function searchResult(name, node) {
  if (name !== "WEB_REMIX") {
    return {
      id: node.videoId, title: firstText(node, "title", "headline"), channel: firstText(node, "ownerText", "shortBylineText", "longBylineText"),
      duration: firstText(node, "lengthText")
    };
  }
  const [title = [], details = []] = (node.flexColumns || []).map((column) => (column.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []).map((run) => run.text));
  const duration = details.findLast((text) => /^\d+(?::\d\d)+$/.test(text)) || "";
  return { id: node.playlistItemData?.videoId, title: title.join(""), channel: details.join("").split(" • ")[0], duration };
}

async function searchWith(name, { query, token }) {
  const { host, version, params, node } = SEARCH_CLIENTS[name];
  const response = await fetch(`https://${host}/youtubei/v1/search?prettyPrint=false`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: `https://${host}`, "User-Agent": USER_AGENT },
    body: JSON.stringify({ context: { client: { clientName: name, clientVersion: version, hl: "en", gl: "US" } }, ...(token ? { continuation: token } : { query, params }) }),
    signal: AbortSignal.timeout(7000)
  });
  if (!response.ok) throw new Error(`status ${response.status}`);
  const found = collect(await response.json(), [node, "continuationItemRenderer"]);
  const seen = new Set();
  const videos = (found[node] || []).filter((item) => !item.navigationEndpoint?.reelWatchEndpoint).map((item) => searchResult(name, item))
    .filter((video) => VIDEO_ID_RE.test(video.id || "") && video.title && !seen.has(video.id) && seen.add(video.id))
    .map((video) => ({ ...video, thumbnail: `https://i.ytimg.com/vi/${video.id}/mqdefault.jpg` }));
  const more = found.continuationItemRenderer?.map((item) => item.continuationEndpoint?.continuationCommand?.token).find(Boolean);
  return { success: true, videos, playlists: [], continuation_token: more ? `${name} ${more}` : null };
}

/** One page of search results: videos only, without Shorts. A next page comes from the same client. */
async function searchVideos({ query, continuation }) {
  const [, client, token] = (continuation || "").match(/^(\w+) (.+)$/) || [];
  if (continuation && !SEARCH_CLIENTS[client]) throw new HttpError(400, "Unknown continuation.");
  const problems = [];
  let empty = null;
  for (const name of client ? [client] : Object.keys(SEARCH_CLIENTS)) {
    try {
      const result = await searchWith(name, { query, token });
      if (result.videos.length || client) return result;
      empty = result; // a refusal can also look like an empty answer
    } catch (err) {
      problems.push(`${name}: ${err.name === "TimeoutError" ? "no answer in time" : err.message}`);
    }
  }
  if (empty) return empty;
  console.warn("YouTube search failed:", problems.join(", "));
  throw new HttpError(502, `YouTube refused the search (${problems.join(", ")}).`);
}

/** Uses the song's own video. Without one, or if YouTube has removed it, the best match for the title. */
async function relatedTo(videoId, query, excludeShorts) {
  if (videoId) {
    const result = await fetchRelated({ videoId }, videoId, excludeShorts);
    if (result.videos.length || !query) return result;
  }
  const found = (await searchVideos({ query })).videos[0]?.id;
  if (found && found !== videoId) return fetchRelated({ videoId: found }, found, excludeShorts);
  return { success: true, videoId: videoId || "", videos: [], playlists: [], tags: [], continuation_token: null };
}

function extractVideoId(raw) {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (VIDEO_ID_RE.test(trimmed)) return trimmed;

  const patterns = [
    /(?:v=|v\/|embed\/|youtu\.be\/|shorts\/|\/watch\?v=)([^#&?]{11})/,
    /^[A-Za-z0-9_-]{11}$/,
  ];
  for (const pat of patterns) {
    const m = trimmed.match(pat);
    if (m && m[1] && VIDEO_ID_RE.test(m[1])) return m[1];
  }
  return null;
}

/**
 * GET /recommendations?videoId=&title=&artist=   Related songs and playlists. The title is enough.
 * GET /recommendations?continuation= The next page of those
 * GET /recommendations?playlistId=   Songs in a YouTube playlist
 * GET /recommendations/search?q=     YouTube search, with &continuation= for the next page
 */
export async function handleRecommendations(request, env, url, ctx) {
  if (request.method === "GET" && url.pathname === "/recommendations/search") {
    const query = str(url.searchParams.get("q"), 200);
    const continuation = str(url.searchParams.get("continuation"), 8000);
    if (!query && !continuation) throw new HttpError(400, "Send 'q'.");
    const result = await searchVideos({ query, continuation });
    return jsonResponse(result, 200, result.videos.length ? 900 : 0);
  }
  if (request.method !== "GET" || url.pathname !== "/recommendations") {
    throw new HttpError(404, "Unknown recommendations route.");
  }
  const params = url.searchParams;
  const continuation = params.get("continuation");
  const playlistId = params.has("playlistId") ? extractPlaylistId(params.get("playlistId")) : null;
  const videoId = extractVideoId(params.get("videoId"));
  const query = params.get("title") ? str(`${params.get("artist") || ""} ${params.get("title")}`.trim(), 200) : "";
  if (!continuation && !playlistId && !videoId && !query) throw new HttpError(400, "Send a videoId, title, playlistId or continuation.");

  const excludeShorts = params.get("excludeShorts") === "true";
  const cachePath = `/recommendations/v2?${new URLSearchParams({
    id: playlistId || videoId || query, kind: playlistId ? "playlist" : videoId ? "video" : "title", excludeShorts
  })}`;
  const cacheable = !continuation;
  if (cacheable && !params.has("fresh")) {
    const cached = await getAuthorizedEdgeCache(cachePath, env, url.origin);
    if (cached) return jsonResponse(cached, 200, 900);
  }

  let result;
  try {
    if (continuation) result = await fetchRelated({ continuation: str(continuation, 8000) }, videoId, excludeShorts);
    else if (playlistId) result = await fetchPlaylistTracks(playlistId);
    else result = await relatedTo(videoId, query, excludeShorts);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    console.warn("YouTube request failed:", err);
    throw new HttpError(502, "YouTube did not answer. Try again.");
  }
  const found = result.videos?.length || result.tracks?.length;
  if (cacheable && found) putAuthorizedEdgeCache(cachePath, result, 3600, ctx, env, url.origin);
  return jsonResponse(result, 200, cacheable && found ? 900 : 0);
}
