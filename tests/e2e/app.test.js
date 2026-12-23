import { expect, SONGS, test } from "./app.js";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import worker from "../../workers/index.js";

const HOSTILE = SONGS[5];

test("shows the library with titles from the manifest, and names stay text", async ({ app }) => {
  await expect(app.row("Blinding Lights")).toContainText("Artist 0");
  await expect(app.row(HOSTILE)).toBeVisible();
  expect(await app.page.evaluate(() => window.hacked)).toBeUndefined();
  await expect(app.page.locator("#stats")).toContainText("8 songs");
});

test("streams straight from Hugging Face, and the token never reaches the browser", async ({ app }) => {
  await app.play("Hello");
  await app.playing("Hello");
  await expect.poll(app.progress).toBeGreaterThan(0.3);
  const media = app.hub.requests.filter((request) => request.path.endsWith("Hello.m4a"));
  expect(media[0].range).toMatch(/^bytes=/);
  expect(media.every((request) => !request.token && request.url.startsWith("https://cdn.test/"))).toBe(true);
});

test("skipping fast ends on the last song, even when an earlier one loads slowly", async ({ app }) => {
  app.hub.slow.add("Channa Mereya.m4a");
  await app.play("Blinding Lights");
  await app.playing("Blinding Lights");
  await app.page.locator("#bar-next").click();
  await app.page.locator("#bar-next").click();
  await app.playing("Hello");
  await app.page.waitForTimeout(2000);
  await app.playing("Hello");
  await expect.poll(app.progress).toBeGreaterThan(0.5);
});

test("skips a song that is gone and says so", async ({ app }) => {
  app.hub.missing.add("Channa Mereya.m4a");
  await app.play("Channa Mereya");
  await expect(app.page.locator("#toast")).toContainText("Could not play");
  await app.playing("Hello");
});

test("the queue plays first, then the list goes on", async ({ app }) => {
  await app.play("Blinding Lights");
  await app.playing("Blinding Lights");
  await app.row("Time").getByTitle("More").click();
  await app.page.getByRole("menuitem", { name: "Play next" }).click();
  await app.page.locator("#bar-next").click();
  await app.playing("Time");
  await app.page.locator("#bar-next").click();
  await app.playing("Channa Mereya");
});

test("likes and playlists reach the Worker and survive a reload", async ({ app }) => {
  const { page, hub } = app;
  await app.row("Perfect").locator(".like").click();
  await app.row("Hello").getByTitle("More").click();
  await page.getByRole("menuitem", { name: "Save to playlist" }).click();
  await page.locator("#picker-name").fill("Evening");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.locator("#toast")).toContainText('Saved to "Evening"');
  await expect.poll(async () => (await hub.env.DB.prepare("SELECT path FROM playlist_items ORDER BY path").all()).results.map((row) => row.path))
    .toEqual(["Hello.m4a", "Perfect.m4a"]);
  await page.reload();
  await expect(app.row("Perfect").locator(".like")).toHaveAttribute("aria-pressed", "true");
  await page.locator("#playlists-btn").click();
  await page.locator('#playlists-sheet [data-tab="playlists"]').click();
  await expect(page.locator("#playlists-body")).toContainText("Evening");
  await expect(page.locator("#playlists-body")).toContainText("Liked Songs");
});

test("playlists from the first version are kept", async ({ page, hub, context }) => {
  await context.addInitScript(() => {
    if (localStorage.getItem("trove_old")) return;
    localStorage.setItem("trove_old", "1");
    localStorage.setItem("trove_playlists_cache", JSON.stringify([{ id: "pl_1", name: "Old list", items: [{ path: "Time.m4a", name: "Time.m4a" }] }]));
    localStorage.setItem("trove_favorites", JSON.stringify(["Hello.m4a"]));
  });
  await page.goto("./");
  await expect.poll(async () => (await hub.env.DB.prepare("SELECT playlist_id, path FROM playlist_items ORDER BY path").all()).results.map((row) => `${row.playlist_id} ${row.path}`))
    .toEqual(["_favorites Hello.m4a", "pl_1 Time.m4a"]);
});

