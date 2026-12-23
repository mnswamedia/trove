/** Finding playlists on YouTube. No browser code, so it is easy to test. */

export const FINDER_FIELDS = ["mood", "good_for", "language", "decade", "style"];
/** Tags that say nothing to YouTube. */
export const VAGUE = new Set(["other", "mixed", "unknown", "singing along"]);
const DAY = 86400000;

/** {language: "Punjabi", good_for: "party"} -> "latest Punjabi party songs 2026 playlist" */
export function playlistQuery(tags, text, latest, year = new Date().getFullYear()) {
  const { mood, good_for: use, language, decade, style } = tags;
  const old = decade && decade !== "2020s"; // "latest songs of the 1990s" finds nothing good
  const fresh = latest && !old;
  return [fresh && "latest", decade, language, mood, style, use, text, !/\bsongs?\b/i.test(text) && "songs", fresh && year, "playlist"].filter(Boolean).join(" ").replace(/\s+/g, " ");
}

/** YouTube's order, but playlists that are kept up to date move up and forgotten ones move down. */
export function rankPlaylists(playlists, latest, now = Date.now()) {
  const place = (playlist, index) => {
    const days = (now - playlist.updatedAt) / DAY;
    return index + (days < 30 ? -4 : days < 90 ? -2 : days > 365 ? 3 : 0) * (latest ? 2 : 1);
  };
  return playlists.map((playlist, index) => [playlist, place(playlist, index)]).sort((a, b) => a[1] - b[1]).map(([playlist]) => playlist);
}
