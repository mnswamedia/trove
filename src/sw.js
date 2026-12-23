/**
 * Service worker.
 *
 * - App files: cached completely at install, served from the cache, replaced only by a new release.
 * - files/<path>: a private file. The Trove Worker gives a link that works for about an hour, and the
 *   file comes straight from Hugging Face. Range requests are passed on, so songs and videos seek.
 * - Covers are kept in their own cache, which survives new releases.
 */
const VERSION = "__VERSION__";
const FILES = ["__FILES__"];
const SHELL = `trove-shell-${VERSION}`;
const COVERS = "trove-covers";
const SHARED = "trove-shared";
const MAX_COVERS = 1500;
const SCOPE = new URL(self.registration.scope).pathname;

self.addEventListener("install", (event) => {
  // addAll fails as a whole if one file is missing. The old version then stays in place.
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    await cache.addAll(["./", ...FILES.filter((file) => file !== "index.html")].map((url) => new Request(url, { cache: "reload" })));
    // The first version of the app cannot ask the user to update, so replace it straight away.
    if ((await caches.keys()).some((key) => key.startsWith("trove-pwa-"))) await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL, COVERS, SHARED]);
    await Promise.all((await caches.keys()).filter((key) => !keep.has(key)).map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data === "activate") self.skipWaiting();
  if (event.data === "account-changed") {
    account = null;
    links.clear();
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE)) return;
  const path = url.pathname.slice(SCOPE.length);

  if (request.method === "POST" && path === "share") return event.respondWith(receiveShare(request));
  if (request.method !== "GET") return;
  if (path.startsWith("files/covers/")) return event.respondWith(cover(event, path.slice("files/covers/".length)));
  if (path.startsWith("files/")) return event.respondWith(fromLibrary(request, path.slice("files/".length)));
  event.respondWith(appFile(request));
});

async function appFile(request) {
  const cache = await caches.open(SHELL);
  const cached = await cache.match(request.mode === "navigate" ? "./" : request, { ignoreSearch: true, ignoreVary: true });
  return cached || fetch(request);
}

/** Sharing a link to Trove only fills in the import form. Nothing starts without a tap. */
async function receiveShare(request) {
  const form = await request.formData();
  const text = ["url", "text", "title"].map((name) => form.get(name)).filter(Boolean).join("\n");
  await (await caches.open(SHARED)).put("shared", new Response(text));
  return Response.redirect("./?shared=1", 303);
}

let account = null;

function readAccount() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("TroveMediaStorage");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const close = (value) => { db.close(); resolve(value); };
      if (!db.objectStoreNames.contains("kv")) return close(null);
      const get = db.transaction("kv").objectStore("kv").get("account");
      get.onsuccess = () => close(get.result || null);
      get.onerror = () => close(null);
    };
  });
}

const links = new Map(); // path -> promise of {url, expiresAt}

async function askForLink(encodedPath) {
  account ||= await readAccount();
  if (!account?.key) throw new Response("No API key on this device.", { status: 401 });
  const response = await fetch(`${account.url}/files/link?path=${encodedPath}`, { headers: { Authorization: `Bearer ${account.key}` } });
  if (!response.ok) throw response;
  return response.json();
}

/** One link per file, asked for again a minute before it runs out. */
async function linkTo(encodedPath) {
  const known = await links.get(encodedPath)?.catch(() => null);
  if (known && known.expiresAt - Date.now() > 60000) return known.url;
  const asked = askForLink(encodedPath);
  links.set(encodedPath, asked);
  if (links.size > 500) links.delete(links.keys().next().value);
  try {
    return (await asked).url;
  } catch (err) {
    links.delete(encodedPath);
    throw err;
  }
}

async function fromLibrary(request, encodedPath, retry = true) {
  const range = request.headers.get("Range");
  try {
    const response = await fetch(await linkTo(encodedPath), { headers: range ? { Range: range } : {}, signal: request.signal });
    if (response.status !== 403 || !retry) return response;
    links.delete(encodedPath); // the link ended early
    return fromLibrary(request, encodedPath, false);
  } catch (err) {
    return err instanceof Response ? err : Response.error();
  }
}

async function cover(event, encodedPath) {
  const { request } = event;
  const cache = await caches.open(COVERS);
  const cached = await cache.match(request.url, { ignoreVary: true });
  if (cached) return cached;
  const own = decodeURIComponent(encodedPath).match(/^own\/\d+\/(.+)$/)?.[1]; // see OWN_COVER in services/tracks.js
  const response = await (own ? ownCover(own, request.signal) : fromLibrary(request, encodedPath));
  if (response.ok) event.waitUntil(keepCover(cache, request.url, response.clone()).catch(() => {})); // the picture does not wait for this
  return response;
}

/** A cover that was chosen in the app. */
async function ownCover(path, signal) {
  try {
    account ||= await readAccount();
    return await fetch(`${account.url}/library/cover?path=${encodeURIComponent(path)}`, { headers: { Authorization: `Bearer ${account.key}` }, signal });
  } catch (_) {
    return Response.error();
  }
}

let coversAdded = 0;
async function keepCover(cache, url, response) {
  await cache.put(url, new Response(response.body, { headers: { "Content-Type": "image/jpeg" } }));
  if (coversAdded++ % 25) return; // counting them all is slow, so not every time
  const keys = await cache.keys();
  await Promise.all(keys.slice(0, Math.max(0, keys.length - MAX_COVERS)).map((key) => cache.delete(key)));
}