test("Back and Escape close one layer at a time", async ({ app }) => {
  const { page } = app;
  await app.play("Hello");
  await app.playing("Hello");
  await page.locator("#bar-open").click();
  await expect(page.locator("#player")).toBeVisible();
  await page.locator("#save-btn").click();
  await expect(page.locator("#picker-sheet")).toBeVisible();
  await page.goBack();
  await expect(page.locator("#picker-sheet")).toBeHidden();
  await expect(page.locator("#player")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#player")).toBeHidden();
  await expect(page.locator("#bar-open")).toBeFocused();
  await page.locator("#playlists-btn").click();
  await expect(page.locator("#playlists-sheet")).toBeVisible();
});

test("opens from the cache without a network and plays a downloaded song", async ({ app, context }) => {
  const { page } = app;
  await app.row("Hello").getByTitle("More").click();
  await page.getByRole("menuitem", { name: "Keep on this device" }).click();
  await expect(page.locator("#toast")).toContainText("ready offline");
  await context.unrouteAll();
  await context.setOffline(true);
  await page.reload();
  await expect(page.locator("#library-notice")).toBeVisible();
  await app.play("Hello");
  await expect.poll(app.progress).toBeGreaterThan(0.3);
  await context.setOffline(false);
});

test("remembers the song and the position", async ({ app }) => {
  const { page } = app;
  await app.play("Time");
  await expect.poll(app.progress).toBeGreaterThan(0.2);
  await page.locator("#bar-seek").fill("30");
  await expect.poll(app.progress).toBeGreaterThan(30.2);
  await page.reload();
  await app.playing("Time");
  expect(await app.progress()).toBeGreaterThan(29);
  await page.locator("#bar-play").click();
  await expect.poll(app.progress).toBeGreaterThan(30.5);
});

test("a shared link only fills in the form", async ({ app }) => {
  const { page, hub } = app;
  await page.evaluate(() => {
    const form = document.createElement("form");
    Object.assign(form, { method: "POST", action: "./share", enctype: "multipart/form-data" });
    const input = document.createElement("input");
    Object.assign(input, { name: "text", value: "Listen to this https://youtu.be/dQw4w9WgXcQ?si=abc" });
    form.append(input);
    document.body.append(form);
    form.submit();
  });
  await expect(page.locator("#import-links")).toHaveValue("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  expect((await hub.env.DB.prepare("SELECT COUNT(*) AS runs FROM ingest_runs").first()).runs).toBe(0);
});

/** Controls without a name, outside the screen, or with something else on top of them. */
const findProblems = () => {
  const top = [...document.querySelectorAll("dialog[open]")].at(-1) || document.body;
  return [...top.querySelectorAll("button, input, select")].filter((node) => node.checkVisibility()).filter((node) => {
    const box = node.getBoundingClientRect();
    if (!box.width) return false;
    const named = node.getAttribute("aria-label") || node.textContent.trim() || node.labels?.length || node.title;
    if (!named) return true;
    if (node.closest(".no-scrollbar")) return false;
    if (box.left < -1 || box.right > innerWidth + 1) return true;
    const list = node.closest(".overflow-y-auto, .sheet-body, #player-controls");
    const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
    const area = (list || document.documentElement).getBoundingClientRect();
    if (y < area.top || y > Math.min(area.bottom, innerHeight)) return !list; // can be scrolled to
    const hit = document.elementFromPoint(x, y);
    return !node.contains(hit) && !hit?.contains(node);
  }).map((node) => node.id || node.outerHTML.slice(0, 120));
};

for (const [name, size] of Object.entries({ "its own": null, "a small phone": [320, 568], "a phone on its side": [740, 360] })) {
  test(`everything can be reached on ${name} screen`, async ({ app }) => {
    const { page } = app;
    if (size) await page.setViewportSize({ width: size[0], height: size[1] });
    await app.play("Hello");
    await app.playing("Hello");
    for (const [open, back] of [[null], ["#bar-open"], ["#effects-btn", true], ["#queue-btn", true], ["#save-btn", true], ["#player-close"], ["#import-btn", true], ["#activity-btn", true]]) {
      if (open) await page.locator(open).click();
      await page.waitForTimeout(400);
      expect(await page.evaluate(findProblems), `after ${open}`).toEqual([]);
      if (back) await page.goBack();
      await page.waitForTimeout(250);
    }
  });
}

test("covers show in the list and in the player", async ({ app, hub, context }) => {
  const { page } = app;
  const picture = await readFile("public/icons/icon-32x32.png");
  hub.files.push("covers/Hello.jpg");
  hub.titles = [...hub.titles, ""];
  await context.route(/cdn\.test\/covers/, (route) => route.fulfill({ headers: { "Access-Control-Allow-Origin": "*" }, contentType: "image/png", body: picture }));
  await page.locator("#menu-btn").click();
  await page.locator("#refresh-btn").click();
  await expect(app.row("Hello").locator("img")).toBeVisible();
  await app.play("Hello");
  await expect(page.locator("#bar-cover")).toBeVisible();
  await page.locator("#bar-open").click();
  await expect(page.locator("#player-cover")).toBeVisible();
});

test("a download can be stopped, and the rest started later", async ({ app }) => {
  const { page, hub } = app;
  const starts = [];
  hub.env.GH_TOKEN = "gh";
  hub.internet = (url, init) => {
    if (url.endsWith("/dispatches")) starts.push(JSON.parse(init.body).inputs);
    return url.endsWith("/dispatches") ? new Response(null, { status: 204 }) : Response.json({ workflow_runs: [] });
  };
  await page.locator("#import-btn").click();
  await page.locator("#import-links").fill("https://youtu.be/dQw4w9WgXcQ https://youtu.be/aaaaaaaaaaa");
  await page.locator("#import-submit").click();
  await page.locator("#activity-btn").click();
  await expect(page.locator("#activity-subtitle")).toContainText("of 1500 GitHub minutes");
  await page.locator("#activity-body").getByRole("button", { name: "Stop" }).click();
  await page.locator("#confirm-ok").click();
  await expect(page.locator("#activity-body")).toContainText("Stopped by you");
  await page.getByRole("button", { name: "Download the other 2" }).click();
  await expect.poll(() => starts.length).toBe(2);
  expect(starts[1].targets).toBe(starts[0].targets);
});

test("trying again after a lost answer does not start a second download", async ({ app, context }) => {
  const { page, hub } = app;
  const ids = [];
  hub.env.GH_TOKEN = "gh";
  await context.route("https://worker.test/ingest/dispatch", (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    ids.push(route.request().postDataJSON().request_id);
    return ids.length === 1 ? route.abort() : route.fallback();
  });
  await page.locator("#import-btn").click();
  await page.locator("#import-links").fill("https://youtu.be/dQw4w9WgXcQ");
  await page.locator("#import-submit").click();
  await expect(page.locator("#import-error")).toBeVisible();
  await page.locator("#import-submit").click();
  await expect.poll(() => ids.length).toBe(2);
  expect(ids[1]).toBe(ids[0]);
});

test.describe("first visit", () => {
  test.use({ signedIn: false });
  test("asks for the token and connects", async ({ app }) => {
    const { page } = app;
    await page.getByRole("button", { name: "Open settings" }).click();
    await page.locator("#set-worker").fill("worker.test/playlists");
    await page.locator("#set-key").fill("test-key");
    await page.locator("#account-save").click();
    await expect(page.locator("#account-status")).toContainText("Library: 8 files found");
    await expect(page.locator("#account-status")).toContainText("Worker: connected");
  });
});

test.describe("a large library", () => {
  test.use({ songs: Array.from({ length: 5000 }, (_, i) => `Song ${String(i).padStart(4, "0")}`) });
  test("draws only what is on screen and searches quickly", async ({ app }) => {
    const { page } = app;
    expect(await page.locator(".row").count()).toBeLessThan(40);
    await page.locator("#library-list").evaluate((node) => { node.scrollTop = node.scrollHeight; });
    await expect(app.row("Song 4999")).toBeVisible();
    expect(await page.locator(".row").count()).toBeLessThan(60);
    await page.locator("#search").fill("artist 777");
    await expect(app.row("Song 0777")).toBeVisible();
    await expect(app.row("Song 4999")).toHaveCount(0);
  });
});

test.describe("short songs", () => {
  test.use({ seconds: 8 });
  test("the next song starts by itself and crossfade overlaps", async ({ app }) => {
    const { page } = app;
    await page.evaluate(() => localStorage.setItem("trove_crossfade_sec", "2"));
    await page.reload();
    await app.play("Hello");
    await app.playing("Hello");
    const title = page.locator("#bar-title");
    await expect(title).toHaveText("Levitating", { timeout: 9000 });
    await expect.poll(app.progress).toBeGreaterThan(2.2);
    await expect(title).toHaveText("Perfect", { timeout: 9000 });
  });
});

test("downloads a song into a playlist, shows progress and plays it next", async ({ app }) => {
  const { page, hub } = app;
  let inputs;
  hub.env.GH_TOKEN = "gh";
  hub.internet = (url, init) => {
    if (url.endsWith("/dispatches")) inputs = JSON.parse(init.body).inputs;
    return new Response(url.endsWith("/dispatches") ? null : '{"workflow_runs":[]}', { status: url.endsWith("/dispatches") ? 204 : 200 });
  };
  await app.play("Hello");
  await app.playing("Hello");
  await page.locator("#import-btn").click();
  await page.locator("#import-links").fill("https://youtu.be/dQw4w9WgXcQ");
  await expect(page.locator("#import-count")).toHaveText("1 link found.");
  await page.locator("#import-playlist").selectOption({ label: "New playlist…" });
  await page.locator("#import-new-playlist").fill("Fresh");
  await page.locator("#import-next").check();
  await page.locator("#import-submit").click();
  await page.locator("#toast").getByRole("button", { name: "Show" }).click();
  await expect(page.locator("#activity-body")).toContainText("Waiting");
  expect(inputs.targets).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");

  const report = (body) => fetchWorker(hub, { run_id: inputs.job_id, ...body }, inputs.callback_token);
  await report({ event: "item_started", track_index: 1, song_id: "dQw4w9WgXcQ", title: "New Song", phase: "downloading" });
  await expect(page.locator("#activity-body")).toContainText("Downloading");
  hub.files.push("New Song.m4a");
  hub.titles = [...hub.titles, "New Song"];
  hub.newId = "dQw4w9WgXcQ";
  await report({ event: "item_ended", track_index: 1, status: "succeeded", size_bytes: 1000, playlist_entries: [{ path: "New Song.m4a", title: "New Song" }] });
  await report({ event: "run_ended" });
  await expect(page.locator("#toast")).toHaveText('"New Song" plays next.');
  await page.goBack();
  await expect(app.row("New Song")).toBeVisible();
  await page.locator("#bar-next").click();
  await app.playing("New Song");
  await page.locator("#playlists-btn").click();
  await page.locator('#playlists-sheet [data-tab="playlists"]').click();
  await page.locator("#playlists-body").getByText("Fresh").click();
  await expect(page.locator("#playlists-body .row:visible")).toHaveCount(1);
});

test("shows synced lyrics, follows the song and seeks on a tap", async ({ app }) => {
  const { page, hub } = app;
  hub.internet = (url) => (url.includes("lrclib.net")
    ? Response.json(url.includes("/api/get") ? lrc : [lrc]) : new Response("{}", { status: 404 }));
  const lrc = { id: 1, trackName: "Hello", artistName: "Artist 2", duration: 60, plainLyrics: "One\nTwo", syncedLyrics: "[00:00.10] First line\n[00:40.00] Second <b>line</b>" };
  await app.play("Hello");
  await page.locator("#bar-open").click();
  await page.locator("#lyrics-btn").click();
  await expect(page.locator(".lyric.is-now")).toHaveText("First line");
  await page.getByRole("button", { name: "Second <b>line</b>" }).click();
  await expect(page.locator(".lyric.is-now")).toHaveText("Second <b>line</b>");
  expect(await app.progress()).toBeGreaterThan(39);
});

test("effects can be switched on while a song plays", async ({ app }) => {
  const { page } = app;
  await app.play("Hello");
  await page.locator("#bar-open").click();
  await page.locator("#effects-btn").click();
  await page.locator('[data-preset="bass"]').click();
  await page.locator('[data-room="hall"]').click();
  const before = await app.progress();
  await expect.poll(app.progress).toBeGreaterThan(before + 0.7);
  await expect(page.locator("#effects-label")).toHaveText("Bass");
});

test("swiping a row queues it or saves it, and a long press selects it", async ({ app, context }, info) => {
  test.skip(info.project.name !== "phone", "touch only");
  const { page } = app;
  const cdp = await context.newCDPSession(page);
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
  const drag = async (title, dx, dy = 0) => {
    const box = await app.row(title).boundingBox();
    const x = box.x + 180;
    const y = box.y + 25;
    await touch("touchStart", x, y);
    for (let i = 1; i <= 8; i += 1) await touch("touchMove", x + (dx * i) / 8, y + (dy * i) / 8);
    await touch("touchEnd");
  };
  await drag("Hello", 130);
  await expect(page.locator("#toast")).toContainText('Added "Hello" to the queue');
  await drag("Time", -130);
  await expect(page.locator("#picker-sheet")).toBeVisible();
  await page.goBack();
  await expect(page.locator("#picker-sheet")).toBeHidden();
  const box = await app.row("Perfect").boundingBox();
  await touch("touchStart", box.x + 150, box.y + 25);
  await expect(page.locator("#select-count")).toHaveText("1 selected");
  await touch("touchEnd");
  await expect(page.locator("#select-count")).toHaveText("1 selected");
  await drag("Time", 130);
  await page.waitForTimeout(400); // Chrome ignores a tap right after a swipe
  await app.row("Hello").locator("button").first().tap();
  await expect(page.locator("#select-count")).toHaveText("2 selected");
  await page.goBack();
  await expect(page.locator("#select-bar")).toBeHidden();
  await expect(page.locator("#track-sheet")).toBeHidden();
  await expect(page.locator("#bar")).toBeHidden(); // none of this started a song
});

const fetchWorker = (hub, body, token) => worker.fetch(new Request("https://worker.test/ingest/update", {
  method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body)
}), hub.env, { waitUntil() {} }).then(async (response) => { if (!response.ok) throw new Error(await response.text()); });

test("songs saved by the first version stay on the device", async ({ page, hub }) => {
  await page.goto("./theme.js"); // same storage, but the app is not running yet
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open("TroveMediaStorage", 3);
    request.onerror = () => reject(request.error);
    request.onupgradeneeded = () => {
      for (const name of ["media_blobs", "thumbnails", "lyrics"]) request.result.createObjectStore(name, { keyPath: "path" }).createIndex("cachedAt", "cachedAt");
    };
    request.onsuccess = () => {
      const tx = request.result.transaction("media_blobs", "readwrite");
      tx.objectStore("media_blobs").put({ path: "Hello.m4a", blob: new Blob(["old song"]), cachedAt: 5 });
      tx.oncomplete = () => { request.result.close(); resolve(); };
    };
  }));
  await page.goto("./");
  await page.locator("#filter-btn").click();
  await page.locator("#saved-item").click();
  await expect(page.locator(".row:visible")).toHaveCount(1);
  await expect(page.locator(".row:visible")).toContainText("Hello");
  expect(hub.requests.some((request) => request.path.endsWith("Hello.m4a"))).toBe(false);
});

