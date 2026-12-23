import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import worker from "../../workers/index.js";
import { pickBestMatch } from "../../workers/routes/lyrics.js";
import { cleanUpHistory } from "../../workers/routes/metrics.js";
import { createD1 } from "./d1.js";

const realFetch = globalThis.fetch;
let env, github;

beforeEach(() => {
  env = { API_KEY: "key", GH_TOKEN: "gh", HF_TOKEN: "hf_secret", DB: createD1() };
  github = { calls: [], reply: () => new Response(null, { status: 204 }) };
  globalThis.fetch = async (url, init) => {
    github.calls.push({ url: String(url), body: init?.body && JSON.parse(init.body) });
    return github.reply(String(url));
  };
});
afterEach(() => (globalThis.fetch = realFetch));

async function call(method, path, body, token = "key") {
  const request = new Request(`https://api.test${path}`, {
    method, headers: { Authorization: `Bearer ${token}` }, body: body && JSON.stringify(body)
  });
  const res = await worker.fetch(request, env, { waitUntil() {} });
  return { status: res.status, ...(await res.json()) };
}

let n = 0;
const op = (type, playlistId, rest) => ({ id: `op${++n}`, type, playlistId, ...rest });
const sync = (...ops) => call("POST", "/playlists/sync", { ops });
const paths = (result, id) => result.playlists.find((p) => p.id === id)?.items.map((i) => i.path);
const songs = (...names) => names.map((path) => ({ path }));

test("every route needs the key", async () => {
  assert.equal((await call("GET", "/playlists", null, "wrong")).status, 401);
  env.API_KEY = "";
  assert.equal((await call("GET", "/playlists")).status, 503);
});

test("two devices adding songs both keep theirs", async () => {
  await sync(op("save", "p", { name: "Mix" }), op("add", "p", { items: songs("a") }));
  await sync(op("add", "p", { items: songs("b", "c") }));
  const result = await sync(op("add", "p", { items: songs("d", "a") }));
  assert.deepEqual(paths(result, "p"), ["a", "b", "c", "d"]);
});

test("a repeated change is applied once", async () => {
  await sync(op("save", "p", { name: "Mix" }));
  const add = op("add", "p", { items: songs("a") });
  await sync(add);
  await sync(op("remove", "p", { paths: ["a"] }));
  assert.deepEqual(paths(await sync(add), "p"), []);
});

test("a deleted playlist does not come back from another device", async () => {
  await sync(op("save", "p", { name: "Mix" }), op("delete", "p"));
  const result = await sync(op("save", "p", { name: "Again" }), op("add", "p", { items: songs("a") }));
  assert.equal(result.playlists.length, 0);
});

test("reordering keeps songs the device did not know about", async () => {
  await sync(op("save", "p", { name: "Mix" }), op("add", "p", { items: songs("a", "b", "new") }));
  assert.deepEqual(paths(await sync(op("order", "p", { paths: ["b", "a"] })), "p"), ["b", "a", "new"]);
});

test("likes and queue work without being created first", async () => {
  const result = await sync(op("add", "_favorites", { items: songs("a") }), op("set", "_queue", { items: songs("x", "y") }));
  assert.deepEqual(paths(result, "_favorites"), ["a"]);
  assert.deepEqual(paths(await sync(op("set", "_queue", { items: songs("y") })), "_queue"), ["y"]);
});

test("one bad change rejects the whole request", async () => {
  assert.equal((await sync(op("save", "p", { name: "Mix" }), op("explode", "p"))).status, 400);
  assert.equal((await call("GET", "/playlists")).playlists.length, 0);
});

test("the migration keeps existing playlists, likes and queue", async () => {
  const sqlite = new DatabaseSync(":memory:");
  // The tables of the first version, as they are on the live database.
  sqlite.exec(`CREATE TABLE playlists (id TEXT PRIMARY KEY, name TEXT NOT NULL, items TEXT NOT NULL DEFAULT '[]', updated_at INTEGER NOT NULL)`);
  const insert = sqlite.prepare("INSERT INTO playlists (id, name, items, updated_at) VALUES (?, ?, ?, 1)");
  insert.run("p", "Old", JSON.stringify([{ path: "b.m4a", name: "b" }, { path: "a.m4a" }, { name: "no path" }]));
  insert.run("_favorites", "Liked", JSON.stringify(["x.m4a", { path: "y.m4a" }]));
  insert.run("broken", "Broken", "not json");
  env.DB = createD1(sqlite);
  const result = await call("GET", "/playlists");
  assert.deepEqual(paths(result, "p"), ["b.m4a", "a.m4a"]);
  assert.deepEqual(paths(result, "_favorites"), ["x.m4a", "y.m4a"]);
  assert.deepEqual(paths(result, "broken"), []);
  env.DB = createD1(sqlite); // another Worker instance: nothing is applied twice
  assert.deepEqual(paths(await call("GET", "/playlists"), "p"), ["b.m4a", "a.m4a"]);
  assert.deepEqual(sqlite.prepare("SELECT name FROM d1_migrations").all().map((row) => row.name), ["0001_init.sql", "0002_sync.sql", "0003_library.sql", "0004_youtube_searches.sql", "0005_tags.sql"]);
});

