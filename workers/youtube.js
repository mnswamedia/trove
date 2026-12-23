/** YouTube links. Shared by the Worker and the web app, so both accept the same input. */

export function normalizeTargetUrl(rawToken) {
  const clean = String(rawToken || "").trim();
  if (!clean) return "";
  if (/^[a-zA-Z0-9_-]{11}$/.test(clean)) {
    return `https://www.youtube.com/watch?v=${clean}`;
  }

  let parsedStr = clean;
  if (!/^https?:\/\//i.test(parsedStr)) {
    parsedStr = `https://${parsedStr}`;
  }

  try {
    const u = new URL(parsedStr);
    const hostname = u.hostname.toLowerCase();
    const isYouTube = hostname.includes("youtube.com") || hostname === "youtu.be" || hostname.endsWith(".youtu.be");

    if (isYouTube) {
      const ytHost = hostname.startsWith("music.") ? "music.youtube.com" : "www.youtube.com";
      const rawList = (u.searchParams.get("list") || "").trim();
      const listId = /^[a-zA-Z0-9_-]+$/.test(rawList) ? rawList : "";
      const vid = extractYouTubeId(parsedStr);

      if (listId) {
        if (/^RD/i.test(listId)) {
          let mixVid = vid;
          if (!mixVid) {
            const seedMatch = listId.match(/^(?:RDAMVM|RD)([a-zA-Z0-9_-]{11})$/i);
            if (seedMatch && seedMatch[1]) {
              mixVid = seedMatch[1];
            }
          }
          if (mixVid) {
            return `https://${ytHost}/watch?v=${mixVid}&list=${listId}`;
          }
          const hasPlaynext = u.searchParams.get("playnext") === "1" || /^RD(?:EM|MM|CM|QM|GM|KM)/i.test(listId);
          return `https://${ytHost}/playlist?list=${listId}${hasPlaynext ? "&playnext=1" : ""}`;
        }
        return `https://${ytHost}/playlist?list=${listId}`;
      }
      if (vid) {
        return u.pathname.toLowerCase().includes("/shorts/")
          ? `https://www.youtube.com/shorts/${vid}`
          : `https://www.youtube.com/watch?v=${vid}`;
      }
    }

    for (const p of ["si", "su", "feature", "pp", "igsh", "fbclid", "gclid", "ref", "source"]) {
      u.searchParams.delete(p);
    }
    for (const k of Array.from(u.searchParams.keys())) {
      if (/^utm_/i.test(k)) u.searchParams.delete(k);
    }
    return u.toString();
  } catch (_) {
    return parsedStr;
  }
}

export function parseTargetsList(rawText) {
  const tokens = (Array.isArray(rawText) ? rawText.join("\n") : String(rawText || "")).split(/[\r\n\t ]+/);
  const targets = [];
  const seen = new Set();

  for (const token of tokens) {
    const clean = token.trim();
    if (!clean || clean.startsWith("#")) continue;

    const target = normalizeTargetUrl(clean);
    if (target && !seen.has(target)) {
      seen.add(target);
      targets.push(target);
    }
  }
  return targets;
}

export function extractYouTubeId(urlOrId) {
  const m = String(urlOrId || "").match(/(?:youtu\.be\/|youtube\.com\/(?:embed\/|v\/|watch\?(?:.*&)?v=|shorts\/|live\/))([a-zA-Z0-9_-]{11})/i);
  if (m) return m[1];
  if (/^[a-zA-Z0-9_-]{11}$/.test(urlOrId)) return urlOrId;
  return "";
}
