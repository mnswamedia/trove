import { test as base } from "@playwright/test";
import worker from "../../workers/index.js";
import { ensureSchema } from "../../workers/schema.js";
import { createD1 } from "../worker/d1.js";

export { expect } from "@playwright/test";

const HOSTILE = '<img src=x onerror="window.hacked=1">';
export const SONGS = ["Blinding Lights", "Channa Mereya", "Hello", "Levitating", "Perfect", HOSTILE, "Someone Like You", "Time"];

/** A short tone, so playback is real. */
function tone(seconds) {
  const rate = 8000;
  const data = Buffer.alloc(44 + rate * seconds);
  data.write("RIFF", 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate, 28);
  data.writeUInt16LE(1, 32);
  data.writeUInt16LE(8, 34);
  data.write("data", 36);
  data.writeUInt32LE(rate * seconds, 40);
  for (let i = 44; i < data.length; i += 1) data[i] = 128 + 20 * Math.sin(i / 3);
  return data;
}

const fileFor = (title, index) => (title === HOSTILE ? `song-${index}.m4a` : `${title}.m4a`);

/** The app with stand-ins for Hugging Face and YouTube, and the real Worker code on a test database. */
export const test = base.extend({
  songs: [SONGS, { option: true }],
  seconds: [60, { option: true }],
  signedIn: [true, { option: true }],

  hub: async ({ context, songs, seconds, signedIn }, use) => {
    const audio = tone(seconds);
    const env = { DB: createD1(), API_KEY: "test-key", HF_TOKEN: "hf_secret" };
    await ensureSchema(env.DB);
    const hub = { requests: [], deleted: [], slow: new Set(), missing: new Set(), linkSeconds: 3600, files: songs.map(fileFor), titles: songs, env };
    const realFetch = globalThis.fetch;
    hub.internet = () => new Response("{}", { status: 404 });
    globalThis.fetch = async (url, init) => (String(url).startsWith("https://huggingface.co/") ? huggingFace(new URL(url), init) : hub.internet(String(url), init)); // what the Worker calls
    /** Like the real one: files are a redirect to a link that needs no token and ends after a while. */
    const huggingFace = (url, init) => {
      if (init.headers.Authorization !== "Bearer hf_secret") return new Response("{}", { status: 401 });
      if (url.pathname.endsWith("/tree")) {
        const start = Number(url.searchParams.get("cursor") || 0);
        const more = start + 1000 < hub.files.length;
        return Response.json(hub.files.slice(start, start + 1000).map((path, i) => ({ type: "file", path, size: 1e6 + start + i })),
          { headers: more ? { Link: `<https://huggingface.co${url.pathname}?cursor=${start + 1000}>; rel="next"` } : {} });
      }
      if (url.pathname.endsWith("/batch")) {
        const gone = init.body.trim().split("\n").map((line) => JSON.parse(line).path);
        hub.titles = hub.titles.filter((_, i) => !gone.includes(hub.files[i]));
        hub.files = hub.files.filter((path) => !gone.includes(path));
        hub.deleted.push(...gone);
        return Response.json({ failed: [] });
      }
      const path = decodeURIComponent(url.pathname.split("/resolve/")[1]);
      if (hub.missing.has(path)) return new Response("", { status: 404 });
      return new Response(null, { status: 302, headers: { Location: `https://cdn.test/${encodeURIComponent(path)}?Expires=${Math.floor(Date.now() / 1000) + hub.linkSeconds}` } });
    };
    const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Expose-Headers": "*" };

    await context.route(/^https:\/\//, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: { ...cors, "Access-Control-Allow-Headers": "authorization, range, content-type", "Access-Control-Allow-Methods": "*" } });
      if (url.host === "worker.test") {
        const answer = await worker.fetch(new Request(request.url(), {
          method: request.method(), headers: request.headers(), body: request.postData() ?? undefined
        }), env, { waitUntil() {} });
        return route.fulfill({ status: answer.status, headers: Object.fromEntries(answer.headers), body: Buffer.from(await answer.arrayBuffer()) });
      }
      if (url.host !== "cdn.test") return route.fulfill({ status: 404, headers: cors });
      const path = decodeURIComponent(url.pathname.slice(1));
      hub.requests.push({ path, range: request.headers().range, token: request.headers().authorization, url: request.url() });
      if (Number(url.searchParams.get("Expires")) * 1000 < Date.now()) return route.fulfill({ status: 403, headers: cors });
      if (path === "downloads.json") {
        return route.fulfill({ headers: cors, json: hub.files.map((file, i) => ({
          id: hub.noIds ? "" : hub.titles[i] === "New Song" ? hub.newId : `video${String(i).padStart(6, "0")}`, path: file, title: hub.titles[i], artist: `Artist ${i}`, duration_seconds: seconds, ingested_at: 1.79e9 - i * 86400
        })) });
      }
      if (path.startsWith("metadata/")) return route.fulfill({ headers: cors, json: hub.metadata || {} });
      if (hub.slow.has(path)) await new Promise((resolve) => setTimeout(resolve, 1500));
      const range = /bytes=(\d+)-(\d*)/.exec(request.headers().range || "");
      const from = Number(range?.[1] || 0);
      const to = range?.[2] ? Number(range[2]) : audio.length - 1;
      return route.fulfill({
        status: range ? 206 : 200, body: audio.subarray(from, to + 1),
        headers: { ...cors, "Content-Type": "audio/wav", "Accept-Ranges": "bytes", ...(range && { "Content-Range": `bytes ${from}-${to}/${audio.length}` }) }
      });
    });
    if (signedIn) {
      await context.addInitScript(() => {
        if (location.protocol === "about:" || localStorage.getItem("trove_test")) return;
        localStorage.setItem("trove_test", "1");
        localStorage.setItem("trove_start_tab", "songs");
        localStorage.setItem("trove_worker_base_url", "https://worker.test");
        localStorage.setItem("trove_worker_token", "test-key");
      });
    }
    await use(hub);
    globalThis.fetch = realFetch;
  },

  app: async ({ page, hub, signedIn }, use) => {
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => { if (message.type() === "error" && /Content Security|Uncaught/.test(message.text())) errors.push(message.text()); });
    await page.goto("./");
    if (signedIn) {
      await page.getByRole("listitem").first().waitFor();
      await page.waitForFunction(() => navigator.serviceWorker.controller);
    }
    const app = {
      page, hub, errors,
      row: (title) => page.locator(".row:visible").filter({ hasText: title }),
      play: (title) => app.row(title).locator("button").first().click(),
      playing: (title) => base.expect(page.locator("#bar-title")).toHaveText(title),
      progress: async () => Number(await page.locator("#bar-seek").inputValue())
    };
    await use(app);
    base.expect(errors).toEqual([]);
  }
});
