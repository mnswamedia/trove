import { $, attachMenu, buzz, setIcon, setPressed, setSlider, setText } from "../lib/dom.js";
import { createStep } from "../lib/back-stack.js";
import { formatTime } from "../lib/format.js";
import { swipe } from "../lib/gestures.js";
import { createSheet } from "../lib/sheet.js";
import { showCover } from "../services/covers.js";
import { isLiked, playlistsChanged, toggleLike } from "../services/playlists.js";
import { artistsOf } from "../services/mixes.js";
import { settings } from "../services/settings.js";
import * as player from "../player/player.js";
import { showLyrics } from "./lyrics-view.js";
import { openPicker } from "./track-menu.js";

const { state } = player;
let lyricsOn = false;
let dragging = null; // the slider that is being moved
let lastVolume = 1;

const sheet = createSheet($("player"), {
  handle: null,
  onOpen: () => { draw(); drawTime(); showLyrics(lyricsOn); },
  onClose: () => showLyrics(false)
});
export const openPlayer = () => { if (state.track) sheet.open(); };

function draw() {
  const { track, playing, loading } = state;
  $("bar").hidden = !track;
  if (!track) return sheet.close();
  const video = track.kind === "video";
  if (video && lyricsOn) toggleLyrics(false);
  setText($("bar-title"), track.title);
  setText($("bar-artist"), track.artist);
  setText($("bar-by"), track.artist && `· ${track.artist}`);
  setText($("player-title"), track.title);
  setText($("player-artist"), track.artist);
  setText($("player-source"), track.folder ? `Library / ${track.folder}` : "Library");
  showCover($("bar-cover"), track, { now: true });
  if (sheet.isOpen) showCover($("player-cover"), track, { now: true });
  document.title = playing ? `${track.title}${track.artist ? ` · ${track.artist}` : ""}` : "Trove";

  for (const button of [$("bar-play"), $("player-play")]) {
    const label = playing ? "Pause" : "Play";
    button.title = label;
    button.setAttribute("aria-label", label);
    const symbol = button.firstElementChild;
    setIcon(symbol, loading ? "loader-circle" : playing ? "pause" : "play");
    symbol.classList.toggle("animate-spin", loading);
  }
  const liked = isLiked(track.path);
  for (const button of [$("bar-like"), $("player-like")]) setPressed(button, liked, liked ? "Unlike" : "Like");

  $("video").hidden = !video;
  $("cover-stage").hidden = video || lyricsOn;
  $("lyrics-stage").hidden = video || !lyricsOn;
  $("lyrics-btn").hidden = video;
  $("pip-btn").hidden = !video || !document.pictureInPictureEnabled;
  setPressed($("lyrics-btn"), lyricsOn, lyricsOn ? "Show the cover" : "Show the lyrics");
  setText($("lyrics-btn").lastElementChild, lyricsOn ? "Cover" : "Lyrics");

  setPressed($("shuffle-btn"), state.shuffle, state.shuffle ? "Shuffle is on" : "Shuffle is off");
  setPressed($("repeat-btn"), state.repeat !== "off", { off: "Repeat is off", all: "Repeating the list", one: "Repeating this song" }[state.repeat]);
  setIcon($("repeat-btn").firstElementChild, state.repeat === "one" ? "repeat-1" : "repeat");
  setText($("rate-btn"), `${state.rate}x`);
  drawLoop();
  drawVolume();
  drawSleep();
  return undefined;
}

function drawTime() {
  const { time, duration } = state;
  for (const [slider, current, total] of [["bar-seek", "bar-time", "bar-duration"], ["player-seek", "player-time", "player-duration"]]) {
    if (slider === "player-seek" && !sheet.isOpen) continue;
    const input = $(slider);
    const max = duration || 100;
    if (Number(input.max) !== max) input.max = max;
    setText($(total), formatTime(duration || NaN));
    if (dragging === input) continue;
    setSlider(input, duration ? time : 0);
    setText($(current), formatTime(time));
    input.setAttribute("aria-valuetext", `${formatTime(time)} of ${formatTime(duration)}`);
  }
  if (state.sleep) drawSleep();
}

function drawLoop() {
  const { loop, duration } = state;
  const label = $("loop-btn").lastElementChild;
  setPressed($("loop-btn"), Boolean(loop));
  setText(label, !loop ? "A-B" : loop.b ? `${formatTime(loop.a)}–${formatTime(loop.b)}` : `${formatTime(loop.a)}–?`);
  const range = $("loop-range");
  range.hidden = !loop || !duration;
  if (range.hidden) return;
  range.style.left = `${(loop.a / duration) * 100}%`;
  range.style.width = `${(((loop.b ?? loop.a) - loop.a) / duration) * 100}%`;
}

function drawVolume() {
  const { volume } = settings;
  const name = volume === 0 ? "volume-x" : volume < 0.5 ? "volume-1" : "volume-2";
  setIcon($("volume-btn").firstElementChild, name);
  setIcon($("mute-btn").firstElementChild, name);
  setSlider($("volume"), volume);
  setText($("volume-label"), `${Math.round(volume * 100)}%`);
}

function drawSleep() {
  const { sleep } = state;
  setText($("sleep-label"), !sleep ? "" : sleep.endOfTrack ? "End" : `${Math.max(1, Math.ceil((sleep.until - Date.now()) / 60000))}m`);
}

