import { coverUrl } from "../services/covers.js";
import { next, pause, playerChanged, previous, seek, skip, state, timeChanged, togglePlay } from "./player.js";

const session = navigator.mediaSession;

/** Lock screen, headphones and keyboard media keys. */
export function startMediaSession() {
  if (!session) return;
  const actions = {
    play: () => { if (!state.playing) togglePlay(); },
    pause, stop: pause,
    previoustrack: () => previous(),
    nexttrack: () => next(),
    seekto: ({ seekTime }) => seek(seekTime),
    seekbackward: ({ seekOffset }) => skip(-(seekOffset || 10)),
    seekforward: ({ seekOffset }) => skip(seekOffset || 10)
  };
  for (const [name, action] of Object.entries(actions)) {
    try { session.setActionHandler(name, action); } catch (_) {} // not every browser knows every action
  }
  let shown = null;
  playerChanged.on(() => {
    session.playbackState = !state.track ? "none" : state.playing ? "playing" : "paused";
    if (shown !== state.track) {
      shown = state.track;
      describe(shown);
    }
    showPosition();
  });
  let last = 0;
  timeChanged.on(() => {
    if (Math.abs(state.time - last) < 5) return;
    last = state.time;
    showPosition();
  });
}

async function describe(track) {
  if (!track) {
    session.metadata = null;
    return;
  }
  const info = { title: track.title, artist: track.artist, album: track.album || "Trove" };
  session.metadata = new MediaMetadata(info);
  if (!track.cover) return;
  const src = await coverUrl(track.cover);
  if (src && state.track === track) session.metadata = new MediaMetadata({ ...info, artwork: [{ src, sizes: "512x512", type: "image/jpeg" }] });
}

function showPosition() {
  if (!(state.duration > 0) || !session.setPositionState) return;
  try {
    session.setPositionState({ duration: state.duration, playbackRate: state.rate, position: Math.min(state.time, state.duration) });
  } catch (_) {}
}
