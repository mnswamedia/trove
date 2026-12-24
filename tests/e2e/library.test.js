import { readFile } from "node:fs/promises";
import { expect, test } from "./app.js";

const tab = (page, name) => page.locator(`#nav-tabs [data-tab="${name}"]`).click();
const listen = (hub, path, plays, daysAgo) => hub.env.DB.prepare(`INSERT INTO track_metrics
  (path, title, artist, play_count, first_played_at, last_played_at) VALUES (?1, ?1, '', ?2, 1, ?3)`).bind(path, plays, Date.now() - daysAgo * 86400000).run();

test("Home shows what was played, and starts it", async ({ app }) => {
  const { page, hub } = app;
  await listen(hub, "Time.m4a", 9, 1);
  await listen(hub, "Perfect.m4a", 4, 60);
  await page.evaluate(() => localStorage.setItem("trove_start_tab", "home"));
  await page.reload();
  const shelf = (name) => page.getByRole("region", { name });
  await expect(shelf("Continue listening").locator(".home-card").first()).toContainText("Time");
  await expect(shelf("Most played").locator(".home-card")).toHaveCount(2);
  await expect(shelf("Not played in a while").locator(".home-card")).toContainText(["Perfect"]);
  await expect(shelf("Recently added").locator(".home-card").first()).toContainText("Blinding Lights");
  await shelf("Not played in a while").locator(".home-card").first().click();
  await app.playing("Perfect");
  await page.locator("#search").fill("time");
  await expect(app.row("Time").first()).toBeVisible();
  await page.locator("#search-clear").click();
  await expect(shelf("Most played")).toBeVisible();
});

test("artists have their own page, also from the player", async ({ app }) => {
  const { page } = app;
  await tab(page, "artists");
  await app.row("Artist 3").locator("button").first().click();
  await expect(page.locator("#group-name")).toHaveText("Artist 3");
  await expect(page.locator(".row:visible")).toHaveCount(1);
  await page.locator("#group-play").click();
  await app.playing("Levitating");
  await page.goBack();
  await expect(app.row("Artist 5")).toBeVisible();
  await tab(page, "songs");
  await page.locator("#bar-open").click();
  await page.locator("#player-artist").click();
  await expect(page.locator("#player")).toBeHidden();
  await expect(page.locator("#group-name")).toHaveText("Artist 3");
  await page.locator("#group-back").click();
  await expect(page.locator("#group-bar")).toBeHidden();
  await tab(page, "albums");
  await expect(page.locator("#library-empty")).toContainText("No albums yet");
});

test("a song that is missing can be found on YouTube", async ({ app }) => {
  const { page, hub } = app;
  hub.env.YOUTUBE_API_KEY = "yt";
  const videos = [["video000003", "Levitating again"], ["aaaaaaaaaaa", "Brand new"]];
  hub.internet = (url) => Response.json({ items: videos.map(([id, title]) => (url.includes("/v3/search")
    ? { id: { videoId: id } } : { id, snippet: { title, channelTitle: "Channel" }, contentDetails: { duration: "PT3M20S" } })) });
  await page.locator("#search").fill("brand");
  await page.getByRole("button", { name: "Search YouTube" }).click();
  await expect(page.locator("#related-subtitle")).toHaveText('Results for "brand"');
  await expect(page.locator("#related-body")).toContainText("Brand new");
  await expect(page.locator("#related-body")).toContainText("In your library");
  await page.goBack();
  await expect(page.locator("#related-sheet")).toBeHidden();
  await page.locator("#search").fill("levi");
  await app.row("Search YouTube for").locator("button").first().click();
  await expect(page.locator("#related-body")).toContainText("Levitating again");
});

test.describe("short songs", () => {
  test.use({ seconds: 6 });
  test("goes on with songs from the library when the list ends", async ({ app }) => {
    const { page } = app;
    await page.locator("#search").fill("hello");
    await expect(page.locator(".row:visible")).toHaveCount(2); // the song and the YouTube search
    await app.play("Hello");
    await app.playing("Hello");
    await expect(page.locator("#bar-title")).not.toHaveText("Hello", { timeout: 12000 });
    await expect.poll(app.progress).toBeGreaterThan(0.2);
  });
});

