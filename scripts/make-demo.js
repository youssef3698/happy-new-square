// Makes docs/index.html, the demo on GitHub Pages: the real page in one file, with a made-up group and no server.
// Run again after changing the site or its name: node scripts/make-demo.js
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const here = import.meta.dirname, pub = join(here, "../public");
const read = (f, enc = "utf8") => readFileSync(join(pub, f), enc);

// Every change to the real page is a replacement that must match exactly once.
const swap = (src, from, to) => {
  if (src.split(from).length !== 2) throw new Error(`Expected one match: ${from.slice(0, 60)}`);
  return src.replace(from, () => to);
};
const cut = (src, start, end, to) => {
  const a = src.indexOf(start), b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error(`Not found: ${start}`);
  return src.slice(0, a) + to + src.slice(b);
};

const sample = `
// ---------- demo: a made-up group, kept in memory ----------
const TEXTS = ["Swim in the sea", "Host a dinner", "Learn a card trick", "See Grandma every month", "Run 5 km",
  "Bake bread", "Sleep under the stars", "Visit a museum", "Print a photo album", "Ride 20 km",
  "Write a letter by hand", "Watch a sunrise", "", "Read 12 books", "Go to a concert",
  "Try climbing", "Cook 5 new dishes", "Plant tomatoes", "Learn a song on guitar", "Fix my old bike",
  "A day without my phone", "Volunteer for a day", "Finish a 1,000-piece puzzle", "See an old friend", "Climb something tall"];
const mixed = (k) => { const t = TEXTS.filter(Boolean), r = t.map((_, i) => t[(i * k + 3) % 24]); r.splice(12, 0, ""); return r; };
const demo = { prizes: { bingo: "Picks the restaurant", full: "Picks the next trip" }, events: [], players: [] };
{
  const span = Math.max(3600e3, Math.min(3 * 86400e3, Date.now() - new Date(thisYear, 0, 1)));
  const at = (part) => new Date(Date.now() - span * (1 - part));
  const add = (id, name, ink, text, target) => demo.players.push({ id, name, ink, organizer: id === "maya", cheers: {}, joinedAt: at(0).toISOString(), card: { ...emptyCard(), text, target } });
  add("maya", "Maya", "blue", TEXTS, { 3: 12, 13: 12 });
  add("leo", "Leo", "green", mixed(5), {});
  add("ines", "Ines", "pink", mixed(7), {});
  const moves = [["leo", 5], ["ines", 2], ["maya", 0], ["leo", 6], ["maya", 6], ["leo", 8], ["ines", 7], ["maya", 18], ["ines", 15], ["leo", 21]];
  moves.forEach(([id, pos], i) => demoPlay(id, { type: "mark", pos, done: true }, at((i + 1) / 12)));
  demo.players[0].cheers = { 6: ["leo", "ines"] };
  demoPlay("maya", { type: "step", pos: 13, amount: 6, note: "Halfway there" }, at(11 / 12));
}
function demoPlay(id, action, when = new Date()) {
  const p = demo.players.find((x) => x.id === id);
  const { card, events, scored, dropped } = play(p.card, action, { year: thisYear, now: when });
  p.card = card;
  demo.events = demo.events.filter((e) => e.user !== id || !dropped.includes(e.step));
  if (action.type === "mark" && !action.done) delete p.cheers[action.pos];
  for (const e of events) demo.events.unshift({ user: id, ...e, at: when.toISOString() });
  return scored;
}
function demoBoard() {
  const players = demo.players.map(({ card, ...p }) => ({ ...p, ...card, ...standing(card.done, p.joinedAt) }));
  return { year: thisYear, phase: phase(thisYear), group: { id: "demo", name: "The Friday crew", organizer: true },
    prizes: { ...demo.prizes }, players, winners: winners(players), events: demo.events.slice(0, 12) };
}
async function api(method, path, data) {
  if (path.startsWith("/card/")) { const scored = demoPlay("maya", data); return { ...demoBoard(), scored }; }
  if (path.startsWith("/cheers/")) {
    demo.players.find((p) => p.id === data.player).cheers[data.pos] = data.on ? ["maya"] : [];
    return demoBoard();
  }
  if (path.startsWith("/board/")) return demoBoard();
  if (path.includes("/prizes/")) { demo.prizes = { bingo: data.bingo.trim(), full: data.full.trim() }; return demoBoard(); }
  throw new Error("This part needs the full version.");
}
async function show(group) {
  sheet.close();
  if (group) connect({ player: { id: "maya", name: "Maya", ink: "blue" }, groups: [{ id: "demo" }] }, "demo");
  else Object.assign(state, { player: null, groups: [], groupId: null, viewing: null, board: null });
  await load();
  scrollTo(0, 0);
}
const demoBar = () => h("div", { class: "demo" },
  h("p", {}, h("b", {}, "Demo. "), state.groupId
    ? "You’re playing as Maya in a made-up group." + (state.board.winners.bingo ? "" : " Cross off “Climb something tall” to win.")
    : "This card is yours to fill in. It stays in this browser."),
  h("a", { href: "https://happy-new-square.youssef3698.workers.dev/" }, "Play for real"),
  h("button", { onclick: act(() => show(!state.groupId)) }, state.groupId ? "Try an empty card" : "See the group"));
`;

