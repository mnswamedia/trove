import { $ } from "../lib/dom.js";
import { emitter } from "../lib/emitter.js";
import { toast } from "../lib/toast.js";
import { fetchFile, streamUrl } from "../services/files.js";
import { library, trackFor } from "../services/library.js";
import { recordListen } from "../services/listens.js";
import { pickSimilar } from "../services/mixes.js";
import { autoSave, savedUrl } from "../services/offline.js";
import { findPlaylist, isLiked, itemsOf, QUEUE, queueNext, removeFromPlaylist } from "../services/playlists.js";
import { saveSettings, settings } from "../services/settings.js";
import { stats } from "../services/stats.js";
import { trusted } from "../services/tags.js";
import { Engine } from "./engine.js";
import { PlayQueue } from "./play-queue.js";

const STATE_KEY = "trove_playback_state";
export const RATES = [0.75, 1, 1.25, 1.5, 2];

const engine = new Engine($("video"));
const queue = new PlayQueue({
  peek: () => itemsOf(QUEUE)[0]?.path || null,
  take() {
    const { path } = itemsOf(QUEUE)[0];
    queuedCopy = itemsOf(QUEUE)[0];
    removeFromPlaylist(QUEUE, [path]);
    return path;
  },
  putBack: (path) => queueNext([trackFor({ path })])
});
let queuedCopy = null;

/** What the screens show. Change it only through the functions below. */
export const state = {
  track: null, playing: false, loading: false, time: 0, duration: 0, rate: 1,
  shuffle: false, repeat: "off", loop: null, // loop: {a, b}
  sleep: null // {until} or {endOfTrack: true}
};
export const playerChanged = emitter();
export const timeChanged = emitter();

let loadId = 0;
let ready = false; // false after a restart until the song is loaded again
let heard = 0;
let lastTime = 0;
let failures = 0;
let nextRequested = false;
let saveAt = 30; // seconds of listening after which the song is kept on the device

export const mediaElements = () => engine.elements;
export const upcoming = (limit) => queue.upcoming(limit);
const update = (patch) => { Object.assign(state, patch); playerChanged.emit(); };

/** Plays `track` and continues with the rest of `tracks` afterwards. */
export function playFrom(tracks, track) {
  engine.unlock();
  failures = 0;
  queue.playFrom(tracks.map((item) => item.path), track.path);
  return start(track);
}

/** Plays the songs in a random order, starting with any of them. */
export function shufflePlay(tracks) {
  if (!tracks.length) return undefined;
  if (!queue.shuffle) toggleShuffle();
  return playFrom(tracks, tracks[Math.floor(Math.random() * tracks.length)]);
}

/** Goes on where another device stopped. `list` holds the paths that follow. */
export function resume(track, list, at) {
  engine.unlock();
  failures = 0;
  queue.playFrom([track.path, ...list], track.path);
  if (queue.shuffle) { // the list comes in the order it was playing
    queue.setShuffle(false);
    update({ shuffle: false });
  }
  return start(track, { at });
}

/** When the list has ended, goes on with songs from the library that fit the last one. */
function keepGoing() {
  const { track } = state;
  if (!settings.endless || queue.repeat !== "off" || track?.kind !== "music" || queue.peek()) return;
  const exclude = new Set([...queue.recent(), ...queue.list.slice(-200)]);
  queue.extend(pickSimilar(track, library.tracks, { stats, tags: trusted, isLiked, exclude }).map((item) => item.path));
  playerChanged.emit();
}

async function start(track, { at = 0, play = true, fade = 0 } = {}) {
  const id = ++loadId;
  finishListen(false);
  ready = true;
  nextRequested = false;
  saveAt = 30;
  heard = 0;
  lastTime = at;
  update({ track, loading: play, time: at, duration: track.duration, loop: null });
  timeChanged.emit();
  saveState();
  let url;
  try {
    url = await savedUrl(track.path) || await streamUrl(track.path);
    if (id !== loadId) {
      URL.revokeObjectURL(url); // does nothing for a normal link
      return;
    }
  } catch (err) {
    if (id === loadId) failed(track, err);
    return;
  }
  try {
    await engine.load(url, { video: track.kind === "video", lufs: track.lufs, startAt: at, play, fade });
  } catch (err) {
    // The browser wants a tap first. Anything else also arrives as an "error" event, handled below.
    if (id === loadId && err.name === "NotAllowedError") update({ loading: false, playing: false });
  }
}