test("details and cover can be corrected and put back", async ({ app }) => {
  const { page } = app;
  const edit = async (name) => {
    await app.row(name).getByTitle("More").click();
    await page.getByRole("menuitem", { name: "Edit details" }).click();
  };
  await edit("Hello");
  await page.locator("#edit-title").fill("Hello again");
  await page.locator("#edit-album").fill("25");
  await page.locator("#edit-file").setInputFiles({ name: "x.png", mimeType: "image/png", buffer: await readFile("public/icons/icon-192x192.png") });
  await expect(page.locator("#edit-cover")).toBeVisible();
  await page.locator("#edit-save").click();
  await expect(app.row("Hello again")).toContainText("Artist 2");
  await expect(app.row("Hello again").locator("img")).toBeVisible();
  await page.reload();
  await expect(app.row("Hello again").locator("img")).toBeVisible();
  await tab(page, "albums");
  await expect(app.row("25")).toBeVisible();
  await tab(page, "songs");
  await edit("Hello again");
  await page.locator("#edit-reset").click();
  await page.locator("#edit-cover-original").click();
  await page.locator("#edit-save").click();
  await expect(app.row("Hello again")).toHaveCount(0);
  await expect(app.row("Hello").locator("img")).toBeHidden();
});

test("songs go to the trash first, and only from there away for good", async ({ app }) => {
  const { page, hub } = app;
  const trash = async (name) => {
    await app.row(name).getByTitle("More").click();
    await page.getByRole("menuitem", { name: "Move to trash" }).click();
    await expect(app.row(name)).toHaveCount(0);
  };
  await trash("Hello");
  await page.locator("#toast").getByRole("button", { name: "Undo" }).click();
  await expect(app.row("Hello")).toBeVisible();
  await trash("Hello");
  await trash("Time");
  expect(hub.deleted).toEqual([]);
  await page.locator("#menu-btn").click();
  await page.locator("#trash-btn").click();
  await page.locator("#trash-body").getByRole("button", { name: "Restore" }).first().click();
  await expect(page.locator("#trash-subtitle")).toContainText("1 song");
  await page.getByRole("button", { name: "Delete Hello for good" }).click();
  await page.locator("#confirm-ok").click();
  await expect(page.locator("#trash-subtitle")).toHaveText("Empty");
  expect(hub.deleted).toEqual(["Hello.m4a", "metadata/Hello.json"]);
  await page.goBack();
  await page.locator("#menu-btn").click();
  await page.locator("#refresh-btn").click();
  await expect(app.row("Time")).toBeVisible();
  await expect(app.row("Hello")).toHaveCount(0);
});

test("a smart playlist fills itself", async ({ app }) => {
  const { page, hub } = app;
  await page.locator("#playlists-btn").click();
  await page.locator('#playlists-sheet [data-tab="playlists"]').click();
  await page.getByRole("button", { name: "New", exact: true }).click();
  await page.getByRole("button", { name: "Never played" }).click();
  await page.locator("#smart-artist").fill("artist 4");
  await expect(page.locator("#smart-count")).toContainText("1 song right now");
  await page.locator("#smart-form").getByRole("button", { name: "Save" }).click();
  await expect(page.locator("#playlists-body .row:visible")).toHaveCount(1);
  await expect(page.locator("#playlists-body .row:visible")).toContainText("Perfect");
  await expect.poll(async () => (await hub.env.DB.prepare("SELECT rules_json FROM playlists WHERE rules_json IS NOT NULL").all()).results.length).toBe(1);
  await page.getByRole("button", { name: "Edit rules" }).click();
  await page.locator("#smart-artist").fill("");
  await page.locator("#smart-form").getByRole("button", { name: "Save" }).click();
  await expect(page.locator("#playlists-body .row:visible")).not.toHaveCount(1);
});