test("Space presses the focused button, and plays or pauses elsewhere", async ({ app }) => {
  const { page } = app;
  await app.play("Hello");
  await expect(page.locator("#bar-play")).toHaveAttribute("aria-label", "Pause");
  await app.row("Time").locator(".like").focus();
  await page.keyboard.press("Space");
  await expect(app.row("Time").locator(".like")).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("#bar-play")).toHaveAttribute("aria-label", "Pause");
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press("Space");
  await expect(page.locator("#bar-play")).toHaveAttribute("aria-label", "Play");
});

test("related songs can be selected and downloaded", async ({ app, context }) => {
  const { page } = app;
  let sent;
  const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" };
  await context.route("https://worker.test/recommendations*", (route) => route.fulfill({ headers: cors, json: {
    success: true, continuation_token: null, playlists: [{ id: "PL1", title: "A list", channel: "Someone", video_count: "3 videos" }],
    videos: [{ id: "video000001", title: "Already here", channel: "X" }, { id: "aaaaaaaaaaa", title: "<b>New</b>", channel: "Y", duration: "3:10" }]
  } }));
  await context.route("https://worker.test/ingest/dispatch", (route) => {
    if (route.request().method() === "POST") sent = route.request().postDataJSON();
    return route.fulfill({ headers: cors, json: { success: true, run_id: "r1", total_tracks: 1 } });
  });
  await app.play("Hello");
  await page.locator("#bar-open").click();
  await page.locator("#related-btn").click();
  await expect(page.locator("#related-body")).toContainText("In your library");
  await page.getByRole("button", { name: "Select all" }).click();
  await page.getByRole("button", { name: "Download 1", exact: true }).click();
  await expect(page.locator("#toast")).toContainText("Downloading 1 song");
  expect(sent.targets).toEqual(["https://www.youtube.com/watch?v=aaaaaaaaaaa"]);
  await page.locator('#related-tabs [data-tab="playlists"]').click();
  await expect(page.locator("#related-body")).toContainText("A list");
});