const VIDEO = "https://youtu.be/dQw4w9WgXcQ";
const dispatch = (extra) => call("POST", "/ingest/dispatch", { targets: VIDEO, request_id: "r1", ...extra });
const lastInputs = () => github.calls.findLast((c) => c.url.endsWith("/dispatches")).body.inputs;

test("a double tap starts one run, and no Hugging Face token is sent", async () => {
  const first = await dispatch({ hf_token: "hf_secret" });
  const second = await dispatch();
  assert.equal(second.run_id, first.run_id);
  assert.equal(github.calls.length, 1);
  assert.equal("hf_token" in lastInputs(), false);
  assert.equal(lastInputs().targets, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
});

test("a refused dispatch closes the run and its songs", async () => {
  github.reply = () => Response.json({ message: "Bad credentials" }, { status: 401 });
  const result = await dispatch();
  assert.equal(result.status, 502);
  const { run, items } = await call("GET", "/ingest/status");
  assert.equal(run.status, "failed");
  assert.equal(items[0].status, "not_started");
  assert.equal(github.calls.filter((c) => c.url.endsWith("/dispatches")).length, 1); // a clear no is not repeated
});

test("the run token works for its own run, until the run ends", async () => {
  await sync(op("save", "p", { name: "Mix" }));
  const { run_id } = await dispatch({ target_playlist_id: "p" });
  const other = await dispatch({ request_id: "r2", format: "mp4" });
  github.calls.pop();
  const token = lastInputs().callback_token;
  const update = (body, id = run_id) => call("POST", "/ingest/update", { run_id: id, ...body }, token);

  assert.equal((await update({ event: "phase_update" }, other.run_id)).status, 401);
  assert.equal((await call("GET", "/playlists", null, token)).status, 401);
  const items = [1, 2].map((i) => ({ track_index: i, url: `u${i}`, title: `T${i}`, song_id: `s${i}` }));
  assert.equal((await update({ event: "tracks_expanded", total_tracks: 2, items })).status, 200);
  await update({ event: "item_started", track_index: 1 });
  await update({ event: "item_ended", track_index: 1, status: "succeeded", size_bytes: 5 });
  await update({ event: "item_ended", track_index: 2, status: "skipped_filter", error: "Short" });
  await update({ event: "phase_update", uploaded_media: 1, playlist_entries: [{ path: "T1 [s1].m4a", title: "T1" }], meta: { callback_token_hash: "x" } });
  await update({ event: "run_ended", phase_detail: "1 imported", succeeded_tracks: 1 });

  const { run, items: rows } = await call("GET", `/ingest/status?run_id=${run_id}`);
  assert.deepEqual([run.status, run.succeeded_tracks, run.failed_tracks, run.phase_detail], ["completed", 1, 0, "1 imported"]);
  assert.deepEqual(rows.map((r) => r.status), ["succeeded", "skipped_filter"]);
  assert.equal(run.meta.uploaded_media, 1);
  assert.equal("callback_token_hash" in run.meta, false);
  assert.deepEqual(paths(await call("GET", "/playlists"), "p"), ["T1 [s1].m4a"]);
  assert.equal((await update({ event: "phase_update" })).status, 401);
});

test("a quiet run is matched to GitHub by its job ID, not by time", async () => {
  const { run_id } = await dispatch();
  env.DB.sqlite.exec("UPDATE ingest_runs SET meta_json = json_set(meta_json, '$.last_telemetry_at', 0)");
  github.reply = () => Response.json({ workflow_runs: [
    { id: 1, display_title: "Ingest run_other", status: "completed", conclusion: "success" },
    { id: 2, display_title: `Ingest ${run_id}`, status: "completed", conclusion: "cancelled" }
  ] });
  const { run, items } = await call("GET", "/ingest/status");
  assert.deepEqual([run.github_run_id, run.status, items[0].status], ["2", "failed", "not_started"]);
});

test("listens are counted, and old history becomes hourly totals", async () => {
  const listen = { path: "a.m4a", title: "A", artist: "B", duration: 100, seconds: 90, completed: true, hour: 21, day: 5 };
  await call("POST", "/metrics/listen", listen);
  await call("POST", "/metrics/listen", { ...listen, seconds: 40, completed: false });
  await cleanUpHistory(env.DB, Date.now() + 366 * 24 * 60 * 60 * 1000);
  const result = await call("GET", "/metrics/summary");
  assert.deepEqual([result.plays, result.seconds, result.peakHour], [2, 130, 21]);
  assert.equal(env.DB.sqlite.prepare("SELECT COUNT(*) AS n FROM play_history").get().n, 0);
});

test("lyrics must match the song", () => {
  const right = { trackName: "Hello", artistName: "Adele", duration: 295, plainLyrics: "x", syncedLyrics: "[00:01.00]x" };
  const wrongArtist = { ...right, artistName: "Lionel Richie", duration: 250 };
  const song = { title: "Adele - Hello (Official Video)", artist: "", duration: 296 };
  assert.equal(pickBestMatch([wrongArtist, right], song), right);
  assert.equal(pickBestMatch([wrongArtist], song), null);
  assert.equal(pickBestMatch([{ ...right, trackName: "Skyfall" }], song), null);
});

test("lyrics offsets survive a lyrics update", async () => {
  const put = (body) => call("PUT", "/lyrics/cache", { path: "a", engine: "standard", ...body });
  assert.equal((await put({ syncOffsetSec: 1 })).status, 404);
  await put({ data: { lyrics: "one" }, syncOffsetSec: 1.5 });
  await put({ data: { lyrics: "two" } });
  const { data } = await call("GET", "/lyrics/cache?path=a&engine=standard");
  assert.deepEqual([data.lyrics, data.syncOffsetSec], ["two", 1.5]);
});

const raw = (path, token = "key") => worker.fetch(new Request(`https://api.test${path}`, { headers: { Authorization: `Bearer ${token}` } }), env, { waitUntil() {} });

test("gives a temporary link and keeps the Hugging Face token to itself", async () => {
  const asked = [];
  globalThis.fetch = async (url, init) => {
    asked.push([String(url), init.headers.Authorization, init.redirect]);
    return new Response(null, { status: 302, headers: { Location: "https://cdn.hf.co/x?Expires=1900000000&Signature=s" } });
  };
  const answer = await (await raw(`/files/link?path=${encodeURIComponent("a b/ü?.m4a")}`)).json();
  assert.deepEqual(answer, { success: true, url: "https://cdn.hf.co/x?Expires=1900000000&Signature=s", expiresAt: 1900000000000 });
  assert.deepEqual(asked, [["https://huggingface.co/buckets/mnswa/trove_dataset/resolve/a%20b%2F%C3%BC%3F.m4a", "Bearer hf_secret", "manual"]]);
  assert.equal((await raw("/files/link?path=x", "wrong")).status, 401);
  assert.equal((await raw("/files/link?path=..")).status, 400);
  assert.equal(asked.length, 1);
});

test("a refused Hugging Face token is not mistaken for a wrong API key", async () => {
  globalThis.fetch = async () => new Response("", { status: 401 });
  const response = await raw("/files");
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /HF_TOKEN/);
});