test("a kept playlist downloads songs that are added later", async ({ app }) => {
  const { page } = app;
  const save = async (name, list) => {
    await app.row(name).getByTitle("More").click();
    await page.getByRole("menuitem", { name: "Save to playlist" }).click();
    if (list) await page.locator("#picker-body").getByText(list).click();
    else {
      await page.locator("#picker-name").fill("Trip");
      await page.getByRole("button", { name: "Create" }).click();
    }
    await expect(page.locator("#toast")).toContainText("Saved to");
  };
  const here = (name) => expect(page.locator("#library-list").locator(app.row(name)).locator(".text-good")).toBeVisible();
  const notHere = (name) => expect(page.locator("#library-list").locator(app.row(name)).locator(".text-good")).toBeHidden();
  await save("Hello");
  await page.locator("#playlists-btn").click();
  await page.locator('#playlists-sheet [data-tab="playlists"]').click();
  await page.locator("#playlists-body").getByText("Trip").click();
  const keep = page.getByRole("button", { name: "Keep this playlist on this device" });
  await keep.click();
  await expect(keep).toHaveAttribute("aria-pressed", "true");
  await page.goBack(); // to all playlists
  await expect(keep).toBeHidden();
  await page.goBack();
  await here("Hello");
  await notHere("Time");
  await save("Time", "Trip");
  await here("Time");
  await page.reload();
  await here("Time");
  await page.locator("#playlists-btn").click();
  await page.locator('#playlists-sheet [data-tab="playlists"]').click();
  await page.locator("#playlists-body").getByText("Trip").click();
  await keep.click();
  await page.goBack(); // to all playlists
  await expect(keep).toBeHidden();
  await page.goBack();
  await notHere("Time");
});

test("another device can go on where this one stopped", async ({ app }) => {
  const { page, hub } = app;
  await app.play("Levitating");
  await expect.poll(app.progress).toBeGreaterThan(0.2);
  await page.locator("#bar-seek").fill("30");
  await expect.poll(app.progress).toBeGreaterThan(30.1);
  await page.locator("#bar-play").click();
  const rows = async () => (await hub.env.DB.prepare("SELECT path, position, list_json FROM playback").all()).results;
  await expect.poll(async () => (await rows())[0]?.position).toBeGreaterThanOrEqual(30);
  expect(JSON.parse((await rows())[0].list_json)[0]).toBe("Perfect.m4a");
  await page.evaluate(() => {
    localStorage.removeItem("trove_device_id"); // now this is a different device
    localStorage.removeItem("trove_playback_state");
    localStorage.setItem("trove_start_tab", "home");
  });
  await page.reload();
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await app.playing("Levitating");
  await expect.poll(app.progress).toBeGreaterThan(30.1);
  await page.locator("#bar-next").click();
  await app.playing("Perfect");
});