test("Related finds the video in the song's metadata file, and always sends the title", async ({ app, context }) => {
  const { page, hub } = app;
  const asked = [];
  await context.route("https://worker.test/recommendations*", (route) => {
    asked.push(Object.fromEntries(new URL(route.request().url()).searchParams));
    return route.fulfill({ headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" }, json: { success: true, videos: [{ id: "aaaaaaaaaaa", title: "Another", channel: "Y" }], playlists: [] } });
  });
  hub.noIds = true;
  await page.locator("#menu-btn").click();
  await page.locator("#refresh-btn").click();
  await expect(page.locator("#refresh-btn")).toBeHidden();
  await page.waitForTimeout(500);
  hub.metadata = { webpage_url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" };
  await app.play("Hello");
  await page.locator("#bar-open").click();
  await page.locator("#related-btn").click();
  await expect(page.locator("#related-body")).toContainText("Another");
  expect(asked[0]).toMatchObject({ videoId: "dQw4w9WgXcQ", title: "Hello", artist: "Artist 2" });
  await page.goBack();
  await expect(page.locator("#related-sheet")).toBeHidden();
  hub.metadata = {};
  await page.locator("#player-next").click();
  await page.locator("#related-btn").click();
  await expect(page.locator("#related-body")).toContainText("Another");
  await expect.poll(() => asked.at(-1)).toMatchObject({ videoId: "", title: "Levitating" });
});

test("a tap anywhere on the small bar opens the player, its buttons do not", async ({ app }) => {
  const { page } = app;
  await app.play("Hello");
  await app.playing("Hello");
  for (const place of ["#bar-title", "#bar-time", "#bar-cover", "#bar-duration"]) {
    const box = await page.locator(place === "#bar-cover" ? "#bar-open" : place).boundingBox();
    const [x, y] = [box.x + 5, box.y + box.height / 2];
    if (await page.evaluate(() => navigator.maxTouchPoints)) await page.touchscreen.tap(x, y);
    else await page.mouse.click(x, y);
    await expect(page.locator("#player")).toBeVisible();
    await page.waitForTimeout(500); // the same tap must not close it again
    await expect(page.locator("#player")).toBeVisible();
    await page.locator("#player-close").click();
    await expect(page.locator("#player")).toBeHidden();
  }
  await page.locator("#bar-play").click();
  await page.waitForTimeout(300);
  await expect(page.locator("#player")).toBeHidden();
});

test("the small bar keeps its height while the length of a song is unknown", async ({ app }) => {
  const { page } = app;
  await app.play("Hello");
  await expect.poll(app.progress).toBeGreaterThan(0.2);
  const height = () => page.locator("#bar").evaluate((node) => node.offsetHeight);
  const before = await height();
  await page.locator("#bar-duration").evaluate((node) => { node.textContent = "--:--"; });
  expect(await height()).toBe(before);
  const { lines, clipped } = await page.locator(".bar-times").evaluate((node) => ({
    lines: Math.max(...[...node.querySelectorAll("span")].map((span) => span.getClientRects().length)), clipped: node.scrollWidth > node.clientWidth + 1
  }));
  expect([lines, clipped]).toEqual([1, false]);
});

test("a song is kept after 30 seconds, on mobile data too", async ({ app, context }) => {
  const { page } = app;
  await context.addInitScript(() => Object.defineProperty(navigator, "connection", { value: { type: "cellular", saveData: true } }));
  await page.reload();
  await app.play("Hello");
  await expect.poll(app.progress).toBeGreaterThan(0.2);
  await page.evaluate(() => { document.querySelector("#rate-btn").click(); document.querySelector("#rate-btn").click(); document.querySelector("#rate-btn").click(); }); // twice the speed
  const kept = () => page.evaluate(() => new Promise((resolve) => {
    const request = indexedDB.open("TroveMediaStorage");
    request.onsuccess = () => {
      const all = request.result.transaction("media_info").objectStore("media_info").getAllKeys();
      all.onsuccess = () => { request.result.close(); resolve(all.result); };
    };
  }));
  expect(await kept()).toEqual([]);
  await expect.poll(kept, { timeout: 22000 }).toContain("Hello.m4a");
});

test.describe("covers in a large library", () => {
  const songs = Array.from({ length: 1000 }, (_, i) => `Song ${String(i).padStart(4, "0")}`);
  test.use({ songs });
  test("only covers that stay in view are downloaded", async ({ app, context }) => {
    const { page, hub } = app;
    const picture = await readFile("public/icons/icon-32x32.png");
    const asked = new Set();
    hub.files.push(...songs.map((name) => `covers/${name}.jpg`));
    hub.titles = [...songs, ...songs.map(() => "")];
    await context.route(/cdn\.test\/covers/, (route) => {
      asked.add(decodeURIComponent(new URL(route.request().url()).pathname));
      return route.fulfill({ headers: { "Access-Control-Allow-Origin": "*" }, contentType: "image/png", body: picture });
    });
    await page.locator("#menu-btn").click();
    await page.locator("#refresh-btn").click();
    await expect(app.row("Song 0001").locator("img")).toBeVisible();
    const list = page.locator("#library-list");
    const onScreen = await list.evaluate((node) => Math.ceil(node.clientHeight / 56) + 1);
    await page.waitForTimeout(500);
    expect(asked.size).toBeLessThanOrEqual(onScreen);
    asked.clear();
    await list.evaluate(async (node) => { // a quick scroll past 700 songs
      for (let i = 0; i < 70; i += 1) {
        node.scrollTop += 560;
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
    });
    await expect(app.row("Song 0702").locator("img")).toBeVisible();
    await page.waitForTimeout(500);
    expect(asked.size).toBeLessThanOrEqual(onScreen + 6);
  });
});

test("videos use the video screen, songs the cover", async ({ app, hub }) => {
  const { page } = app;
  hub.files.push("Clip.mp4");
  hub.titles = [...hub.titles, "Clip"];
  await page.locator("#menu-btn").click();
  await page.locator("#refresh-btn").click();
  await app.play("Clip");
  await page.locator("#bar-open").click();
  await expect(page.locator("#video")).toBeVisible();
  await expect.poll(app.progress).toBeGreaterThan(0.3);
  await page.locator("#player-next").click();
  await expect(page.locator("#video")).toBeHidden();
  await expect(page.locator("#cover-stage")).toBeVisible();
});

test.describe("updates", () => {
  test("a new version waits for the user, then replaces the old one", async ({ page, hub }) => {
    expect(hub.files.length).toBeGreaterThan(0);
    let version = "first";
    const server = createServer(async (request, response) => { // its own site, so the test can publish a new version
      const name = new URL(request.url, "http://x").pathname.slice(1) || "index.html";
      const body = await readFile(`dist/${name}`).catch(() => null);
      const types = { html: "text/html", js: "text/javascript", css: "text/css" };
      response.writeHead(body ? 200 : 404, { "Content-Type": types[name.split(".").pop()] || "application/octet-stream" });
      response.end(name === "sw.js" ? String(body).replace(/VERSION = "\w+"/, `VERSION = "${version}"`) : body);
    }).listen(0);
    try {
      await page.goto(`http://localhost:${server.address().port}/`);
      await page.waitForFunction(() => navigator.serviceWorker.controller);
      const shells = () => page.evaluate(async () => (await caches.keys()).filter((key) => key.startsWith("trove-shell-")));
      expect(await shells()).toEqual(["trove-shell-first"]);
      version = "second";
      await page.locator("#menu-btn").click();
      await page.locator("[data-open=settings]").click();
      await page.locator("#update-btn").click();
      await expect(page.locator("#toast")).toContainText("A new version is ready");
      expect(await shells()).toContain("trove-shell-first");
      await Promise.all([page.waitForEvent("load"), page.locator("#toast button").click()]);
      await expect.poll(shells).toEqual(["trove-shell-second"]);
      await expect(page.locator(".row").first()).toBeVisible();
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
});

test("keeps playing after a link has run out", async ({ app }) => {
  const { page, hub } = app;
  hub.linkSeconds = 62; // the app replaces a link one minute before its end
  await app.play("Hello");
  await expect.poll(app.progress).toBeGreaterThan(0.3);
  await page.waitForTimeout(2200);
  hub.linkSeconds = 3600;
  const links = () => new Set(hub.requests.filter((request) => request.path === "Hello.m4a").map((request) => request.url)).size;
  expect(links()).toBe(1);
  await page.locator("#bar-next").click();
  await app.playing("Levitating");
  await app.play("Hello");
  await expect.poll(app.progress).toBeGreaterThan(0.3);
  expect(links()).toBe(2);
});

test("old keys leave the browser once the Worker has its own", async ({ app }) => {
  const { page, hub } = app;
  hub.env.GH_TOKEN = "gh";
  await page.evaluate(() => { for (const key of ["trove_hf_token", "trove_gh_token", "trove_gemini_api_key"]) localStorage.setItem(key, "old"); });
  await page.reload();
  // The Worker has no Gemini key yet, so that one stays until it does.
  await expect.poll(() => page.evaluate(() => ["trove_hf_token", "trove_gh_token", "trove_gemini_api_key"].filter((key) => localStorage.getItem(key))))
    .toEqual(["trove_gemini_api_key"]);
});

test("a wrong API key is explained", async ({ app }) => {
  const { page } = app;
  await page.locator("#menu-btn").click();
  await page.locator('[data-open="settings"]').click();
  await page.locator("#set-key").fill("wrong");
  await page.locator("#account-save").click();
  await expect(page.locator("#account-status")).toContainText("did not accept your API key");
});