test("passes the file list on page by page", async () => {
  globalThis.fetch = async (url) => Response.json([{ type: "file", path: "a" }], {
    headers: new URL(url).searchParams.get("cursor") ? {} : { Link: '<https://huggingface.co/api/buckets/x/tree?cursor=abc%3D%3D>; rel="next"' }
  });
  const first = await raw("/files");
  assert.equal(first.headers.get("X-Next-Cursor"), "abc==");
  assert.deepEqual(await first.json(), [{ type: "file", path: "a" }]);
  assert.equal((await raw("/files?cursor=abc%3D%3D")).headers.get("X-Next-Cursor"), null);
});

test("a run gets the Hugging Face token once, and only with its own token", async () => {
  const { run_id } = await dispatch();
  const { callback_token } = lastInputs();
  assert.ok(!JSON.stringify(github.calls).includes("hf_secret"));
  assert.equal((await call("POST", "/ingest/token", { run_id }, "key")).status, 401);
  assert.equal((await call("POST", "/ingest/token", { run_id }, callback_token)).hf_token, "hf_secret");
  assert.equal((await call("POST", "/ingest/token", { run_id }, callback_token)).status, 403);
  assert.ok(!JSON.stringify(await call("GET", "/ingest/status")).includes("hf_secret"));
});