async function failed(track, reason) {
  const id = loadId;
  let error = reason;
  if (!error) { // the media element does not say why, so ask Hugging Face
    const probe = new AbortController();
    try {
      await fetchFile(track.path, probe.signal);
      error = new Error("The file could not be played on this device.");
    } catch (err) {
      error = err;
    } finally {
      probe.abort();
    }
  }
  if (id !== loadId) return;
  update({ loading: false, playing: false });
  toast(`Could not play "${track.title}". ${error.message}`, { duration: 5000 });
  failures += 1;
  const temporary = !error.status || error.status === 404; // a refused key fails for every song
  if (temporary && navigator.onLine && failures < 3 && queue.peek()) {
    setTimeout(() => { if (id === loadId) next(); }, 1500);
  }
}

export function togglePlay() {
  if (!state.track) return undefined;
  engine.unlock();
  if (!ready) return start(state.track, { at: state.time });
  if (!engine.paused) return engine.pause();
  return engine.play().catch(() => start(state.track, { at: state.time }));
}
export const pause = () => engine.pause();

export function next({ ended = false, fade = 0 } = {}) {
  keepGoing();
  const path = queue.next({ ended });
  if (!path) {
    if (ended) update({ playing: false, loading: false });
    else toast("This was the last song.");
    return;
  }
  const copy = queuedCopy?.path === path ? queuedCopy : { path };
  start(trackFor(copy), { fade });
}

export function previous({ always = false } = {}) {
  if (!always && state.time > 3) return seek(0);
  const path = queue.previous();
  if (path) return start(trackFor({ path }));
  return seek(0);
}

export function seek(seconds) {
  const time = Math.max(0, Math.min(seconds, state.duration || seconds));
  lastTime = time;
  state.time = time;
  if (ready) engine.seek(time);
  timeChanged.emit();
  saveState();
}
export const skip = (seconds) => seek(state.time + seconds);

export function setVolume(volume) {
  saveSettings({ volume: Math.max(0, Math.min(1, volume)) });
  engine.applyVolume();
  playerChanged.emit();
}

export function setRate(rate) {
  engine.setRate(rate);
  update({ rate });
  saveState();
}

export function toggleShuffle() {
  queue.setShuffle(!queue.shuffle);
  update({ shuffle: queue.shuffle });
  saveState();
}

export function cycleRepeat() {
  queue.repeat = { off: "all", all: "one", one: "off" }[queue.repeat];
  update({ repeat: queue.repeat });
  saveState();
}

/** First press sets the start, second press the end, third press clears it. */
export function markLoop(point) {
  const { loop, time } = state;
  if (point === "clear" || (!point && loop?.b)) return update({ loop: null });
  if (point === "a" || !loop) return update({ loop: { a: time, b: null } });
  if (time > loop.a + 0.5) return update({ loop: { ...loop, b: time } });
  return toast("The end has to come after the start.");
}

let sleepTimer = 0;
export function setSleep(value) {
  clearInterval(sleepTimer);
  engine.setMaster(1);
  if (!value) return update({ sleep: null });
  if (value === "track") return update({ sleep: { endOfTrack: true } });
  const until = Date.now() + value * 60000;
  update({ sleep: { until } });
  sleepTimer = setInterval(() => {
    const left = until - Date.now();
    if (left < 10000) engine.setMaster(Math.max(0, left / 10000));
    if (left > 0) return;
    engine.pause();
    setSleep(null);
  }, 250);
  return undefined;
}