test.describe("the same song twice", () => {
  test.use({ songs: ["Hello", "Time", "Artist 0 - Hello (Official Video)", "Hello (Live)"] });
  const other = "Artist 0 - Hello (Official Video)";
  const items = async (hub) => (await hub.env.DB.prepare("SELECT path FROM playlist_items WHERE playlist_id = '_favorites' ORDER BY position").all()).results.map((row) => row.path);

  test("the kept copy takes the place of the other one", async ({ app }) => {
    const { page, hub } = app;
    for (const [i, title] of [other, "Time"].entries()) {
      await app.row(title).getByTitle("More").click();
      await page.getByRole("menuitem", { name: /like|favou?rite/i }).click();
      await expect.poll(async () => (await items(hub)).length).toBe(i + 1);
    }
    const before = await items(hub);
    await page.locator("#menu-btn").click();
    await page.locator("#duplicates-btn").click();
    const sheet = page.locator("#duplicates-sheet");
    await expect(sheet.locator("#duplicates-subtitle")).toContainText("1 song");
    await expect(sheet.getByRole("radio")).toHaveCount(2);
    await expect(sheet.getByRole("radio", { name: other })).toBeChecked(); // it is liked
    await sheet.locator("label").filter({ hasNotText: "Official" }).click();
    await sheet.getByRole("button", { name: "Keep this" }).click();
    await expect(sheet.locator("#duplicates-subtitle")).toHaveText("Nothing found");
    await expect.poll(() => items(hub)).toEqual(before.map((path) => (path.includes("Official") ? "Hello.m4a" : path)));
    expect(hub.deleted).toEqual([]);

    await page.locator("#toast").getByRole("button", { name: "Undo" }).click();
    await expect(sheet.getByRole("radio")).toHaveCount(2);
    await expect.poll(() => items(hub)).toEqual(before);

    await sheet.getByRole("button", { name: "Not duplicates" }).click();
    await expect(sheet.locator("#duplicates-subtitle")).toHaveText("Nothing found");
    await page.reload();
    await page.locator("#menu-btn").click();
    await page.locator("#duplicates-btn").click();
    await expect(sheet.locator("#duplicates-subtitle")).toHaveText("Nothing found");
  });
});

test("the player bar stays at the bottom of the window", async ({ app }) => {
  const { page } = app;
  await app.play("Hello");
  await expect(page.locator("#bar")).toBeVisible();
  const gap = () => page.evaluate(() => Math.round(innerHeight - document.querySelector("#bar").getBoundingClientRect().bottom));
  await page.locator("#bar").evaluate((bar) => Promise.all(bar.getAnimations().map((animation) => animation.finished)));
  const before = await gap();
  expect(before).toBeGreaterThanOrEqual(0);
  await page.evaluate(() => { document.body.style.height = "200vh"; document.body.scrollTop = 80; document.documentElement.scrollTop = 80; });
  expect(await gap()).toBe(before);
});

test("several songs can be changed at once", async ({ app }) => {
  const { page } = app;
  const row = (name) => app.row(name).locator("button").first();
  const count = page.locator("#select-count");
  const select = async (...names) => {
    await app.row(names[0]).getByTitle("More").click();
    await page.getByRole("menuitem", { name: "Select songs" }).click();
    for (const name of names.slice(1)) await row(name).click();
    await expect(count).toHaveText(`${names.length} selected`);
  };
  await select("Hello", "Time");
  await expect(page.locator("#bar")).toBeHidden(); // a tap selects and does not play
  await page.locator("#search").fill("perf");
  await expect(app.row("Hello")).toHaveCount(0);
  await row("Perfect").click();
  await expect(count).toHaveText("3 selected");
  await page.locator("#search-clear").click();
  await expect(row("Hello")).toHaveAttribute("aria-pressed", "true");

  await page.locator("#select-edit").click();
  await expect(page.locator("#group-edit-artist")).toHaveValue("");
  await page.locator("#group-edit-album").fill("Best of");
  await page.locator("#group-edit-save").click();
  await expect(page.locator("#select-bar")).toBeHidden();
  await tab(page, "albums");
  await expect(app.row("Best of")).toContainText("3 songs");
  await page.locator("#toast").getByRole("button", { name: "Undo" }).click();
  await expect(app.row("Best of")).toHaveCount(0);
  await tab(page, "songs");
  await expect(app.row("Hello")).toContainText("Artist 2"); // other details stay

  await select("Hello", "Time");
  await page.locator("#select-playlist").click();
  await page.locator("#picker-name").fill("Both");
  await page.locator("#picker-form").getByRole("button").click();
  await expect(page.locator("#toast")).toContainText('Saved to "Both"');
  await expect(page.locator("#select-bar")).toBeHidden();

  await select("Hello", "Time");
  await page.locator("#select-keep").click();
  await expect(page.locator("#toast")).toContainText("2 songs ready offline");

  await select("Hello", "Time");
  await expect(page.locator("#select-keep")).toContainText("Remove");
  await page.locator("#select-trash").click();
  await expect(app.row("Hello")).toHaveCount(0);
  await expect(page.locator("#select-bar")).toBeHidden();
  await page.locator("#toast").getByRole("button", { name: "Undo" }).click();
  await expect(app.row("Time")).toBeVisible();

  await select("Hello");
  await page.locator("#select-all").click();
  await expect(count).toHaveText("8 selected");
  await page.locator("#select-all").click();
  await expect(page.locator("#select-bar")).toBeHidden();
});