test("a rebuild needs no links", async () => {
  const { status, run_id } = await call("POST", "/ingest/dispatch", { targets: [], backfill: true, request_id: "b" });
  assert.equal(status, 200);
  assert.equal(lastInputs().backfill, "true");
  assert.ok(run_id);
});

const HOUR = 60 * 60 * 1000;
const VIDEOS = ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd"];
const start = (i) => dispatch({ targets: VIDEOS[i], request_id: `s${i}` });
const pastRun = (id, minutes, ageHours, status = "completed") => {
  const created = Date.now() - ageHours * HOUR;
  env.DB.sqlite.prepare("INSERT INTO ingest_runs (id, status, created_at, updated_at, started_at, ended_at, meta_json) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, status, created, created, created, status === "completed" ? created + minutes * 60000 : null, JSON.stringify({ max_minutes: 90, last_telemetry_at: Date.now() }));
};

test("the same links are not downloaded twice at the same time, and a third run is refused", async () => {
  const first = await start(0);
  assert.equal((await dispatch({ targets: VIDEOS[0], request_id: "other" })).run_id, first.run_id);
  assert.equal((await start(1)).status, 200);
  const third = await start(2);
  assert.equal(third.status, 409);
  assert.match(third.error, /one is waiting/);
  assert.equal(github.calls.filter((c) => c.url.endsWith("/dispatches")).length, 2);
});

test("the monthly minutes shorten the last run and then stop new ones", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 5, 20, 12) });
  env.MONTHLY_MINUTES = "200";
  await call("GET", "/health"); // creates the tables
  pastRun("may", 90, 24 * 25); // last month does not count
  pastRun("a", 90, 72);
  pastRun("b", 59, 48);
  assert.deepEqual((await call("GET", "/ingest/history")).usage, { minutes_used: 151, minutes_limit: 200, runs_today: 0, runs_limit: 20 });
  assert.equal((await start(0)).status, 200);
  assert.equal(lastInputs().max_minutes, "34"); // 200 - 151 - 15 to start and stop
  const refused = await start(1);
  assert.equal(refused.status, 429); // the running one counts in full
  assert.match(refused.error, /200 GitHub minutes/);
});

test("there is a limit per day", async () => {
  env.DAILY_RUNS = "2";
  await call("GET", "/health");
  pastRun("a", 1, 1);
  pastRun("b", 1, 2);
  pastRun("c", 1, 30);
  assert.equal((await start(0)).status, 429);
  assert.equal(github.calls.length, 0);
});

test("a server error at GitHub is tried once more, not forever", async () => {
  github.reply = () => new Response("{}", { status: 502 });
  assert.equal((await dispatch()).status, 502);
  assert.equal(github.calls.length, 2);
});

test("Stop ends the run here and on GitHub, and the runner is told", async () => {
  const { run_id } = await dispatch();
  const { callback_token } = lastInputs();
  await call("POST", "/ingest/update", { run_id, event: "run_started", github_run_id: "77" }, callback_token);
  github.reply = (url) => (url.endsWith("/runs/77") ? Response.json({ id: 77, status: "in_progress" }) : new Response(null, { status: 202 }));
  assert.equal((await call("POST", "/ingest/cancel", { run_id })).status, 200);
  assert.ok(github.calls.some((c) => c.url.endsWith("/actions/runs/77/cancel")));
  const { run, items } = await call("GET", "/ingest/status");
  assert.deepEqual([run.status, items[0].status], ["cancelled", "not_started"]);
  assert.equal((await call("POST", "/ingest/update", { run_id, event: "phase_update" }, callback_token)).status, 401);
  assert.equal((await call("POST", "/ingest/token", { run_id }, callback_token)).status, 401);
});

test("the timer ends a run that is stuck, without anyone looking", async () => {
  await call("GET", "/health");
  pastRun("stuck", 0, 2, "in_progress"); // 120 minutes, may take 90 + 15
  pastRun("busy", 0, 1, "in_progress");
  github.reply = (url) => Response.json(url.includes("/workflows/") ? { workflow_runs: [{ id: 5, display_title: "Ingest stuck", status: "in_progress" }] } : {});
  await worker.scheduled({ cron: "*/15 * * * *" }, env);
  const statusOf = (id) => env.DB.sqlite.prepare("SELECT status FROM ingest_runs WHERE id = ?").get(id).status;
  assert.deepEqual([statusOf("stuck"), statusOf("busy")], ["failed", "in_progress"]);
  assert.ok(github.calls.some((c) => c.url.endsWith("/runs/5/cancel")));
});

