import { $, attachMenu, el, icon, setPressed, setText } from "../lib/dom.js";
import { lineAt, toLines } from "../services/lyrics-format.js";
import { loadLyrics, saveOffset } from "../services/lyrics.js";
import { saveSettings, settings } from "../services/settings.js";
import { playerChanged, seek, state, timeChanged } from "../player/player.js";
import { copy } from "./track-menu.js";

const LAYERS = ["lyricsOriginal", "lyricsRoman", "lyricsMeaning"];
const box = $("lyrics");
let visible = false;
let loaded = null; // "path::engine" of what is shown
let data = null;
let lines = [];
let current = -1;
let tapSync = false;
let scrolledAt = 0;
let request = null;

/** The player calls this when the lyrics appear or disappear. */
export function showLyrics(on) {
  visible = on && state.track?.kind === "music";
  if (visible) load();
  else request?.abort();
}

async function load({ fresh = false } = {}) {
  const { track } = state;
  const engine = settings.lyricsEngine === "gemini" ? "gemini" : "standard";
  for (const tab of document.querySelectorAll("[data-engine]")) tab.setAttribute("aria-pressed", tab.dataset.engine === engine);
  const key = `${track.path}::${engine}`;
  if (loaded === key && !fresh) return follow();
  request?.abort();
  request = new AbortController();
  const { signal } = request;
  loaded = key;
  data = null;
  lines = [];
  setTapSync(false);
  message("loader-circle", engine === "gemini" ? "Asking the AI. This can take a minute." : "Looking for lyrics…");
  drawTools();
  try {
    const answer = await loadLyrics(track, engine, { fresh, signal });
    if (signal.aborted) return undefined;
    data = answer;
    lines = toLines(answer);
    drawLines();
  } catch (err) {
    if (signal.aborted) {
      if (loaded === key) loaded = null;
      return undefined;
    }
    loaded = null;
    message("mic-off", err.status === 404 ? "No lyrics found for this song." : err.message, "Try again", () => load({ fresh: true }));
  }
  return drawTools();
}

function message(name, text, action, run) {
  box.replaceChildren(el("div", { class: "flex h-full flex-col items-center justify-center gap-3 text-sm text-muted" },
    icon(name, `w-7 h-7 ${name === "loader-circle" ? "animate-spin" : ""}`), el("p", { class: "max-w-xs" }, text),
    action && el("button", { type: "button", class: "btn", onclick: run }, action)));
}

function drawLines() {
  if (!lines.length) return message("mic-off", "No lyrics found for this song.");
  const synced = lines.some((line) => line.time !== null);
  box.replaceChildren(...lines.map((line) => {
    const parts = [settings.lyricsOriginal && line.text, settings.lyricsRoman && line.roman, settings.lyricsMeaning && line.meaning].filter(Boolean);
    const [first = line.text, ...rest] = parts;
    const content = [first, ...rest.map((text) => el("small", {}, text))];
    return synced ? el("button", { type: "button", class: "lyric", onclick: () => pick(line) }, content)
      : el("p", { class: "lyric !opacity-100" }, content);
  }));
  current = -1;
  box.scrollTop = 0;
  return follow({ jump: true });
}

const offset = () => Number(data?.syncOffsetSec) || 0;

function pick(line) {
  if (line.time === null) return;
  if (!tapSync) {
    seek(line.time - offset());
    return;
  }
  setOffset(line.time - state.time);
  setTapSync(false);
}

function setOffset(value) {
  if (!data) return;
  const next = Math.max(-120, Math.min(120, Math.round(value * 10) / 10));
  saveOffset(state.track, settings.lyricsEngine, data, next);
  drawTools();
  follow();
}

function setTapSync(on) {
  tapSync = on;
  setPressed($("tap-sync"), on, on ? "Now tap the line you hear" : "Tap the line you hear to fix the timing");
}

/** Marks the line being sung and keeps it in the middle, unless the reader has just scrolled. */
function follow({ jump = false } = {}) {
  if (!visible || !lines.length) return;
  const index = lineAt(lines, state.time + offset());
  if (index === current && !jump) return;
  box.children[current]?.classList.remove("is-now");
  current = index;
  const node = box.children[index];
  if (!node || lines[index].time === null) return;
  node.classList.add("is-now");
  if (Date.now() - scrolledAt < 3500) return;
  const smooth = !jump && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  box.scrollTo({ top: node.offsetTop - (box.clientHeight - node.offsetHeight) / 2, behavior: smooth ? "smooth" : "instant" });
}

function drawTools() {
  const layered = lines.some((line) => line.roman || line.meaning);
  $("layers-btn").hidden = !layered;
  $("lyrics-sync").hidden = !lines.some((line) => line.time !== null);
  $("lyrics-copy").hidden = !lines.length;
  setText($("offset-reset"), `${offset() > 0 ? "+" : ""}${offset().toFixed(1)}s`);
  for (const item of $("layers-menu").querySelectorAll("[data-layer]")) item.setAttribute("aria-checked", settings[item.dataset.layer]);
}

export function startLyrics() {
  attachMenu($("layers-btn"), $("layers-menu"), { align: "start" });
  $("layers-menu").addEventListener("click", ({ target }) => {
    const layer = target.closest("[data-layer]")?.dataset.layer;
    if (!layer) return;
    const isLast = settings[layer] && LAYERS.filter((name) => settings[name]).length === 1;
    if (!isLast) saveSettings({ [layer]: !settings[layer] });
    drawTools();
    drawLines();
  });
  for (const tab of document.querySelectorAll("[data-engine]")) {
    tab.addEventListener("click", () => {
      saveSettings({ lyricsEngine: tab.dataset.engine });
      load();
    });
  }
  for (const button of document.querySelectorAll("[data-offset]")) button.addEventListener("click", () => setOffset(offset() + Number(button.dataset.offset)));
  $("offset-reset").addEventListener("click", () => setOffset(0));
  $("tap-sync").addEventListener("click", () => setTapSync(!tapSync));
  $("lyrics-refresh").addEventListener("click", () => load({ fresh: true }));
  $("lyrics-copy").addEventListener("click", () => copy(lines.map((line) => [line.text, line.roman, line.meaning].filter(Boolean).join("\n")).join("\n"), "Lyrics copied."));
  const reading = () => { scrolledAt = Date.now(); };
  box.addEventListener("wheel", reading, { passive: true });
  box.addEventListener("touchmove", reading, { passive: true });
  timeChanged.on(() => follow());
  let path = state.track?.path;
  playerChanged.on(() => {
    if (state.track?.path === path) return;
    path = state.track?.path;
    scrolledAt = 0;
    if (visible && state.track?.kind === "music") load();
  });
}