function onTime() {
  const { time } = engine;
  const step = time - lastTime;
  if (step > 0 && step < 2) heard += step;
  lastTime = time;
  state.time = time;
  const { loop, duration, track } = state;
  if (loop?.b && time >= loop.b) return seek(loop.a);
  timeChanged.emit();
  saveStateSoon();

  const left = duration - time;
  if (heard > saveAt && track.kind === "music") {
    const id = loadId;
    const retryAt = saveAt < 120 ? saveAt * 2 : Infinity; // mobile networks drop out, so try again at 60 and 120 seconds
    saveAt = Infinity;
    autoSave(track).then((done) => { if (!done && id === loadId) saveAt = retryAt; });
  }
  if (!duration || state.sleep?.endOfTrack) return;
  if (left < 45) keepGoing();
  const upcomingPath = queue.peek({ ended: true });
  if (left < 40 && heard > 30 && !nextRequested && upcomingPath) { // have the next song ready before this one ends
    nextRequested = true;
    const upcomingTrack = library.byPath.get(upcomingPath);
    if (upcomingTrack?.kind === "music") autoSave(upcomingTrack);
  }
  const canFade = settings.crossfade && queue.repeat !== "one" && track.kind === "music" && !loop && !engine.paused;
  const fade = settings.crossfade * state.rate;
  if (canFade && duration > fade * 3 && left > 0.3 && left <= fade && trackKind(upcomingPath) === "music") {
    next({ ended: true, fade: left / state.rate });
  }
  return undefined;
}
const trackKind = (path) => path && trackFor({ path }).kind;

function onEnded() {
  finishListen(true);
  if (state.sleep?.endOfTrack) {
    update({ playing: false });
    return setSleep(null);
  }
  if (queue.repeat === "one") {
    seek(0);
    return engine.play().catch(() => {});
  }
  return next({ ended: true });
}

function finishListen(completed) {
  if (state.track && heard) recordListen(state.track, heard, state.duration, completed || state.time > state.duration * 0.9);
  heard = 0;
}

engine.events.on((name) => {
  if (name === "timeupdate") onTime();
  else if (name === "playing") {
    failures = 0;
    update({ playing: true, loading: false });
  } else if (name === "play") update({ playing: true });
  else if (name === "pause") {
    update({ playing: false, loading: false });
    saveState();
  } else if (name === "waiting") update({ loading: true });
  else if (name === "durationchange") update({ duration: engine.duration || state.track.duration });
  else if (name === "ended") onEnded();
  else if (name === "error" && ready) failed(state.track);
});

let lastSave = 0;
function saveState() {
  lastSave = Date.now();
  if (!state.track) return;
  const { path, title, artist, duration } = state.track;
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify({
      currentTrack: { path, title, artist, duration }, currentTime: state.time, duration: state.duration, rate: state.rate, queue: queue.save()
    }));
  } catch (_) {}
}
const saveStateSoon = () => { if (Date.now() - lastSave > 15000) saveState(); };
addEventListener("pagehide", saveState);
document.addEventListener("visibilitychange", () => { if (document.hidden) saveState(); });

/** Shows the last song, paused where it was. Nothing is loaded until the user presses play. */
export function restorePlayer() {
  if (state.track) return; // the user was faster
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(STATE_KEY)); } catch (_) {}
  if (!saved?.currentTrack?.path) return;
  if (saved.queue) queue.restore(saved.queue);
  else queue.playFrom([saved.currentTrack.path], saved.currentTrack.path);
  engine.rate = RATES.includes(saved.rate) ? saved.rate : 1;
  const track = trackFor(saved.currentTrack);
  update({
    track, time: Number(saved.currentTime) || 0, duration: track.duration || Number(saved.duration) || 0,
    rate: engine.rate, shuffle: queue.shuffle, repeat: queue.repeat
  });
  timeChanged.emit();
}

/** After a refresh the same song may have a better title or a cover. */
export function refreshCurrentTrack() {
  if (state.track && library.byPath.has(state.track.path)) update({ track: library.byPath.get(state.track.path) });
}

export function stopPlayer() {
  loadId += 1;
  engine.pause();
  engine.empty(engine.active);
  ready = false;
  localStorage.removeItem(STATE_KEY);
  Object.assign(queue, { list: [], order: [], position: -1, current: null, history: [] });
  update({ track: null, playing: false, loading: false, time: 0, duration: 0, loop: null });
}

export const hasQueue = () => Boolean(findPlaylist(QUEUE)?.items.length);