test("a mouse selects with Ctrl and Shift, and scrolls Home with arrows", async ({ app }, info) => {
  test.skip(info.project.name !== "desktop", "mouse only");
  const { page, hub } = app;
  const rows = page.locator("#library-list .row:visible");
  const click = (index, ...modifiers) => rows.nth(index).locator("button").first().click({ modifiers });
  const titles = await rows.locator(".text-heading").allTextContents();
  await app.row(titles[1]).locator("button").first().click({ modifiers: ["Control"] });
  await app.row(titles[4]).locator("button").first().click({ modifiers: ["Shift"] });
  await expect(page.locator("#select-count")).toHaveText("4 selected");
  await page.keyboard.press("Escape");
  await expect(page.locator("#select-bar")).toBeHidden();
  await click(0);
  await expect(page.locator("#bar")).toBeVisible();

  for (const [i, title] of ["Hello", "Time", "Perfect"].entries()) await listen(hub, `${title}.m4a`, 5 - i, i);
  await page.setViewportSize({ width: 700, height: 800 });
  await tab(page, "home");
  const shelf = page.getByRole("region", { name: "Recently added" });
  const [back, on] = [shelf.getByTitle("Scroll back"), shelf.getByTitle("Scroll on")];
  await expect(back).toBeHidden();
  await on.click();
  await expect.poll(() => shelf.locator(".shelf").evaluate((node) => node.scrollLeft)).toBeGreaterThan(100);
  await expect(back).toBeVisible();
});

/** Stands in for Gemini: every third song is a party song, and the last one of the trial is unknown. */
function gemini(hub) {
  const calls = [];
  hub.env.GEMINI_API_KEY = "g";
  hub.internet = (url, init) => {
    if (!url.includes("generativelanguage")) return new Response("{}", { status: 404 });
    const songs = JSON.parse(init.body).contents[0].parts[0].text.split("\n").slice(1).map((line) => JSON.parse(line));
    calls.push(songs.map((item) => item.title));
    const party = { mood: ["energetic"], energy: 5, good_for: ["party", "dance"], language: "Punjabi", decade: "2010s", style: ["bhangra"], vocals: "male", version: "original", confidence: "high" };
    const calm = { ...party, mood: ["calm", "romantic"], energy: 2, good_for: ["rain"], language: "Hindi", style: ["film"] };
    const answer = songs.map(({ id, title }) => ({ id, ...(Number(title.slice(5)) % 3 ? calm : party), ...(title === "Song 13" && { confidence: "low" }) }));
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] });
  };
  return calls;
}
const names = (from, to) => Array.from({ length: to - from }, (_, i) => `Song ${from + i}`);

