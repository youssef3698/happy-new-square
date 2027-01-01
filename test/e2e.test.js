// Plays in a real browser. Needs Chromium: CHROMIUM=/path/to/chromium npm test
// SHOTS=folder saves screenshots. SITE=https://... plays on a deployed site and leaves test players there.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { chromium } from "playwright-core";

const PORT = 3123;
const SITE = process.env.SITE ?? `http://localhost:${PORT}`;
const YEAR = Math.max(2027, new Date().getFullYear());
const shots = process.env.SHOTS;
const PHONE = { width: 375, height: 760 };
const DESKTOP = { width: 1280, height: 900 };
let server, browser, dir;
const pages = [];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "bingo-"));
  if (!process.env.SITE) server = spawn(process.execPath, ["scripts/dev.js"], {
    env: { ...process.env, PORT, DATA: dir }, stdio: "ignore",
  });
  while (!(await fetch(SITE).catch(() => null))?.ok) {
    assert.equal(server?.exitCode ?? null, null, "the server stopped, try npm run dev");
    await new Promise((ok) => setTimeout(ok, 200));
  }
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium" });
});
after(async () => {
  await browser?.close();
  server?.kill();
  await rm(dir, { recursive: true, force: true });
});

async function device(viewport) {
  const ctx = await browser.newContext({ viewport, permissions: ["clipboard-read", "clipboard-write"] });
  const page = await ctx.newPage();
  page.errors = [];
  page.calls = [];
  page.on("pageerror", (e) => page.errors.push(e.message));
  page.on("console", (m) => /Content Security/.test(m.text()) && page.errors.push(m.text()));
  page.on("request", (r) => r.url().includes("/api/") && page.calls.push(r.url()));
  page.on("dialog", (d) => d.accept());
  pages.push(page);
  return page;
}
async function shot(page, name) {
  assert.doesNotMatch(await page.locator("body").innerText(), /\bfalse\b|undefined|\bnull\b|NaN/, `stray text in ${name}`);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} scrolls sideways`);
  if (!shots) return;
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${shots}/${name}.png` });
}
const button = (page, name) => page.getByRole("button", { name, exact: true });
const square = (page, pos) => page.locator(`[data-pos="${pos}"]`);
async function crossOff(page, pos) {
  await square(page, pos).click();
  await button(page, "Cross it off").click();
  await page.locator(`[data-pos="${pos}"].done`).waitFor();
}

