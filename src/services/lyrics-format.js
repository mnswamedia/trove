const TAG = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

const seconds = (match) => Number(match[1]) * 60 + Number(match[2]) + Number(`0.${match[3] || 0}`);

/** "[01:02.50] text" lines, sorted by time. Lines with several times are repeated. */
export function parseLrc(text) {
  const lines = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const words = raw.replace(/\[[^\]]*\]/g, "").trim();
    if (!words) continue;
    for (const match of raw.matchAll(TAG)) lines.push({ time: seconds(match), text: words, roman: "", meaning: "" });
  }
  return lines.sort((a, b) => a.time - b.time);
}

/** Turns any answer we may have saved into lines: {time (or null), text, roman, meaning}. */
export function toLines(data) {
  if (!data) return [];
  if (Array.isArray(data.lines) && data.lines.length) {
    return data.lines.map((line) => ({
      time: Number.isFinite(line.timeSec) ? line.timeSec : null,
      text: String(line.orig || ""), roman: String(line.roman || ""), meaning: String(line.meaning || "")
    })).filter((line) => line.text || line.roman);
  }
  const synced = parseLrc(data.syncedLyrics);
  if (synced.length) return synced;
  return String(data.lyrics || data.plainLyrics || "").trim().split(/\r?\n/).filter(Boolean)
    .map((text) => ({ time: null, text, roman: "", meaning: "" }));
}

/** The line being sung at `time`, or -1 before the first one. */
export function lineAt(lines, time) {
  let found = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].time === null) continue;
    if (lines[i].time > time) break;
    found = i;
  }
  return found;
}
