import { api, ApiError, hasWorker } from "./api.js";
import { OWN_COVER } from "./tracks.js";

/**
 * Files in the library. The Worker hands out links that work for about an hour, and the files come
 * straight from Hugging Face. The service worker does the same behind the files/ addresses, so a
 * song keeps playing after its link has run out.
 */
const local = (path) => new URL(`files/${path}`, document.baseURI).href;
const controlled = () => Boolean(navigator.serviceWorker?.controller);
const getLink = async (path, signal) => (await api("/files/link", { params: { path }, signal })).url;

/** An address for a media element. Before the service worker runs, on a first visit, it is the link itself. */
export const streamUrl = async (path) => (controlled() ? local(encodeURIComponent(path)) : getLink(path));

/** Covers have their own folder, so the service worker can recognise and keep them. */
export async function coverStreamUrl(path) {
  if (controlled()) return local(`covers/${encodeURIComponent(path)}`);
  return path.startsWith(OWN_COVER) ? "" : getLink(path); // own covers need the key, which only the service worker can add
}

export async function fetchFile(path, signal) {
  const url = await getLink(path, signal);
  let response;
  try {
    response = await fetch(url, { signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new ApiError(navigator.onLine ? "Could not reach Hugging Face." : "You are offline.");
  }
  if (!response.ok) throw new ApiError(`Hugging Face answered with an error (${response.status}).`, response.status);
  return response;
}

/** Every file in the library. The list comes in pages. */
export async function listFiles() {
  if (!hasWorker()) throw new ApiError("Add your API key in Settings first.");
  const files = [];
  let cursor = "";
  do {
    const page = await api("/files", { params: cursor ? { cursor } : {}, timeout: 30000, withResponse: true });
    files.push(...page.data.filter((entry) => entry.type === "file"));
    cursor = page.response.headers.get("X-Next-Cursor") || "";
  } while (cursor);
  return files;
}

/** Reads a whole file with progress from 0 to 1. */
export async function downloadFile(path, { signal, onProgress } = {}) {
  // The address the player uses comes first: the browser can then reuse what it already loaded.
  const shared = controlled() && await fetch(local(encodeURIComponent(path)), { signal }).catch(() => null);
  const response = shared?.status === 200 ? shared : await fetchFile(path, signal);
  const total = Number(response.headers.get("Content-Length")) || 0;
  const type = response.headers.get("Content-Type") || "";
  if (!onProgress || !response.body) return response.blob();
  const parts = [];
  let received = 0;
  for (const reader = response.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    received += value.length;
    if (total) onProgress(received / total);
  }
  return new Blob(parts, { type });
}
