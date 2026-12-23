/** Song tags. Shared by the Worker and the web app, so both know the same values. Texts are shown as they are here. */
export const TAG_FIELDS = {
  mood: { label: "Mood", max: 3, values: ["calm", "happy", "romantic", "sad", "heartbreak", "longing", "energetic", "playful", "devotional", "nostalgic", "intense", "dreamy", "hopeful", "motivational", "dark", "sensual"] },
  energy: { label: "Energy", values: [1, 2, 3, 4, 5] },
  good_for: { label: "Good for", max: 3, values: ["party", "dance", "workout", "road trip", "night drive", "focus", "sleep", "rain", "wedding", "festival", "morning", "evening", "late night", "chores", "date night", "singing along"] },
  language: { label: "Language", values: ["Hindi", "Urdu", "Punjabi", "Telugu", "Tamil", "Malayalam", "Kannada", "Marathi", "Bengali", "Gujarati", "Bhojpuri", "Rajasthani", "Haryanvi", "Sanskrit", "English", "Spanish", "Korean", "instrumental", "mixed", "other"] },
  decade: { label: "Decade", values: ["before 1960", "1960s", "1970s", "1980s", "1990s", "2000s", "2010s", "2020s", "unknown"] },
  style: { label: "Style", max: 3, values: ["film", "pop", "indie", "folk", "Indian classical", "semi-classical", "ghazal", "qawwali", "bhajan", "bhangra", "item song", "hip hop", "R&B", "rock", "metal", "electronic", "house", "lo-fi", "acoustic", "jazz", "soundtrack", "other"] },
  vocals: { label: "Vocals", values: ["male", "female", "duet", "group", "none", "unknown"] },
  version: { label: "Version", values: ["original", "remix", "lo-fi", "slowed", "live", "unplugged", "cover", "mashup"] }
};
export const CONFIDENCE = ["high", "medium", "low"];
export const SONGS_AT_ONCE = 40;

const FALLBACK = { energy: 3, language: "other", decade: "unknown", vocals: "unknown", version: "original" };

/** Keeps only known values. Returns null if what is left says nothing. */
export function cleanTags(raw) {
  if (!raw || typeof raw !== "object") return null;
  const tags = {};
  for (const [name, { max, values }] of Object.entries(TAG_FIELDS)) {
    if (max) tags[name] = [...new Set(Array.isArray(raw[name]) ? raw[name] : [])].filter((value) => values.includes(value)).slice(0, max);
    else tags[name] = values.includes(raw[name]) ? raw[name] : FALLBACK[name];
  }
  tags.confidence = CONFIDENCE.includes(raw.confidence) ? raw.confidence : "low";
  return tags.confidence === "low" || (tags.mood.length && raw.energy === tags.energy) ? tags : null;
}

/** For a song that Gemini said nothing usable about. It counts as tagged, so it is not sent again and again. */
export const NOTHING_KNOWN = cleanTags({ confidence: "low" });

/** Changes with the title and the artist, because a renamed song has to be tagged again. */
export function tagSource({ title, artist }) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(`${title}\n${artist}`)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return hash.toString(36);
}
