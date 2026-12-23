import { emitter } from "../lib/emitter.js";
import { api, hasWorker } from "../services/api.js";
import { trackFor } from "../services/library.js";
import { playerChanged, resume, state, timeChanged, upcoming } from "./player.js";

/** Tells the Worker where this device is, and offers to go on from where another one stopped. */
const DEVICE = "trove_device_id";
const EVERY = 60000;
const MAX_AGE = 14 * 24 * 60 * 60 * 1000;

if (!localStorage.getItem(DEVICE)) localStorage.setItem(DEVICE, crypto.randomUUID());
const device = localStorage.getItem(DEVICE);

export let offer = null; // {name, track, position, list, updatedAt}
export const offerChanged = emitter();

function deviceName() {
  const { userAgent } = navigator;
  const known = [[/iPhone/, "iPhone"], [/iPad/, "iPad"], [/Android.*Mobile/, "Android phone"], [/Android/, "Android tablet"],
    [/Windows/, "Windows PC"], [/Macintosh/, "Mac"], [/CrOS/, "Chromebook"], [/Linux/, "Linux PC"]];
  return known.find(([pattern]) => pattern.test(userAgent))?.[1] || "another device";
}

let sentAt = 0;
let played = false; // a device that only opened the app has nothing to tell
let last = "";

function send(leaving = false) {
  const { track, time, duration } = state;
  if (!played || !track || !hasWorker()) return;
  sentAt = Date.now();
  api("/playback", {
    method: "PUT", keepalive: leaving,
    body: { device, name: deviceName(), path: track.path, title: track.title, artist: track.artist, position: Math.round(time), duration: Math.round(duration) || 0, list: upcoming(leaving ? 50 : 200) }
  }).catch(() => {}); // the next one will do
}

export async function lookForOffer() {
  if (!hasWorker() || state.playing) return;
  const { devices } = await api("/playback").catch(() => ({ devices: [] }));
  const [newest] = devices; // the newest device has the last word, so nothing is offered if that is this one
  const useful = newest && newest.device !== device && Date.now() - newest.updatedAt < MAX_AGE && !state.playing;
  offer = useful ? {
    name: newest.name, position: newest.position, list: newest.list, updatedAt: newest.updatedAt,
    track: trackFor({ path: newest.path, title: newest.title, artist: newest.artist, duration: newest.duration })
  } : null;
  offerChanged.emit();
}

export function acceptOffer() {
  if (!offer) return;
  const { track, list, position } = offer;
  resume(track, list, position);
}

export function startHandoff() {
  playerChanged.on(() => {
    const now = `${state.track?.path} ${state.playing}`;
    if (now === last) return;
    last = now;
    if (state.playing) {
      played = true;
      if (offer) {
        offer = null;
        offerChanged.emit();
      }
    }
    send();
  });
  timeChanged.on(() => { if (state.playing && Date.now() - sentAt > EVERY) send(); });
  addEventListener("pagehide", () => { if (state.playing) send(true); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) lookForOffer(); });
  lookForOffer();
}