test("songs left at the end of a run can be told apart from failed ones", async () => {
  const { run_id } = await dispatch();
  const { callback_token } = lastInputs();
  const update = (body) => call("POST", "/ingest/update", { run_id, ...body }, callback_token);
  await update({ event: "tracks_expanded", total_tracks: 3, items: [1, 2, 3].map((i) => ({ track_index: i, url: `u${i}` })) });
  await update({ event: "item_ended", track_index: 1, status: "failed", error: "HTTP Error 500" });
  await update({ event: "item_ended", track_index: 2, status: "skipped_unavailable", error: "Private video" });
  await update({ event: "run_ended" });
  assert.deepEqual((await call("GET", "/ingest/status")).items.map((item) => item.status), ["failed", "skipped_unavailable", "not_started"]);
});

test("recommendations fall back to a search by title", async () => {
  const card = (id) => ({ compactVideoRenderer: { videoId: id, title: { simpleText: `Title ${id}` } } });
  const next = (ids) => ({ contents: { twoColumnWatchNextResults: { secondaryResults: { results: ids.map(card) } } } });
  env.YOUTUBE_API_KEY = "yt";
  let searched = "";
  globalThis.fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/v3/search")) {
      searched = searchParams.get("q");
      return Response.json({ items: [{ id: { videoId: "found000001" } }] });
    }
    if (pathname.endsWith("/v3/videos")) return Response.json({ items: [{ id: "found000001", snippet: { title: "Hello" }, contentDetails: { duration: "PT5M" } }] });
    const body = JSON.parse(init.body);
    github.calls.push(body);
    return Response.json(next(body.videoId === "gone0000001" ? [] : ["other000001"]));
  };
  const known = await call("GET", "/recommendations?videoId=dQw4w9WgXcQ&title=Hello&artist=Adele");
  assert.deepEqual([known.videoId, known.videos.map((video) => video.id), github.calls.length], ["dQw4w9WgXcQ", ["other000001"], 1]);
  for (const videoId of ["", "gone0000001"]) {
    const result = await call("GET", `/recommendations?videoId=${videoId}&title=Hello&artist=Adele`);
    assert.deepEqual([result.videoId, result.videos.length], ["found000001", 1]);
  }
  assert.equal(searched, "Adele Hello");
  assert.equal((await call("GET", "/recommendations?videoId=")).status, 400);
});

test("corrections, covers and the trash can all be undone", async () => {
  const edits = async () => (await call("GET", "/library/edits")).edits;
  await call("PUT", "/library/edit", { path: "A.m4a", title: "New", artist: "Me" });
  const image = "/9j/4AAQSkZJRg==";
  assert.equal((await call("PUT", "/library/cover", { path: "A.m4a", image: "PHN2Zz4=" })).status, 400);
  await call("PUT", "/library/cover", { path: "A.m4a", image });
  const [row] = await edits();
  assert.deepEqual([row.title, row.artist, row.album, row.cover_at > 0, row.trashed_at], ["New", "Me", "", true, null]);
  const picture = await worker.fetch(new Request("https://api.test/library/cover?path=A.m4a", { headers: { Authorization: "Bearer key" } }), env);
  assert.equal(picture.headers.get("Content-Type"), "image/jpeg");
  assert.equal(Buffer.from(await picture.arrayBuffer()).toString("base64"), image);
  await call("POST", "/library/trash", { paths: ["A.m4a", "B.m4a"] });
  assert.deepEqual((await edits()).map((edit) => edit.trashed_at > 0), [true, true]);
  await call("POST", "/library/restore", { paths: ["B.m4a", "A.m4a"] });
  await call("PUT", "/library/cover", { path: "A.m4a", image: "" });
  await call("PUT", "/library/edit", { songs: [{ path: "A.m4a" }, { path: "B.m4a", artist: "It's \"us\"", album: "One" }] });
  assert.deepEqual((await edits()).map((edit) => [edit.path, edit.title, edit.artist, edit.album]), [["B.m4a", "", "It's \"us\"", "One"]]);
  assert.equal((await call("PUT", "/library/edit", { songs: [] })).status, 400);
  assert.equal((await call("PUT", "/library/edit", { songs: [{ artist: "x" }] })).status, 400);
  await call("PUT", "/library/edit", { songs: [{ path: "B.m4a" }] });
  assert.deepEqual(await edits(), []);
});

