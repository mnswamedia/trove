import { coverStreamUrl } from "./files.js";

/**
 * Song covers. The service worker supplies and keeps them. Covers that are already on the device show
 * at once. The others are downloaded only for rows that stay in view for a moment, a few at a time,
 * so scrolling through the library does not download everything on the way.
 */
const STAY_MS = 120;
const AT_ONCE = 6;
const GIVE_UP_MS = 15000; // a download that hangs must not block the others

const onDevice = new Set(); // addresses
const listed = globalThis.caches ? caches.open("trove-covers").then((cache) => cache.keys())
  .then((keys) => { for (const key of keys) onDevice.add(key.url); }).catch(() => {}) : null;

const jobs = new Map(); // the element around the <img> -> job
const ready = new Set(); // jobs in view that wait for a free place
let running = 0;

const observer = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    const job = jobs.get(target);
    if (!job || job.release) continue;
    clearTimeout(job.timer);
    ready.delete(job);
    if (isIntersecting) job.timer = setTimeout(() => { ready.add(job); startNext(); }, STAY_MS);
  }
});

function startNext() {
  for (const job of ready) {
    if (running >= AT_ONCE) return;
    ready.delete(job);
    running += 1;
    const timer = setTimeout(() => job.release(), GIVE_UP_MS);
    job.release = () => {
      clearTimeout(timer);
      job.release = () => {};
      running -= 1;
      startNext();
    };
    display(job.img, job.src, () => drop(job.host));
  }
}

/** Ends the job of an element, whether it is waiting, downloading or done. */
function drop(host) {
  const job = jobs.get(host);
  if (!job) return;
  jobs.delete(host);
  observer.unobserve(host);
  clearTimeout(job.timer);
  ready.delete(job);
  job.release?.();
}

function display(img, src, done) {
  img.onload = () => { img.hidden = false; onDevice.add(src); done?.(); };
  img.onerror = () => { img.hidden = true; onDevice.delete(src); done?.(); };
  img.src = src;
}

/** Puts a song's cover into an <img>. `now` skips the queue, for the song that is playing. */
export async function showCover(img, track, { now = false } = {}) {
  const path = track?.cover || "";
  if (img.dataset.cover === path) return;
  img.dataset.cover = path;
  img.hidden = true;
  img.onload = null;
  img.onerror = null;
  img.removeAttribute("src"); // also stops a download that is no longer needed
  const host = img.parentElement;
  drop(host);
  if (!path) return;
  await listed;
  const src = await coverUrl(path);
  if (img.dataset.cover !== path || !src) return;
  if (now || onDevice.has(src)) return display(img, src);
  jobs.set(host, { host, img, src });
  observer.observe(host);
}

export const coverUrl = (path) => coverStreamUrl(path).catch(() => "");

export function clearCovers() {
  onDevice.clear();
  return caches.delete("trove-covers");
}