let app = read("app.js");
app = cut(app, "import {", "const root", "");
app = cut(app, "async function api(", "let toastTimer;", sample);
app = swap(app, `h("button", { onclick: openMenu }, b.group ? "Group" : "Menu")`, "null");
app = swap(app, `root.replaceChildren(\n    h("header", { class: "top" }`, `root.replaceChildren(\n    demoBar(),\n    h("header", { class: "top" }`);
app = swap(app, "          keepPanel(),\n", "");
app = swap(app, "[!blank && keepPanel(), invitePanel()]", `[h("section", { class: "panel" },
          h("h2", {}, "Make it a race"),
          h("p", {}, "On the real site you send an invite link to family or friends. You see each other’s cards, and the first bingo wins a prize you pick."),
          h("button", { class: "solid", onclick: act(() => show(true)) }, "See a group"))]`);
app = swap(app, "This browser won't store your card. Save it with a private link to keep it.", "This browser won't keep your card after you close the page.");
app = cut(app, `      h("p", {}, "Free, no ads, no tracking. "`, `  if (focused`, "));\n");
app = cut(app, "// ---------- start ----------", "// The same card in another tab", "");
app = app.slice(0, app.indexOf("async function start() {")) + "await show(true);\n";

const js = (read("game.js").replace(/^export /gm, "") + app).replaceAll("</script", "<\\/script");
if (/fetch\(|^import /m.test(js)) throw new Error("Something still needs a server or a real address.");
let css = read("style.css").replace(/url\(\/(fonts\/[\w-]+\.woff2)\)/g, (_, f) => `url(data:font/woff2;base64,${read(f, "base64")})`);
css += `
.demo { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 10px 14px; margin-bottom: 14px; border: 2px solid; background: #fff; }
.demo p { flex: 1 1 240px; margin: 0; }
@media (min-width: 900px) { .demo { padding: 4px 16px; margin-bottom: 0; } .ticket { max-width: max(400px, calc(100dvh - 270px)); } }
`;
let html = read("index.html");
html = html.replace(/^<(link|meta property|meta name="twitter).*\n/gm, "");
html = swap(html, '<script src="/app.js" type="module"></script>\n', `<link rel="icon" href="data:image/svg+xml;base64,${read("icon.svg", "base64")}">\n<style>\n${css}</style>\n`);
html = swap(html, "</body>", `<script type="module">\n${js}</script>\n</body>`);
writeFileSync(join(here, "../docs/index.html"), html);
console.log(`docs/index.html, ${Math.round(html.length / 1024)} KB`);