test("only songs in the trash are deleted for good, and the downloader hears about it", async () => {
  const sent = [];
  let failed = [];
  globalThis.fetch = async (url, init) => {
    sent.push([String(url), init.body.trim().split("\n").map((line) => JSON.parse(line).path)]);
    return Response.json({ failed });
  };
  const song = { path: "A.m4a", extras: ["covers/A.jpg", "metadata/A.json", "downloads.json"] };
  assert.equal((await call("POST", "/library/purge", { songs: [song] })).status, 409);
  assert.equal(sent.length, 0);
  await call("POST", "/library/trash", { paths: ["A.m4a"] });
  failed = [{ path: "A.m4a", error: "Bucket is busy" }];
  assert.equal((await call("POST", "/library/purge", { songs: [song] })).status, 502);
  assert.equal((await call("GET", "/library/edits")).edits.length, 1); // still in the trash
  failed = [{ path: "covers/A.jpg", error: "File not found" }];
  assert.deepEqual((await call("POST", "/library/purge", { songs: [song] })).edits, []);
  assert.deepEqual(sent[1], ["https://huggingface.co/api/buckets/mnswa/trove_dataset/batch", ["A.m4a", "covers/A.jpg", "metadata/A.json"]]);
  const { purgedSongs } = await import("../../workers/routes/library.js");
  const [purged] = await purgedSongs(env.DB);
  assert.ok(purged.path === "A.m4a" && Math.abs(purged.at - Date.now() / 1000) < 5);
});

test("devices share where they are", async () => {
  await call("PUT", "/playback", { device: "pc", name: "Windows PC", path: "A.m4a", title: "A", position: 83, duration: 200, list: ["B.m4a"] });
  await call("PUT", "/playback", { device: "pc", name: "Windows PC", path: "B.m4a", title: "B", position: 5, duration: 100, list: [] });
  const { devices } = await call("GET", "/playback");
  assert.deepEqual(devices.map(({ device, path, position, list }) => [device, path, position, list]), [["pc", "B.m4a", 5, []]]);
  assert.equal((await call("PUT", "/playback", { device: "pc" })).status, 400);
});