test("playing alone never talks to the server", async () => {
  const sam = await device(PHONE);
  await sam.goto(SITE);
  await sam.getByRole("heading", { name: `Your ${YEAR} bingo card` }).waitFor();
  await shot(sam, "phone-1-first-visit");

  // Write two, then let ideas fill the rest
  await square(sam, 0).click();
  await sam.locator("textarea").fill("Read 12 books");
  await button(sam, "Use 12").click();
  await shot(sam, "phone-2-write");
  await button(sam, "Save and next").click();
  await sam.locator("textarea:placeholder-shown").waitFor(); // the next square
  await sam.locator("textarea").fill("Swim in the sea");
  await button(sam, "Save and next").click();
  await sam.locator("textarea:placeholder-shown").waitFor(); // the next square
  await button(sam, "Close").click();
  await button(sam, "Fill the rest").click();
  await sam.getByText("Card full.").waitFor();
  assert.equal(await sam.locator(".cell.empty").count(), 0);
  assert.match(await square(sam, 1).innerText(), /Swim in the sea/);
  await button(sam, "Shuffle").click();
  await sam.waitForTimeout(100);
  const texts = await sam.locator(".cell span").allInnerTexts();
  assert.equal(new Set(texts).size, 25);

  // Progress towards a goal
  const book = sam.locator(".cell", { hasText: "Read 12 books" });
  await book.click();
  await sam.getByLabel("Note (optional)").fill("Dune, loved it");
  await button(sam, "Log progress").click();
  await sam.locator(".meter", { hasText: "1 of 12" }).waitFor();
  await sam.getByLabel("Add", { exact: true }).fill("4");
  await button(sam, "Log progress").click();
  await sam.locator(".meter", { hasText: "5 of 12" }).waitFor();
  await shot(sam, "phone-3-progress");
  await button(sam, "Close").click();

  for (const pos of [10, 11, 13, 14]) await crossOff(sam, pos);
  await sam.getByRole("heading", { name: "Bingo!" }).waitFor();
  await shot(sam, "phone-4-bingo");
  await button(sam, "Back to my card").click();

  await sam.reload();
  await sam.locator(".ticket").waitFor();
  assert.equal(await sam.locator("button.cell.done").count(), 4, "the card survives a reload");
  await sam.waitForTimeout(shots ? 4000 : 0);
  await shot(sam, "phone-5-card");
  await sam.locator(".panel").first().scrollIntoViewIfNeeded();
  await sam.evaluate(() => scrollTo(0, document.body.scrollHeight));
  await shot(sam, "phone-6-below-the-card");
  assert.deepEqual(sam.calls, [], "no API calls");

  // Saving moves the card to the server and gives a link that works elsewhere
  await button(sam, "Save my card").click();
  await sam.getByRole("heading", { name: "Your private link" }).waitFor();
  await shot(sam, "phone-7-private-link");
  const link = await sam.locator(".link").inputValue();
  assert.equal(await sam.evaluate(() => localStorage.getItem("cards")), null);
  const laptop = await device(DESKTOP);
  await laptop.goto(link);
  await button(laptop, "Open my card here").click();
  await laptop.getByRole("heading", { name: "Your card", exact: true }).waitFor();
  assert.equal(await laptop.locator("button.cell.done").count(), 4);
  assert.equal(laptop.url(), `${SITE}/`, "the key leaves the address bar");
  await laptop.goto(`${SITE}/#me=wrong`);
  await laptop.getByText("This private link doesn't work").waitFor();

  // Delete everything
  await button(sam, "Close").click();
  await button(sam, "Menu").click();
  await button(sam, "Delete all my data").click();
  await sam.getByText("Deleted.").waitFor();
  assert.equal(await sam.locator(".cell.empty").count(), 24);
  await laptop.goto(SITE);
  await laptop.reload();
  await laptop.getByText("Tap a square to start").waitFor();
  assert.equal(await laptop.locator(".cell.empty").count(), 24);
});

