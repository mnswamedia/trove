import { emitter } from "../lib/emitter.js";
import * as db from "./db.js";

/** name: [localStorage key, default]. The type of the default decides how the value is stored. */
const FIELDS = {
  workerUrl: ["trove_worker_base_url", __WORKER_URL__],
  workerKey: ["trove_worker_token", ""],
  view: ["trove_view_settings", {}],
  volume: ["trove_volume", 1],
  normalize: ["trove_vol_normalization", true],
  crossfade: ["trove_crossfade_sec", 0],
  effects: ["trove_eq_settings", {}],
  lyricsEngine: ["trove_lyrics_engine", "standard"],
  lyricsOriginal: ["trove_lyrics_show_orig", true],
  lyricsRoman: ["trove_lyrics_show_roman", true],
  lyricsMeaning: ["trove_lyrics_show_meaning", true],
  autoSave: ["trove_auto_save", true],
  endless: ["trove_endless", true],
  startTab: ["trove_start_tab", "home"],
  autoSaveLimitMb: ["trove_auto_save_mb", 500]
};

const OLD_WORKER_KEYS = ["recs", "lyrics", "playlists", "metrics"].map((name) => `trove_worker_${name}_url`);

function read([key, fallback]) {
  const raw = localStorage.getItem(key);
  if (raw === null) return fallback;
  if (typeof fallback === "string") return raw;
  try {
    const value = JSON.parse(raw);
    if (typeof fallback === "boolean") return Boolean(value);
    if (typeof fallback === "number") return Number.isFinite(Number(value)) ? Number(value) : fallback;
    return value && typeof value === "object" ? value : fallback;
  } catch (_) {
    return fallback;
  }
}

export const settings = Object.fromEntries(Object.entries(FIELDS).map(([name, field]) => [name, read(field)]));
export const settingsChanged = emitter();

export function saveSettings(patch) {
  const changed = Object.keys(patch).filter((name) => patch[name] !== settings[name]);
  for (const name of changed) {
    const [key, fallback] = FIELDS[name];
    settings[name] = patch[name];
    localStorage.setItem(key, typeof fallback === "string" ? patch[name] : JSON.stringify(patch[name]));
  }
  if (changed.length) settingsChanged.emit(new Set(changed));
}

/** Lets the service worker ask the Worker for links to files. */
export async function shareAccount() {
  await db.put("kv", { url: settings.workerUrl, key: settings.workerKey }, "account");
  navigator.serviceWorker?.controller?.postMessage("account-changed");
}

/** Accepts what people paste: a full link, a trailing slash or a sub-route. */
export function cleanWorkerUrl(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  return url.origin;
}

if (!settings.workerUrl) {
  const old = OLD_WORKER_KEYS.map((key) => localStorage.getItem(key)).find(Boolean);
  if (old) {
    try { saveSettings({ workerUrl: cleanWorkerUrl(old) }); } catch (_) {}
  }
}
for (const key of OLD_WORKER_KEYS) localStorage.removeItem(key);

const LEGACY_SECRETS = { library: "trove_hf_token", github: "trove_gh_token", gemini: "trove_gemini_api_key" };

/** The old app kept these keys in the browser. They go as soon as the Worker says it has its own. */
export function dropLegacySecrets(health) {
  if (health.library) {
    localStorage.removeItem(LEGACY_SECRETS.library);
    localStorage.removeItem("trove_hf_repo");
  }
  if (health.github) {
    localStorage.removeItem(LEGACY_SECRETS.github);
    localStorage.removeItem("trove_gh_repo");
  }
  if (health.gemini) localStorage.removeItem(LEGACY_SECRETS.gemini);
}

export const hasLegacySecrets = () => Object.values(LEGACY_SECRETS).some((key) => localStorage.getItem(key));
