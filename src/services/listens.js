import { api, hasWorker } from "./api.js";
import { countListen } from "./stats.js";

const KEY = "trove_unsent_listens";
let sending = false;

const read = () => {
  try { return JSON.parse(localStorage.getItem(KEY)) || []; } catch (_) { return []; }
};

/** A play counts after 30 seconds or half the song. */
export const countsAsListen = (seconds, duration) => seconds >= 30 || (duration > 0 && seconds >= duration / 2);

export function recordListen(track, seconds, duration, completed) {
  if (!countsAsListen(seconds, duration)) return;
  countListen(track.path);
  const now = new Date();
  const listen = {
    path: track.path, title: track.title, artist: track.artist, duration: Math.round(duration),
    seconds: Math.round(seconds), completed, hour: now.getHours(), day: now.getDay()
  };
  localStorage.setItem(KEY, JSON.stringify([...read(), listen].slice(-200)));
  sendListens();
}

/** Sends what is waiting, one by one. Listens made offline are kept for later. */
export async function sendListens() {
  if (sending || !hasWorker()) return;
  sending = true;
  try {
    for (let list = read(); list.length; list = read()) {
      try {
        await api("/metrics/listen", { body: list[0] });
      } catch (err) {
        if (err.status !== 400) return;
      }
      localStorage.setItem(KEY, JSON.stringify(read().slice(1)));
    }
  } finally {
    sending = false;
  }
}
addEventListener("online", sendListens);