test.describe("song tags", () => {
  test.use({ songs: names(10, 60) });
  const openSettings = async (page) => {
    await page.locator("#menu-btn").click();
    await page.locator('[data-open="settings"]').click();
  };

  test("a trial first, then the rest, then new songs by themselves", async ({ app }) => {
    const { page, hub } = app;
    const calls = gemini(hub);
    await openSettings(page);
    const button = page.locator("#tag-btn");
    await expect(button).toHaveText("Tag untagged songs (50)");
    await expect(page.locator("#tag-auto-box")).toBeHidden();
    await button.click();
    await expect(page.locator("#tag-review-title")).toHaveText("Check the first tags");
    await expect(page.locator("#tag-review-body button")).toHaveCount(40);
    expect(calls.map((list) => list.length)).toEqual([40]);

    await page.locator("#tag-review-body button").filter({ hasText: "Song 11" }).click();
    const mood = page.locator("#tags-body").getByRole("group", { name: "Mood" });
    await expect(mood.getByRole("button", { name: "Calm" })).toHaveAttribute("aria-pressed", "true");
    await mood.getByRole("button", { name: "Calm" }).click();
    await mood.getByRole("button", { name: "Nostalgic" }).click();
    await page.locator("#tags-save").click();
    await expect(page.locator("#tag-review-body button").filter({ hasText: "Song 11" })).toContainText("Romantic · nostalgic");

    await page.locator("#tag-review-go").click();
    await expect(page.locator("#tag-status")).toHaveText("50 songs tagged.");
    expect(calls.map((list) => list.length)).toEqual([40, 10]);
    await expect(page.locator("#tag-looks")).toHaveText("1 needs a look");
    await expect(page.locator("#set-tags")).toBeChecked();
    await page.goBack();

    await tab(page, "home");
    await page.locator(".home-card").filter({ hasText: "Party" }).click();
    await expect(page.locator("#group-name")).toHaveText("Party");
    await expect(page.locator("#group-count")).toHaveText("16 songs");
    await page.goBack();
    await expect(page.locator("#home")).toBeVisible();

    await page.locator("#playlists-btn").click();
    await page.locator('#playlists-sheet [data-tab="playlists"]').click();
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.locator("#smart-name").fill("Bhangra");
    await page.locator("#smart-tags summary").click();
    await page.locator("#smart-language").selectOption("Punjabi");
    await expect(page.locator("#smart-count")).toContainText("16 songs right now");
    await page.locator("#smart-form").getByRole("button", { name: "Save" }).click();
    await expect(page.locator("#playlists-body .row:visible").first()).toBeVisible();

    const more = names(60, 63);
    hub.files.push(...more.map((name) => `${name}.m4a`));
    hub.titles = [...hub.titles, ...more];
    await page.reload();
    await expect(app.row("Song 10")).toBeVisible();
    await page.waitForTimeout(4000); // three are not enough
    expect(calls.length).toBe(2);
    hub.files.push("Song 63.m4a");
    hub.titles.push("Song 63");
    await page.locator("#menu-btn").click();
    await page.locator("#refresh-btn").click();
    await expect.poll(() => calls.length, { timeout: 10000 }).toBe(3);
    expect(calls[2].sort()).toEqual(names(60, 64));
  });

  test("the trial can be thrown away, and several songs get the same tag", async ({ app }) => {
    const { page, hub } = app;
    gemini(hub);
    await openSettings(page);
    await page.locator("#tag-btn").click();
    await page.locator("#tag-review-drop").click();
    await expect(page.locator("#tag-btn")).toHaveText("Tag untagged songs (50)");
    await page.goBack();
    await app.row("Song 10").getByTitle("More").click();
    await page.getByRole("menuitem", { name: "Select songs" }).click();
    await app.row("Song 11").locator("button").first().click();
    await page.locator("#select-tags").click();
    await page.locator("#tags-body").getByRole("group", { name: "Language" }).getByRole("button", { name: "Tamil" }).click();
    await page.locator("#tags-save").click();
    await expect(page.locator("#select-bar")).toBeHidden();
    const rows = (await hub.env.DB.prepare("SELECT path, tags_json, edited FROM track_tags").all()).results;
    expect(rows.map((row) => [row.path, JSON.parse(row.tags_json).language, row.edited])).toEqual([["Song 10.m4a", "Tamil", 1], ["Song 11.m4a", "Tamil", 1]]);
  });
});

