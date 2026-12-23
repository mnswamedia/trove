/** Chooses songs: for smart playlists, and to go on when a list ends. No browser code, so it is easy to test. */

const DAY = 24 * 60 * 60 * 1000;

export const EMPTY_STATS = { songs: new Map(), pairs: new Map() }; // path -> {plays, last}, path -> Map(path -> times)

/** The same random order for a whole day, so a list does not change while it is open. */
function dailyOrder(path, now) {
  let hash = Math.floor(now / DAY) + 2166136261;
  for (let i = 0; i < path.length; i += 1) hash = Math.imul(hash ^ path.charCodeAt(i), 16777619);
  return (hash ^ (hash >>> 15)) >>> 0;
}

const TAGS = ["mood", "good_for", "language", "decade", "style", "vocals", "version"];
function fitsTags(rules, tags) {
  const asked = TAGS.filter((name) => rules[name]?.length);
  if (!asked.length && !rules.energy) return true;
  if (!tags || (rules.energy && (tags.energy < rules.energy[0] || tags.energy > rules.energy[1]))) return false;
  return asked.every((name) => [rules[name]].flat().some((value) => [tags[name]].flat().includes(value)));
}

/**
 * Rules of a smart playlist. Everything is optional:
 * liked: true, added: days, played: "never" | "recent" | "notRecent" | "often", days: for played,
 * mood, good_for, language, decade, style, vocals, version: a tag, or a list of which one has to fit,
 * energy: [least, most], artist: text, order: "newest" | "plays" | "oldest" | "random", limit: number
 */
export function songsForRules(rules, tracks, { stats = EMPTY_STATS, tags = new Map(), isLiked = () => false, now = Date.now() } = {}) {
  const plays = (track) => stats.songs.get(track.path)?.plays || 0;
  const last = (track) => stats.songs.get(track.path)?.last || 0;
  const since = now - (rules.days || 30) * DAY;
  const artist = (rules.artist || "").trim().toLowerCase();
  const fits = (track) => track.kind === "music" &&
    (!rules.liked || isLiked(track.path)) &&
    (!rules.added || track.addedAt >= now - rules.added * DAY) &&
    fitsTags(rules, tags.get(track.path)) &&
    (!artist || track.artist.toLowerCase().includes(artist)) &&
    (!rules.played || {
      never: !last(track), recent: last(track) >= since, notRecent: last(track) < since, often: plays(track) >= 3
    }[rules.played]);
  const orders = {
    newest: (a, b) => b.addedAt - a.addedAt,
    plays: (a, b) => plays(b) - plays(a) || last(b) - last(a),
    oldest: (a, b) => last(a) - last(b) || a.addedAt - b.addedAt,
    random: (a, b) => dailyOrder(a.path, now) - dailyOrder(b.path, now)
  };
  return tracks.filter(fits).sort(orders[rules.order] || orders.newest).slice(0, rules.limit || 100);
}

/** How well two songs follow each other by their tags. 1 if nothing is known about one of them. */
function likeness(a, b) {
  if (!a || !b) return 1;
  const shared = a.mood.filter((value) => b.mood.includes(value)).length;
  return (1 + shared) * (a.language === b.language ? 1.5 : 0.75) * [2, 1.5, 0.6, 0.2, 0.1][Math.abs(a.energy - b.energy)];
}

/** Lists for Home. Only those with enough songs are shown, the first ones first. */
const MIXES = [
  ["Calm", { mood: ["calm", "dreamy"], energy: [1, 3] }], ["Party", { good_for: ["party", "dance"], energy: [4, 5] }], ["Romantic", { mood: "romantic" }],
  ["Road trip", { good_for: "road trip" }], ["Workout", { good_for: "workout", energy: [4, 5] }], ["Sad", { mood: ["sad", "heartbreak"] }],
  ["Devotional", { mood: "devotional" }], ["Rainy day", { good_for: "rain" }], ["Night drive", { good_for: ["night drive", "late night"] }],
  ["Happy", { mood: ["happy", "playful"] }], ["Nostalgic", { mood: "nostalgic" }], ["Wedding", { good_for: ["wedding", "festival"] }],
  ["Focus", { good_for: "focus" }], ["Sleep", { good_for: "sleep", energy: [1, 2] }]
];
export function moodMixes(tracks, { tags, now, least = 10, most = 8 }) {
  if (!tags.size) return [];
  return MIXES.map(([name, rules]) => ({ name, tracks: songsForRules({ ...rules, order: "random", limit: 100 }, tracks, { tags, now }) }))
    .filter((mix) => mix.tracks.length >= least).slice(0, most);
}

/**
 * Songs that go well after `seed`: of the same mood, language and energy, by the same artist or of the same
 * genre, often played after it, liked or played a lot. There is some chance in it, and no artist fills the
 * whole list.
 */
export function pickSimilar(seed, tracks, { stats = EMPTY_STATS, tags = new Map(), isLiked = () => false, exclude = new Set(), count = 20, now = Date.now(), random = Math.random } = {}) {
  const together = stats.pairs.get(seed.path);
  const artists = new Set(artistsOf(seed));
  const mood = tags.get(seed.path);
  const score = (track) => {
    const { plays = 0, last = 0 } = stats.songs.get(track.path) || {};
    const points = 1 + Math.log2(1 + plays) + (isLiked(track.path) ? 2 : 0) + Math.min(12, 4 * (together?.get(track.path) || 0)) +
      (artistsOf(track).some((name) => artists.has(name)) ? 5 : 0) + (seed.genre && track.genre === seed.genre ? 3 : 0);
    const fit = points * likeness(mood, tags.get(track.path));
    return now - last < DAY / 8 ? fit / 10 : fit;
  };
  const playable = tracks.filter((track) => track.kind === "music" && track.path !== seed.path);
  const fresh = playable.filter((track) => !exclude.has(track.path));
  const perArtist = new Map();
  return (fresh.length ? fresh : playable)
    .map((track) => [track, random() ** (1 / score(track))]) // a weighted draw without repeats
    .sort((a, b) => b[1] - a[1])
    .map(([track]) => track)
    .filter((track) => {
      const name = artistsOf(track)[0] || track.path;
      perArtist.set(name, (perArtist.get(name) || 0) + 1);
      return perArtist.get(name) <= 4;
    })
    .slice(0, count);
}

/** "A, B feat. C" are three artists. "Tyler, The Creator" is one. */
export const artistsOf = (track) => [...new Set((track.artist || "").split(/,\s+(?!the\b)|\s*;\s*|\s+(?:feat\.?|ft\.?|featuring)\s+/i)
  .map((name) => name.replace(/\s+-\s+Topic$|VEVO$/i, "").trim()).filter(Boolean))];

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Artists or albums with their songs, in alphabetical order. */
export function groupSongs(tracks, type) {
  const groups = new Map();
  for (const track of tracks) {
    if (track.kind !== "music" && track.kind !== "video") continue;
    for (const name of type === "album" ? [track.album].filter(Boolean) : artistsOf(track)) {
      const key = name.toLowerCase();
      const group = groups.get(key) || { type, key, name, tracks: [], cover: "" };
      group.tracks.push(track);
      group.cover ||= track.cover;
      groups.set(key, group);
    }
  }
  return [...groups.values()].sort((a, b) => collator.compare(a.name, b.name));
}