function seekSlider(id, label) {
  const input = $(id);
  input.addEventListener("input", () => {
    dragging = input;
    setSlider(input, input.value);
    setText($(label), formatTime(Number(input.value)));
  });
  input.addEventListener("change", () => {
    dragging = null;
    player.seek(Number(input.value));
  });
}

function skipBy(seconds) {
  player.skip(seconds);
  buzz();
  const hint = $("skip-hint");
  setText(hint, `${seconds > 0 ? "+" : "−"}${Math.abs(seconds)} s`);
  hint.style.left = seconds > 0 ? "auto" : "10%";
  hint.style.right = seconds > 0 ? "10%" : "auto";
  hint.animate([{ opacity: 1 }, { opacity: 1, offset: 0.6 }, { opacity: 0 }], 600);
}

function toggleMute() {
  if (settings.volume > 0) {
    lastVolume = settings.volume;
    player.setVolume(0);
  } else player.setVolume(lastVolume || 1);
}

/** Back leads from the lyrics to the cover. Closing the player keeps them for the next time. */
const lyricsStep = createStep(() => { if (sheet.isOpen && lyricsOn) toggleLyrics(false); });

function toggleLyrics(on = !lyricsOn) {
  lyricsOn = on;
  if (on) lyricsStep.open();
  else lyricsStep.close();
  draw();
  if (sheet.isOpen) showLyrics(on);
}

const like = () => { if (state.track) toggleLike(state.track); };

export function startPlayerView({ openArtist }) {
  const click = (ids, action) => { for (const id of [ids].flat()) $(id).addEventListener("click", () => action()); };
  click(["bar-play", "player-play"], player.togglePlay);
  click(["bar-prev", "player-prev"], player.previous);
  click(["bar-next", "player-next"], player.next);
  click(["bar-like", "player-like"], like);
  // Anywhere on the bar opens the player, except on the slider and the other buttons.
  $("bar").addEventListener("click", ({ target }) => { if (!target.closest("input, button:not(#bar-open, #bar-expand)")) openPlayer(); });
  click("player-artist", () => { const [name] = artistsOf(state.track); if (name) openArtist(name); });
  click("shuffle-btn", player.toggleShuffle);
  click("repeat-btn", player.cycleRepeat);
  click("loop-btn", player.markLoop);
  click("lyrics-btn", toggleLyrics);
  click("mute-btn", toggleMute);
  click("save-btn", () => openPicker([state.track]));
  click("rate-btn", () => player.setRate(player.RATES[(player.RATES.indexOf(state.rate) + 1) % player.RATES.length]));
  click("pip-btn", () => (document.pictureInPictureElement ? document.exitPictureInPicture() : $("video").requestPictureInPicture().catch(() => {})));
  seekSlider("bar-seek", "bar-time");
  seekSlider("player-seek", "player-time");
  $("volume").addEventListener("input", () => player.setVolume(Number($("volume").value)));
  $("video").addEventListener("click", player.togglePlay);

  attachMenu($("volume-btn"), $("volume-menu"), { side: "top" });
  attachMenu($("sleep-btn"), $("sleep-menu"), { side: "top" });
  $("sleep-menu").addEventListener("click", ({ target }) => {
    const value = target.closest("[data-sleep]")?.dataset.sleep;
    if (value) player.setSleep(value === "track" ? "track" : Number(value));
  });
  $("sleep-menu").addEventListener("beforetoggle", () => {
    for (const item of $("sleep-menu").querySelectorAll("[data-sleep]")) {
      const { sleep } = state;
      item.setAttribute("aria-checked", (!sleep && item.dataset.sleep === "0") || Boolean(sleep?.endOfTrack && item.dataset.sleep === "track"));
    }
  });

  const forward = () => player.next();
  const back = () => player.previous({ always: true });
  swipe($("bar"), { up: openPlayer, left: forward, right: back, follow: $("bar-content") });
  swipe($("cover-stage"), {
    left: forward, right: back, down: sheet.close, follow: $("cover-stage").firstElementChild,
    doubleTap: (event) => skipBy(event.clientX < innerWidth / 2 ? -10 : 10)
  });
  swipe($("player-top"), { down: sheet.close });

  player.playerChanged.on(() => { draw(); drawTime(); });
  player.timeChanged.on(drawTime);
  playlistsChanged.on(draw);
  document.addEventListener("keydown", onKey);
  draw();
}

/** Keyboard shortcuts, unless the key already means something where the focus is. */
function onKey(event) {
  if (event.ctrlKey || event.metaKey || event.altKey || !state.track) return;
  const { target, key } = event;
  if (target.closest("input, textarea, select, [contenteditable], [popover]")) return;
  if (key === " " && target.closest("button, a")) return;
  const otherSheet = [...document.querySelectorAll("dialog[open]")].some((dialog) => dialog !== $("player"));
  if (otherSheet) return;
  const actions = {
    " ": player.togglePlay, ArrowLeft: () => player.skip(-5), ArrowRight: () => player.skip(5),
    n: () => player.next(), p: () => player.previous(), l: like, m: toggleMute,
    "[": () => player.markLoop("a"), "]": () => player.markLoop("b"), "\\": () => player.markLoop("clear")
  };
  const action = actions[key.length === 1 ? key.toLowerCase() : key];
  if (!action) return;
  event.preventDefault();
  action();
}
