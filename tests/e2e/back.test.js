import { expect, test } from "./app.js";

const depth = (page) => page.evaluate(() => history.state?.depth || 0);
const tab = (page, name) => page.locator(`#nav-tabs [data-tab="${name}"]`).click();
/** The entries follow a moment after a tap. */
const settled = async (page) => {
  await page.waitForTimeout(150);
  return depth(page);
};
const back = async (page) => {
  await settled(page);
  await page.goBack();
};

test("the last Back warns before the app closes", async ({ app }, info) => {
  test.skip(info.project.name !== "phone", "there is no Back button that closes the app on computers");
  const { page } = app;
  const warning = page.locator("#toast").filter({ hasText: "Press Back again to close Trove." });
  await app.play("Hello");
  await app.playing("Hello");
  await back(page);
  await expect(warning).toBeVisible();
  await expect(page.locator("#bar")).toBeVisible();
  // Going on using the app turns the warning on again, also after a panel was opened and closed.
  await page.locator("#playlists-btn").tap();
  await expect(page.locator("#playlists-sheet")).toBeVisible();
  await back(page);
  await expect(page.locator("#playlists-sheet")).toBeHidden();
  await expect(warning).toBeHidden({ timeout: 6000 });
  await back(page);
  await expect(warning).toBeVisible();
  // It also works after a reload, and without a tap in between the next Back closes the app.
  await app.row("Time").getByTitle("Like").tap();
  await settled(page);
  await page.reload();
  await page.getByRole("listitem").first().waitFor();
  await back(page);
  await expect(warning).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL("about:blank");
});

test("Back clears the search, leaves the artist, goes up the folders and then to the first tab", async ({ app }) => {
  const { page, hub } = app;
  hub.files.push("Rock/Live/Deep Song.m4a", "Rock/Loud Song.m4a");
  hub.titles = [...hub.titles, "Deep Song", "Loud Song"];
  await page.locator("#menu-btn").click();
  await page.locator("#refresh-btn").click();
  await app.row("Rock").locator("button").first().click();
  await app.row("Live").locator("button").first().click();
  await expect(app.row("Deep Song")).toBeVisible();
  await page.locator("#search").click();
  await page.keyboard.type("loud");
  await expect(app.row("Loud Song")).toBeVisible();
  await app.row("Loud Song").getByTitle("More").click();
  await page.getByRole("menuitem", { name: /artist/i }).click();
  await expect(page.locator("#group-name")).toHaveText("Artist 9");
  await expect(page.locator("#search")).toHaveValue("");

  await back(page);
  await expect(page.locator("#group-bar")).toBeHidden();
  await expect(page.locator("#search")).toHaveValue("loud");
  await back(page);
  await expect(page.locator("#search")).toHaveValue("");
  await expect(app.row("Deep Song")).toBeVisible();
  await back(page);
  await expect(app.row("Loud Song")).toBeVisible();
  await back(page);
  await expect(app.row("Hello")).toBeVisible();

  await tab(page, "albums");
  await tab(page, "artists"); // one step back from any tab, however many were visited
  await back(page);
  await expect(page.locator('#nav-tabs [data-tab="songs"]')).toHaveAttribute("aria-selected", "true");
  expect(await settled(page)).toBeLessThanOrEqual(1);
});

test("an artist opened from the player leads back to where the player was, in one step", async ({ app }) => {
  const { page } = app;
  await tab(page, "albums");
  await tab(page, "songs");
  await app.play("Levitating");
  await app.playing("Levitating");
  await page.locator("#bar-open").click();
  const open = await settled(page);
  await page.locator("#player-artist").click();
  await expect(page.locator("#group-name")).toHaveText("Artist 3");
  expect(await settled(page)).toBe(open); // the entry of the player now belongs to the artist
  await back(page);
  await expect(page.locator("#group-bar")).toBeHidden();
  await expect(app.row("Hello")).toBeVisible();
});

test("Back and Escape leave an opened playlist before the panel, and the lyrics before the player", async ({ app }) => {
  const { page } = app;
  const panel = page.locator("#playlists-sheet");
  const all = page.getByRole("button", { name: "Create" });
  for (const leave of [() => back(page), () => page.keyboard.press("Escape")]) {
    await page.locator("#playlists-btn").click();
    await panel.locator('[data-tab="playlists"]').click();
    await panel.getByText("Liked Songs", { exact: true }).click();
    await expect(page.getByRole("button", { name: "All playlists" })).toBeVisible();
    await leave();
    await expect(all).toBeVisible();
    await leave();
    await expect(panel).toBeHidden();
  }
  await app.play("Hello");
  await app.playing("Hello");
  await page.locator("#bar-open").click();
  await page.locator("#lyrics-btn").click();
  await expect(page.locator("#lyrics-stage")).toBeVisible();
  await back(page);
  await expect(page.locator("#cover-stage")).toBeVisible();
  await page.locator("#lyrics-btn").click();
  await page.locator("#player-close").click();
  await expect(page.locator("#player")).toBeHidden();
  await page.locator("#bar-open").click();
  await expect(page.locator("#lyrics-stage")).toBeVisible(); // kept, and not a step of its own now
  await back(page);
  await expect(page.locator("#player")).toBeHidden();
});

test("a selection survives clearing the search, and closing everything leaves no steps behind", async ({ app }) => {
  const { page } = app;
  const start = await page.evaluate(() => matchMedia("(pointer: coarse)").matches ? 1 : 0);
  await page.locator("#search").click();
  await page.keyboard.type("hello");
  await expect(app.row("Time")).toBeHidden();
  await app.row("Artist 2").getByTitle("More").click();
  await page.getByRole("menuitem", { name: "Select songs" }).click();
  await page.locator("#search-clear").click();
  await expect(page.locator("#select-count")).toHaveText("1 selected");
  await back(page);
  await expect(page.locator("#select-bar")).toBeHidden();
  expect(await settled(page)).toBe(start);
});