test("play counts and songs that are played together", async () => {
  for (const path of ["a", "b", "a", "b"]) {
    await call("POST", "/metrics/listen", { path, title: path, seconds: 60 });
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  const { songs: counts, pairs } = await call("GET", "/metrics/songs");
  assert.deepEqual(counts.map(([path, plays]) => [path, plays]).sort(), [["a", 2], ["b", 2]]);
  assert.deepEqual(pairs, [["a", "b", 2]]);
});

test("smart playlists keep their rules when they are renamed", async () => {
  await sync(op("save", "s", { name: "Fresh", rules: { added: 7 } }));
  const { playlists } = await sync(op("save", "s", { name: "New" }));
  assert.deepEqual([playlists[0].name, playlists[0].rules], ["New", { added: 7 }]);
});

/** Google's search API: `pages` are lists of video IDs. */
function googleSearch(pages, asked = []) {
  return async (url, init) => {
    const { pathname, searchParams, search } = new URL(url);
    assert.equal(init.headers["X-Goog-Api-Key"], "yt");
    assert.ok(!search.includes("yt")); // the key stays out of addresses
    asked.push(pathname.split("/").at(-1));
    if (pathname.endsWith("/videos")) {
      return Response.json({ items: searchParams.get("id").split(",").reverse().map((id) => ({
        id, snippet: { title: `Title & ${id}`, channelTitle: "Adele" }, contentDetails: { duration: id.startsWith("short") ? "PT45S" : id.startsWith("live") ? "P0D" : "PT1H2M3S" }
      })) });
    }
    const page = Number(searchParams.get("pageToken")?.slice(4) || 0);
    assert.equal(searchParams.get("q"), "Hello there");
    return Response.json({ items: pages[page].map((videoId) => ({ id: { videoId } })), ...(pages[page + 1] && { nextPageToken: `PAGE${page + 1}` }) });
  };
}

test("searches YouTube page by page, and keeps the answers", async () => {
  env.YOUTUBE_API_KEY = "yt";
  const asked = [];
  globalThis.fetch = googleSearch([["video000001", "short000001", "live0000001", "video000002"], ["video000003"]], asked);
  const first = await call("GET", "/recommendations/search?q=Hello%20there");
  assert.deepEqual(first.videos.map((video) => video.id), ["video000001", "video000002"]);
  assert.deepEqual([first.videos[0].title, first.videos[0].channel, first.videos[0].duration], ["Title & video000001", "Adele", "1:02:03"]);
  const more = `/recommendations/search?continuation=${encodeURIComponent(first.continuation_token)}`;
  const second = await call("GET", more);
  assert.deepEqual([second.videos.map((video) => video.id), second.continuation_token], [["video000003"], null]);
  assert.deepEqual(asked, ["search", "videos", "search", "videos"]);
  assert.deepEqual((await call("GET", "/recommendations/search?q=hello%20THERE")).videos, first.videos);
  assert.deepEqual((await call("GET", more)).videos, second.videos);
  assert.equal(asked.length, 4);
  await env.DB.prepare("UPDATE youtube_searches SET created_at = 0").run();
  await call("GET", "/recommendations/search?q=Hello%20there");
  assert.equal(asked.length, 6);
  assert.equal((await call("GET", "/recommendations/search?continuation=x")).status, 400);
});

test("says why YouTube cannot be searched, and does not keep the failure", async () => {
  const search = () => call("GET", "/recommendations/search?q=Hello%20there");
  assert.match((await search()).error, /YOUTUBE_API_KEY secret is not set/);
  env.YOUTUBE_API_KEY = "yt";
  const refuse = (status, reason, message = "") => { globalThis.fetch = async () => Response.json({ error: { message, errors: [{ reason }] } }, { status }); };
  refuse(403, "quotaExceeded");
  assert.deepEqual([(await search()).status, /used up/.test((await search()).error)], [429, true]);
  refuse(400, "badRequest", "API key not valid. Please pass a valid API key.");
  assert.match((await search()).error, /does not accept/);
  refuse(403, "accessNotConfigured");
  assert.match((await search()).error, /is enabled/);
  globalThis.fetch = googleSearch([["video000001"]]);
  assert.equal((await search()).videos.length, 1);
});

const good = { mood: ["romantic", "playful"], energy: 3, good_for: ["road trip"], language: "Hindi", decade: "2000s", style: ["film"], vocals: "duet", version: "original", confidence: "high" };
const tagSong = (n, extra) => ({ path: `${n}.m4a`, title: `Song ${n}`, artist: "YRF", seconds: 200, ...extra });

/** Stands in for Gemini. `answer(songs, call)` returns the results for the songs that were sent. */
function gemini(answer) {
  const calls = [];
  env.GEMINI_API_KEY = "g";
  globalThis.fetch = async (url, init) => {
    const { contents, systemInstruction, generationConfig } = JSON.parse(init.body);
    const songs = contents[0].parts[0].text.split("\n").slice(1).map((line) => JSON.parse(line));
    calls.push({ songs, systemInstruction, generationConfig });
    const result = answer(songs, calls.length);
    return result instanceof Response ? result : Response.json({ candidates: [{ content: { parts: [{ text: typeof result === "string" ? result : JSON.stringify(result) }] } }] });
  };
  return calls;
}
const tagsOf = (result) => Object.fromEntries(result.songs.map((row) => [row.path, row.tags]));

test("songs are tagged together, checked, and asked about once more if something is missing", async () => {
  const calls = gemini((songs, call) => (call === 1
    ? [{ id: 0, ...good }, { id: 1, ...good, mood: ["groovy"], energy: 9 }, { id: 3, ...good, mood: ["calm", "calm", "nonsense"], language: "Klingon" }, { id: 99, ...good }]
    : songs.filter((song) => song.id === 1).map(({ id }) => ({ id, ...good, energy: 5 }))));
  const songs = [0, 1, 2, 3].map((n) => tagSong(n));
  const result = await call("POST", "/tags/run", { songs });
  assert.deepEqual(calls.map((item) => item.songs.map((song) => song.id)), [[0, 1, 2, 3], [1, 2]]);
  assert.ok(!JSON.stringify(calls[0].songs).includes(".m4a")); // only what is needed leaves
  const tags = tagsOf(result);
  assert.deepEqual(tags["0.m4a"], good);
  assert.equal(tags["1.m4a"].energy, 5);
  assert.deepEqual([tags["2.m4a"].confidence, tags["2.m4a"].mood], ["low", []]);
  assert.deepEqual([tags["3.m4a"].mood, tags["3.m4a"].language], [["calm"], "other"]);
  assert.equal(result.state.callsLeft, 38);
  await call("POST", "/tags/run", { songs }); // all known, so nothing is asked
  assert.equal(calls.length, 2);
  await call("POST", "/tags/run", { songs: [tagSong(0, { title: "Renamed" }), songs[1]] });
  assert.deepEqual(calls.slice(2).map((item) => item.songs.map((song) => song.title)), [["Renamed"], ["Renamed"]]);
  assert.equal((await call("POST", "/tags/run", { songs: Array.from({ length: 41 }, (_, n) => tagSong(n)) })).status, 400);
});

test("corrected tags stay, and can be taken back", async () => {
  const calls = gemini((songs) => songs.map(({ id }) => ({ id, ...good })));
  await call("PUT", "/tags", { songs: [{ ...tagSong(1), tags: { ...good, mood: ["sad", "bad"], confidence: "low" } }] });
  let [row] = (await call("GET", "/tags")).songs;
  assert.deepEqual([row.tags.mood, row.tags.confidence, row.edited], [["sad"], "high", true]);
  await call("POST", "/tags/run", { songs: [tagSong(1, { title: "Renamed" })] });
  assert.equal(calls.length, 0);
  await call("PUT", "/tags", { songs: [tagSong(1)] });
  assert.deepEqual((await call("GET", "/tags")).songs, []);
  await call("POST", "/tags/run", { songs: [tagSong(1)] });
  [row] = (await call("GET", "/tags")).songs;
  assert.deepEqual([row.tags.mood, row.edited], [good.mood, false]);
});

test("automatic tagging needs an approved trial, pauses after a failure and has a daily limit", async () => {
  let works = false;
  const calls = gemini((songs) => (works ? songs.map(({ id }) => ({ id, ...good })) : new Response("{}", { status: 400 })));
  const run = (n, automatic = true) => call("POST", "/tags/run", { songs: [tagSong(n)], automatic });
  assert.equal((await run(1)).status, 409);
  const { state } = await call("PUT", "/tags/settings", { approved: true });
  assert.deepEqual([state.approved, state.automatic], [true, true]);
  assert.equal((await run(1)).status, 502);
  assert.equal((await run(1)).status, 409); // paused for an hour
  assert.equal(calls.length, 1);
  works = true;
  assert.equal((await run(1, false)).status, 200); // the button works right away
  assert.equal((await run(2)).status, 200);
  await call("PUT", "/tags/settings", { automatic: false });
  assert.equal((await run(3)).status, 409);
  await env.DB.prepare("UPDATE tag_state SET calls = 40").run();
  assert.match((await run(3, false)).error, /at most 40 times a day/);
  await env.DB.prepare("UPDATE tag_state SET day = '2020-01-01'").run();
  assert.equal((await run(3, false)).state.callsLeft, 39);
  env.GEMINI_API_KEY = "";
  assert.equal((await run(4, false)).status, 503);
});

test("finds playlists with their songs, and leaves out jukeboxes, tiny and closed ones", async () => {
  env.YOUTUBE_API_KEY = "yt";
  const lists = { PLgood: 60, PLjuke: 8, PLtiny: 3, PLgone: 20 };
  const asked = [];
  globalThis.fetch = async (url) => {
    const { pathname, searchParams: q } = new URL(url);
    const endpoint = pathname.split("/").at(-1);
    asked.push(endpoint);
    if (endpoint === "search") {
      assert.deepEqual([q.get("type"), q.get("q")], ["playlist", "latest Punjabi songs"]);
      return Response.json({ items: Object.keys(lists).map((playlistId) => ({ id: { playlistId } })) });
    }
    if (endpoint === "playlists") return Response.json({ items: Object.entries(lists).map(([id, itemCount]) => ({ id, snippet: { title: id, channelTitle: "DJ", publishedAt: "2020-01-01T00:00:00Z" }, contentDetails: { itemCount } })) });
    if (endpoint === "playlistItems") {
      const id = q.get("playlistId");
      if (id === "PLgone") return Response.json({ error: { errors: [{ reason: "playlistNotFound" }] } }, { status: 404 });
      const start = Number(q.get("pageToken") || 0);
      const items = Array.from({ length: Math.min(50, lists[id] - start) }, (_, i) => ({ snippet: { publishedAt: `2026-0${start ? 5 : 3}-01T00:00:00Z`, resourceId: { videoId: `${id === "PLjuke" ? "juke" : "song"}${String(start + i).padStart(7, "0")}` } } }));
      return Response.json({ items, ...(start + 50 < lists[id] && { nextPageToken: String(start + 50) }) });
    }
    const ids = q.get("id").split(",");
    assert.ok(ids.length <= 50);
    return Response.json({ items: ids.map((id) => ({ id, snippet: { title: id, channelTitle: "Label" }, contentDetails: { duration: id.startsWith("juke") ? "PT1H" : "PT3M20S" } })) });
  };
  const find = () => call("GET", "/recommendations/playlists?q=latest%20Punjabi%20songs");
  const { playlists } = await find();
  assert.deepEqual(playlists.map((list) => [list.id, list.count, list.songs.length, list.updatedAt]), [["PLgood", 60, 60, Date.parse("2026-05-01T00:00:00Z")]]);
  assert.deepEqual([playlists[0].songs[0].seconds, playlists[0].songs[0].duration], [200, "3:20"]);
  const { length } = asked;
  await find();
  assert.equal(asked.length, length); // kept for a day
});