test("a group races for a prize", async () => {
  const maya = await device(DESKTOP);
  await maya.goto(SITE);
  await shot(maya, "desktop-1-first-visit");
  await button(maya, "Fill it with ideas").click();
  await button(maya, "Start a group").click();
  await maya.getByLabel("Group name").fill("The Friday crew");
  await maya.getByLabel("Your nickname").fill("Maya");
  await maya.getByLabel("blue").check({ force: true });
  await shot(maya, "desktop-2-start-a-group");
  await button(maya, "Start").click();
  await maya.getByRole("heading", { name: "Invite people" }).waitFor();
  await shot(maya, "desktop-3-invite");
  await button(maya, "Share the invite link").click();
  const invite = await maya.evaluate(() => navigator.clipboard.readText());
  await button(maya, "Close").click();
  assert.equal(await maya.locator(".cell.empty").count(), 0, "the card came along");
  await button(maya, "Edit prizes").click();
  await maya.getByLabel("First bingo").fill("Picks the restaurant");
  await maya.getByLabel("First full card").fill("Picks the next trip");
  await button(maya, "Save prizes").click();
  await maya.getByText("Picks the next trip").waitFor();

  // Two friends join, one of them with a card made earlier
  const leo = await device(PHONE);
  await leo.goto(SITE);
  await button(leo, "Fill it with ideas").click();
  await leo.getByText("Card full.").waitFor();
  await leo.goto(invite);
  await leo.getByRole("heading", { name: "Join The Friday crew" }).waitFor();
  await leo.getByText("comes with you").waitFor();
  await leo.getByLabel("Your nickname").fill("Leo");
  await shot(leo, "phone-8-join");
  await button(leo, "Join").click();
  await leo.getByRole("heading", { name: "Your card", exact: true }).waitFor();
  assert.equal(await leo.locator(".cell.empty").count(), 0);
  assert.equal(await button(leo, "Edit prizes").count(), 0);
  const ines = await device(DESKTOP);
  await ines.goto(invite);
  await ines.getByLabel("Your nickname").fill("Ines");
  await button(ines, "Join").click();
  await button(ines, "Fill it with ideas").click();

  // Leo looks at Maya's square but can't change it
  await leo.locator(".mini", { hasText: "Maya" }).click();
  await square(leo, 0).click();
  await leo.getByText("Maya’s square").waitFor();
  assert.equal(await leo.locator("dialog form, dialog button.big").count(), 0);
  await button(leo, "Close").click();

  for (const pos of [1, 7, 20]) await crossOff(ines, pos);
  for (const pos of [0, 6, 18, 24]) await crossOff(maya, pos);
  await maya.getByText("You’re the first in the group. You win: Picks the restaurant").waitFor();
  await shot(maya, "desktop-4-bingo");
  await button(maya, "Back to my card").click();
  await maya.waitForTimeout(shots ? 4500 : 0);

  // Everyone hears about it
  await ines.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await ines.getByText("Bingo! Maya got a line.").waitFor();
  await maya.reload();
  await maya.getByText("Won by you").waitFor();
  await shot(maya, "desktop-5-group");
  await leo.reload();
  await leo.locator(".prizes").waitFor();
  await leo.locator(".mini", { hasText: "Maya" }).click();
  await square(leo, 24).click();
  await button(leo, "👏 Cheer").click();
  await leo.getByText("Cheered by you").waitFor();
  await shot(leo, "phone-12-cheer");
  await button(leo, "Close").click();
  assert.match(await square(leo, 24).innerText(), /👏 1/);
  await maya.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await maya.locator('[data-pos="24"]', { hasText: "👏 1" }).waitFor();
  await leo.evaluate(() => document.querySelector(".prizes").scrollIntoView());
  await shot(leo, "phone-9-race");
  await button(leo, "Group").click();
  await shot(leo, "phone-10-menu");
  await button(leo, "Close").click();

  // A second group, and moving between them with the same card
  await button(leo, "Group").click();
  await button(leo, "Start another group").click();
  await leo.getByLabel("Group name").fill("Just us two");
  await button(leo, "Start").click();
  await leo.getByRole("heading", { name: "Invite people" }).waitFor();
  await button(leo, "Close").click();
  assert.equal(await leo.locator(".cell.empty").count(), 0);
  await button(leo, "Group").click();
  await button(leo, "The Friday crew").click();
  await leo.locator(".mini", { hasText: "Maya" }).waitFor();

  // The organizer removes Ines, then the old link is dead
  await button(maya, "Group").click();
  await button(maya, "Remove Ines").click();
  await maya.locator(".people li", { hasText: "Ines" }).waitFor({ state: "detached" });
  await ines.goto(invite);
  await ines.getByText("doesn't work any more").waitFor();

  await maya.goto(`${SITE}/privacy`);
  await shot(maya, "desktop-6-privacy");
  await leo.goto(`${SITE}/privacy`);
  await shot(leo, "phone-11-privacy");
});