test("a playlist from YouTube is saved with the songs that are here, and the others are downloaded", async ({ app }) => {
  const { page, hub } = app;
  hub.env.YOUTUBE_API_KEY = "yt";
  hub.env.GH_TOKEN = "gh";
  let searched = "";
  let inputs = null;
  let busy = true;
  const ids = ["video000002", ...Array.from({ length: 39 }, (_, i) => `fresh${String(i).padStart(6, "0")}`)];
  hub.internet = (url, init) => {
    if (url.includes("api.github.com")) {
      if (!url.endsWith("/dispatches")) return Response.json({ workflow_runs: [] });
      if (busy) return new Response("{}", { status: 422 });
      inputs = JSON.parse(init.body).inputs;
      return new Response(null, { status: 204 });
    }
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/search")) {
      searched = searchParams.get("q");
      return Response.json({ items: [{ id: { playlistId: "PL1" } }] });
    }
    if (pathname.endsWith("/playlists")) return Response.json({ items: [{ id: "PL1", snippet: { title: "Punjabi Party", channelTitle: "DJ", publishedAt: "2025-01-01T00:00:00Z" }, contentDetails: { itemCount: 40 } }] });
    if (pathname.endsWith("/playlistItems")) return Response.json({ items: ids.map((videoId) => ({ snippet: { publishedAt: new Date().toISOString(), resourceId: { videoId } } })) });
    return Response.json({ items: searchParams.get("id").split(",").map((id) => ({ id, snippet: { title: `Title ${id}`, channelTitle: "Label" }, contentDetails: { duration: "PT3M" } })) });
  };
  await tab(page, "home");
  await page.getByRole("button", { name: "Find a playlist" }).click();
  await page.locator('#finder-form [name="language"]').selectOption("Punjabi");
  await page.locator('#finder-form [name="good_for"]').selectOption("party");
  await page.locator("#finder-form").getByRole("button", { name: "Find" }).click();
  const result = page.locator("#finder-list button").filter({ hasText: "Punjabi Party" });
  await expect(result).toContainText("you have 1");
  expect(searched).toBe(`latest Punjabi party songs ${new Date().getFullYear()} playlist`);
  await result.click();
  await expect(page.locator("#finder-count")).toHaveText("1 you have, 30 to download");
  await page.getByRole("checkbox", { name: "Select Title fresh000000" }).uncheck();
  await expect(page.locator("#finder-count")).toHaveText("1 you have, 29 to download");
  await page.locator("#finder-name").fill("Party time");
  await page.locator("#finder-save").click();
  await expect(page.locator("#toast")).toContainText("the download did not start");
  busy = false;
  await page.locator("#finder-save").click();
  await expect(page.locator("#toast")).toContainText('Saved "Party time". 29 songs will follow');
  await expect(page.locator("#finder-sheet")).toBeHidden();
  expect(JSON.stringify(inputs)).toContain("fresh000001");
  expect(JSON.stringify(inputs)).not.toContain("fresh000000");
  const saved = (await hub.env.DB.prepare("SELECT p.id, p.name, i.path FROM playlists p JOIN playlist_items i ON i.playlist_id = p.id WHERE p.name = 'Party time'").all()).results;
  expect(saved.map((row) => row.path)).toEqual(["Hello.m4a"]);
  const run = await hub.env.DB.prepare("SELECT meta_json FROM ingest_runs ORDER BY created_at DESC LIMIT 1").first();
  expect(JSON.parse(run.meta_json)).toMatchObject({ target_playlist_id: saved[0].id, target_playlist_name: "Party time" });
  // Songs that are here already and fit the words can be kept without a download.
  await page.getByRole("button", { name: "Find a playlist" }).click();
  await page.locator('#finder-form [name="language"]').selectOption("");
  await page.locator('#finder-form [name="good_for"]').selectOption("");
  await page.locator('#finder-form [name="text"]').fill("Hello");
  await page.locator("#finder-form").getByRole("button", { name: "Find" }).click();
  await expect(page.locator("#finder-list .card")).toContainText("1 song you already have");
  await page.locator("#finder-list .card").getByRole("button", { name: "Save" }).click();
  await expect(page.locator("#toast")).toContainText('Saved as "Hello"');
});
