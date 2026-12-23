import { coverStreamUrl } from "./files.js";

/**
 * Puts a song's cover into an <img>. The service worker supplies and keeps it.
 */
export async function showCover(img, track) {
  const path = track?.cover || "";
  if (img.dataset.cover === path) return;
  img.dataset.cover = path;
  img.hidden = true;
  if (!path) return img.removeAttribute("src");
  const src = await coverUrl(path);
  if (img.dataset.cover !== path || !src) return;
  img.onload = () => { img.hidden = false; };
  img.onerror = () => { img.hidden = true; };
  img.src = src;
}

export const coverUrl = (path) => coverStreamUrl(path).catch(() => "");

export const clearCovers = () => caches.delete("trove-covers");