test("the same card in two tabs, a removed member, and a double line", async () => {
  const one = await device(PHONE);
  await one.goto(SITE);
  await button(one, "Fill it with ideas").click();
  await one.getByText("Card full.").waitFor();
  const two = await one.context().newPage();
  await two.goto(SITE);
  await two.locator(".ticket").waitFor();
  await square(two, 0).click(); // busy in a sheet while the other tab saves
  await button(one, "Save my card").click();
  await one.getByRole("heading", { name: "Your private link" }).waitFor();
  await button(one, "Close").click();
  await button(two, "Cross it off").click();
  await two.getByText("saved in another tab").waitFor();
  assert.equal(await two.locator(".cell.empty").count(), 0);
  assert.equal(await two.locator("dialog[open]").count(), 0, "the sheet was about the unsaved card");
  await crossOff(two, 0);

  // An edit made while another tab is saving waits for its turn instead of vanishing
  const slow = await device(PHONE);
  await slow.goto(SITE);
  await button(slow, "Fill it with ideas").click();
  await slow.getByText("Card full.").waitFor();
  const edit = await slow.context().newPage();
  await edit.goto(SITE);
  await square(edit, 3).click();
  await button(edit, "Edit or set a goal").click();
  await edit.locator("textarea").fill("Typed meanwhile");
  await slow.route("**/api/play", async (route) => { await new Promise((ok) => setTimeout(ok, 1500)); await route.continue(); });
  await button(slow, "Save my card").click();
  await slow.waitForTimeout(300);
  await button(edit, "Save").click();
  await edit.getByText("saved in another tab").waitFor();

  // No connection while switching over: what was typed stays open to try again
  const first = await device(PHONE);
  await first.goto(SITE);
  await button(first, "Fill it with ideas").click();
  await first.getByText("Card full.").waitFor();
  const offline = await first.context().newPage();
  await offline.goto(SITE);
  await square(offline, 3).click();
  await button(offline, "Edit or set a goal").click();
  await offline.locator("textarea").fill("Still here");
  await offline.route("**/api/me", (route) => route.abort());
  await button(first, "Save my card").click();
  await first.getByRole("heading", { name: "Your private link" }).waitFor();
  await button(offline, "Save").click();
  await offline.getByText("No connection.").waitFor();
  assert.equal(await offline.locator("textarea").inputValue(), "Still here");
  assert.equal(await offline.evaluate(() => localStorage.getItem("cards")), null);
  await offline.unroute("**/api/me");
  await offline.route("**/api/board/**", (route) => route.abort());
  await button(offline, "Save").click();
  await offline.waitForTimeout(500);
  assert.equal(await offline.locator("textarea").inputValue(), "Still here", "also when only the second call fails");
  await offline.unroute("**/api/board/**");
  await button(offline, "Save").click();
  await offline.getByText("saved in another tab").waitFor();

  // The page is about to switch by itself when an editor is opened
  const saver = await device(PHONE);
  await saver.goto(SITE);
  await button(saver, "Fill it with ideas").click();
  await saver.getByText("Card full.").waitFor();
  const typer = await saver.context().newPage();
  await typer.goto(SITE);
  await typer.locator(".ticket").waitFor();
  await typer.route("**/api/me", async (route) => { await new Promise((ok) => setTimeout(ok, 1500)); await route.continue(); });
  const asked = typer.waitForRequest("**/api/me");
  await button(saver, "Save my card").click();
  await asked;
  await square(typer, 3).click();
  await button(typer, "Edit or set a goal").click();
  await typer.locator("textarea").fill("Mid-sentence");
  await typer.waitForTimeout(2500);
  assert.equal(await typer.locator("dialog[open] textarea").inputValue({ timeout: 2000 }), "Mid-sentence");
  await button(typer, "Close").click();

  // Groups changing in one tab while another is switching to the saved card
  const hold = async (page, path) => { // requests wait until the returned function is called
    let release;
    const gate = new Promise((ok) => { release = ok; });
    await page.route(path, async (route) => { await gate; await route.continue(); });
    return release;
  };
  const startGroup = async (page, name) => {
    await page.getByLabel("Group name").fill(name);
    await button(page, "Start").click();
    await page.getByRole("heading", { name: "Invite people" }).waitFor();
    await button(page, "Close").click();
  };
  const pair = async () => {
    const main = await device(PHONE);
    await main.goto(SITE);
    await button(main, "Fill it with ideas").click();
    await main.getByText("Card full.").waitFor();
    const other = await main.context().newPage();
    await other.goto(SITE);
    await other.locator(".ticket").waitFor();
    await button(main, "Start a group").click();
    await main.getByLabel("Your nickname").fill("Gus");
    return [main, other];
  };
  const [mover, follower] = await pair();
  const releaseMe = await hold(follower, "**/api/me");
  const releaseBoard = await hold(follower, "**/api/board/**");
  await startGroup(mover, "First Club");
  await button(mover, "Group").click();
  await button(mover, "Start another group").click();
  await startGroup(mover, "Second Club");
  const boardAsked = follower.waitForRequest("**/api/board/**");
  releaseMe();
  const shown = new URL((await boardAsked).url()).searchParams.get("group");
  await button(mover, "Group").click();
  await button(mover, "First Club").click();
  await mover.getByText("First Club").first().waitFor();
  releaseBoard();
  await follower.getByText("Second Club").first().waitFor();
  const played = follower.waitForRequest("**/api/card/**");
  await crossOff(follower, 7);
  assert.equal(new URL((await played).url()).searchParams.get("group"), shown, "plays in the group on the screen");

  await mover.reload();
  await mover.locator(".prizes").waitFor();
  assert.equal(await mover.evaluate(() => localStorage.getItem("group")) === shown, false, "the other tab leaves your choice of group alone");

  const [leaver, writer] = await pair();
  const releaseGone = await hold(writer, "**/api/board/**");
  const goneAsked = writer.waitForRequest("**/api/board/**");
  await startGroup(leaver, "Short Club");
  await goneAsked;
  await square(writer, 3).click();
  await button(writer, "Edit or set a goal").click();
  await writer.locator("textarea").fill("Still typing");
  await button(leaver, "Group").click();
  await button(leaver, "Leave this group").click();
  await leaver.locator("dialog[open]").waitFor({ state: "detached" });
  const goneSeen = writer.waitForResponse("**/api/board/**");
  releaseGone();
  assert.equal((await goneSeen).status(), 404);
  await writer.waitForTimeout(1500);
  assert.equal(await writer.locator("dialog[open] textarea").inputValue({ timeout: 2000 }), "Still typing");

  // The same, but the old answer arrives after the saved card was opened by hand
  const [deleter, again] = await pair();
  const oldBoard = /\/api\/board\/.*group=/;
  const releaseOld = await hold(again, oldBoard);
  const oldAsked = again.waitForRequest(oldBoard);
  await startGroup(deleter, "Brief Club");
  await oldAsked;
  await button(deleter, "Group").click();
  await button(deleter, "Leave this group").click();
  await deleter.locator("dialog[open]").waitFor({ state: "detached" });
  const typeIn3 = async (words) => {
    await square(again, 3).click();
    await button(again, "Edit or set a goal").click();
    await again.locator("textarea").fill(words);
  };
  await typeIn3("First try");
  await button(again, "Save").click();
  await again.getByText("saved in another tab").waitFor();
  await typeIn3("Second try");
  const oldSeen = again.waitForResponse(oldBoard);
  releaseOld();
  assert.equal((await oldSeen).status(), 404);
  await again.waitForTimeout(1500);
  assert.equal(await again.locator("dialog[open] textarea").inputValue({ timeout: 2000 }), "Second try");

  // Choosing another year while the saved card is on its way
  const december = new Date(`${YEAR}-12-10T12:00:00`);
  const keeper = await device(PHONE);
  await keeper.clock.setFixedTime(december);
  await keeper.goto(SITE);
  await button(keeper, "Fill it with ideas").click();
  await keeper.getByText("Card full.").waitFor();
  const chooser = await keeper.context().newPage();
  await chooser.clock.setFixedTime(december);
  await chooser.goto(SITE);
  const releaseYear = await hold(chooser, "**/api/board/**");
  const yearAsked = chooser.waitForRequest("**/api/board/**");
  await button(keeper, "Save my card").click();
  await yearAsked;
  await chooser.getByLabel("Year", { exact: true }).selectOption(String(YEAR + 1));
  const nextYear = chooser.waitForResponse(`**/api/board/${YEAR + 1}*`, { timeout: 5000 });
  releaseYear();
  await nextYear;
  await chooser.waitForTimeout(500);
  assert.equal(await chooser.getByLabel("Year", { exact: true }).inputValue(), String(YEAR + 1), "the year you chose stays");

  // Two devices editing one square, and deleting a saved card next to a separate unsaved one
  const a = await device(PHONE);
  await a.goto(SITE);
  await button(a, "Fill it with ideas").click();
  await a.getByText("Card full.").waitFor();
  await button(a, "Save my card").click();
  await a.getByRole("heading", { name: "Your private link" }).waitFor();
  const aLink = await a.locator(".link").inputValue();
  await button(a, "Close").click();
  const b = await device(PHONE);
  await b.goto(SITE);
  await square(b, 0).click();
  await b.locator("textarea").fill("Only in this browser");
  await button(b, "Save and next").click();
  await b.locator("textarea:placeholder-shown").waitFor();
  await b.goto(aLink);
  await button(b, "Open my card here").click();
  const rewrite = async (page, words) => {
    await square(page, 0).click();
    await button(page, "Edit or set a goal").click();
    await page.locator("textarea").fill(words);
  };
  await rewrite(b, "Older");
  await rewrite(a, "Newer");
  await button(a, "Save").click();
  await a.locator('[data-pos="0"]', { hasText: "Newer" }).waitFor();
  await button(b, "Save").click();
  await b.getByText("It now says “Newer”").waitFor();
  await b.locator('[data-pos="0"]', { hasText: "Newer" }).waitFor();
  assert.equal(await b.locator("textarea").inputValue(), "Older");
  await button(b, "Close").click();
  // A note added on one device while the other empties the square
  await rewrite(b, "");
  await square(a, 0).click();
  await a.getByLabel("How is it going?").fill("Half done");
  await button(a, "Add a note").click();
  await a.locator(".steps", { hasText: "Half done" }).waitFor();
  await button(b, "Save").click();
  await b.getByText("with 1 update").waitFor();
  await button(b, "Close").click();
  await button(b, "Menu").click();
  await button(b, "Delete all my data").click();
  await b.locator('[data-pos="0"]', { hasText: "Only in this browser" }).waitFor();

  // The link was replaced elsewhere, and the new one is pasted into the open tab
  await button(first, "Close").click();
  const phone = await device(PHONE);
  await button(first, "Show my private link").click();
  await phone.goto(await first.locator(".link").inputValue());
  await button(phone, "Open my card here").click();
  await button(phone, "Show my private link").click();
  const oldLink = await phone.locator(".link").inputValue();
  await button(phone, "Replace the link").click();
  await phone.waitForFunction((old) => document.querySelector(".link").value !== old, oldLink);
  const key = (await phone.locator(".link").inputValue()).split("#")[1];
  await first.evaluate((hash) => { location.hash = hash; }, key);
  await button(first, "Open my card here").waitFor();

  // A clock years ahead must not send the page in circles
  const future = await device(PHONE);
  await future.goto(SITE);
  await button(future, "Start a group").click();
  await future.getByLabel("Group name").fill("Later");
  await future.getByLabel("Your nickname").fill("Fay");
  await button(future, "Start").click();
  await future.getByRole("heading", { name: "Invite people" }).waitFor();
  await future.clock.setFixedTime(new Date(`${YEAR + 3}-06-01`));
  future.calls.length = 0;
  await future.reload();
  await future.waitForTimeout(2000);
  assert.ok(future.calls.length < 8, `${future.calls.length} calls`);

  // First bingo with two lines at once
  const host = await device(DESKTOP);
  await host.goto(SITE);
  await button(host, "Fill it with ideas").click();
  await button(host, "Start a group").click();
  await host.getByLabel("Group name").fill("Two lines");
  await host.getByLabel("Your nickname").fill("Hana");
  await button(host, "Start").click();
  await host.getByRole("heading", { name: "Invite people" }).waitFor();
  const invite = await host.locator(".link").inputValue();
  await button(host, "Close").click();
  await host.getByText("Your card is saved").waitFor(); // the way to your private link
  await one.goto(invite);
  await one.getByLabel("Your nickname").fill("Omar");
  await button(one, "Join").click();
  await one.locator(".prizes").waitFor();
  for (const pos of [1, 2, 3, 4, 5, 10, 15, 20, 0]) await crossOff(host, pos);
  await host.getByText("You’re the first in the group.").waitFor();
  await button(host, "Back to my card").click();

  // Removed while the page is open: back to your own card
  await button(one, "Group").click(); // its menu stays open meanwhile
  await button(host, "Group").click();
  await button(host, "Remove Omar").click();
  await host.locator(".people li", { hasText: "Omar" }).waitFor({ state: "detached" });
  await button(one, "Leave this group").click();
  await one.locator(".prizes").waitFor({ state: "detached" });
  await crossOff(one, 7);
});

test("missing files don't reach the API", async () => {
  const res = await fetch(`${SITE}/favicon.ico`);
  assert.equal(res.status, 404);
  assert.match(await res.text(), /nothing here/);
});

test("nothing broke in any browser", () => {
  for (const page of pages) assert.deepEqual(page.errors, []);
});
