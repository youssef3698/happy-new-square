// Talks to the API directly, without a browser.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const YEAR = Math.max(2027, new Date().getFullYear());
const ORIGIN = "http://localhost:3000";
let app, q, purge, MAX_MEMBERS, dir;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "bingo-"));
  Object.assign(process.env, { PGLITE_DIR: dir, DATABASE_URL: process.env.TEST_DATABASE_URL ?? "", APP_ORIGIN: ORIGIN, MAX_NEW_PLAYERS_PER_DAY: "150" });
  const db = await import("../lib/db.js");
  q = db.q;
  await db.migrate();
  ({ app, purge, MAX_MEMBERS } = await import("../lib/app.js"));
  await q("delete from players");
  await q("delete from groups");
  await q("delete from limits");
});
after(async () => {
  const conn = await (await import("../lib/db.js")).getDb();
  await (conn.close ?? conn.end).call(conn);
  await rm(dir, { recursive: true, force: true });
});

let net = 0;
// A browser with its own cookie and network address
function visitor(ip = `10.0.0.${++net}`) {
  let cookie = "";
  return async (method, path, data, headers = {}) => {
    const res = await app.request(`/api${path}`, {
      method, body: data && JSON.stringify(data),
      headers: { origin: ORIGIN, "content-type": "application/json", "x-real-ip": ip, cookie, ...headers },
    });
    for (const line of res.headers.getSetCookie()) if (line.startsWith("key=")) cookie = line.split(";")[0];
    return { status: res.status, ...(await res.json()) };
  };
}
const codeOf = async (organizer, group) => (await organizer("GET", `/groups/${group}/invite`)).url.split("#join=")[1];
async function club(...names) {
  const first = visitor();
  const { group, player } = await first("POST", "/play", { name: names[0], start: "Club" });
  const code = await codeOf(first, group);
  const rest = [];
  for (const name of names.slice(1)) {
    const v = visitor();
    rest.push(Object.assign(v, { id: (await v("POST", "/play", { name, join: code })).player.id }));
  }
  return { group, code, people: [Object.assign(first, { id: player.id }), ...rest] };
}
const fill = (v) => v("POST", `/card/${YEAR}`, { type: "write", squares: [...Array(25).keys()].filter((p) => p !== 12).map((pos) => ({ pos, text: `Thing ${pos}` })) });
const cross = (v, ...spots) => spots.reduce((p, pos) => p.then(() => v("POST", `/card/${YEAR}`, { type: "mark", pos, done: true })), Promise.resolve());

test("the Vercel entry point works, and other sites can't send changes", async () => {
  const { POST } = await import("../api/index.js");
  const send = (headers) => POST(new Request(`${ORIGIN}/api/signout`, { method: "POST", headers }));
  assert.equal((await send({})).status, 403);
  assert.equal((await send({ origin: "https://evil.example" })).status, 403);
  assert.equal((await send({ origin: ORIGIN })).status, 200);
});

test("a saved card opens elsewhere with the private link until the link is replaced", async () => {
  const phone = visitor();
  const card = { text: ["Read", "Swim"], done: { 0: new Date().toISOString() }, target: {}, steps: {} };
  await phone("POST", "/play", { cards: { [YEAR]: card, 1999: card } });
  const key = (await phone("GET", "/me/link")).url.split("#me=")[1];
  const laptop = visitor();
  assert.equal((await laptop("GET", `/board/${YEAR}`)).status, 401);
  assert.equal((await laptop("POST", "/signin", { key: "guess" })).status, 404);
  assert.equal((await laptop("POST", "/signin", { key })).status, 200);
  const { players } = await laptop("GET", `/board/${YEAR}`);
  assert.deepEqual([players[0].text[1], players[0].count], ["Swim", 1]);
  await laptop("POST", "/me/link");
  assert.equal((await phone("GET", `/board/${YEAR}`)).status, 401);
  assert.equal((await laptop("GET", `/board/${YEAR}`)).status, 200);
  const stored = JSON.stringify(await q("select * from players"));
  assert.ok(!stored.includes(key), "only a hash of the key is stored");
});

test("groups can't see each other", async () => {
  const a = await club("Ana", "Ben");
  const b = await club("Cleo", "Dev");
  const [ana, ben] = a.people;
  const [cleo] = b.people;
  assert.equal((await cleo("GET", `/board/${YEAR}?group=${a.group}`)).status, 404);
  assert.equal((await cleo("POST", `/card/${YEAR}?group=${a.group}`, { type: "shuffle" })).status, 404);
  assert.equal((await cleo("GET", `/groups/${a.group}/invite`)).status, 404);
  assert.equal((await cleo("DELETE", `/groups/${a.group}`)).status, 404);
  assert.equal((await cleo("DELETE", `/groups/${a.group}/members/${ben.id}`)).status, 404);
  assert.equal((await cleo("GET", `/board/${YEAR}?group=' or 1=1`)).status, 404);
  // A member who isn't the organizer
  assert.equal((await ben("GET", `/groups/${a.group}/invite`)).status, 403);
  assert.equal((await ben("PUT", `/groups/${a.group}/prizes/${YEAR}`, { bingo: "x" })).status, 403);
  assert.equal((await ben("DELETE", `/groups/${a.group}`)).status, 403);
  assert.equal((await ben("DELETE", `/groups/${a.group}/members/${ana.id}`)).status, 403);
  const seen = JSON.stringify(await ben("GET", `/board/${YEAR}?group=${a.group}`));
  assert.ok(!seen.includes(a.code) && !seen.includes("key_hash") && !seen.includes("Cleo"));
});

test("a newcomer with a finished line can't take a prize that was won", async () => {
  const { group, code, people: [ana] } = await club("Ana");
  await fill(ana);
  await cross(ana, 10, 11, 13, 14);
  const old = new Date(Date.UTC(YEAR, 0, 1) - 5 * 3600e3).toISOString();
  const late = visitor();
  const card = { text: Array(25).fill("x"), done: Object.fromEntries([0, 1, 2, 3, 4].map((p) => [p, old])) };
  await late("POST", "/play", { name: "Late", join: code, cards: { [YEAR]: card } });
  const board = await late("GET", `/board/${YEAR}?group=${group}`);
  assert.ok(board.players[1].bingoAt);
  assert.equal(board.winners.bingo, ana.id);
});

test("removing someone shuts the old invite link, and leaving hands the group on", async () => {
  const { group, code, people: [ana, ben, cleo] } = await club("Ana", "Ben", "Cleo");
  await ana("DELETE", `/groups/${group}/members/${cleo.id}`);
  assert.equal((await cleo("GET", `/board/${YEAR}?group=${group}`)).status, 404);
  assert.equal((await cleo("POST", "/play", { join: code })).status, 404);
  assert.equal((await cleo("GET", `/board/${YEAR}`)).status, 200, "she keeps her card");
  await ana("DELETE", `/groups/${group}/members/${ana.id}`);
  assert.equal((await ben("GET", "/me")).groups[0].organizer, true);
  await ben("DELETE", "/me");
  assert.equal((await q("select 1 from groups where id = $1", [group])).length, 0);
});

test("deleting your data removes every trace", async () => {
  const { group, people: [ana, ben] } = await club("Ana", "Zebedee");
  await fill(ben);
  await cross(ben, 0);
  await ben("DELETE", "/me");
  for (const table of ["players", "cards", "members", "events", "prizes", "limits"])
    assert.ok(!/Zebedee/.test(JSON.stringify(await q(`select * from ${table}`))), table);
  for (const [table, column] of [["cards", "player_id"], ["members", "player_id"], ["events", "player_id"], ["players", "id"]])
    assert.equal((await q(`select 1 from ${table} where ${column} = $1`, [ben.id])).length, 0, table);
  assert.equal((await ana("GET", `/board/${YEAR}?group=${group}`)).players.length, 1);
});

test("unused cards are forgotten after 400 days, old news after 60", async () => {
  const { group, people: [ana, ben] } = await club("Ana", "Ben");
  await fill(ben);
  await cross(ben, 0);
  await q("update players set last_seen = current_date - 401 where id = $1", [ana.id]);
  await q("update events set at = now() - interval '61 days' where player_id = $1", [ben.id]);
  await purge();
  assert.equal((await ana("GET", `/board/${YEAR}`)).status, 401);
  assert.equal((await ben("GET", "/me")).groups[0].organizer, true);
  assert.equal((await q("select 1 from events where player_id = $1", [ben.id])).length, 0);
  assert.equal((await ben("GET", `/board/${YEAR}?group=${group}`)).players[0].count, 1);
});

test("two devices changing one card at once both count", async () => {
  const { people: [ana] } = await club("Ana");
  await fill(ana);
  await Promise.all([0, 1, 2].map((pos) => cross(ana, pos)));
  assert.equal((await ana("GET", `/board/${YEAR}`)).players[0].count, 3);
});

test("bad input is refused", async () => {
  const v = visitor();
  for (const bad of [{ start: "G" }, { start: " ", name: "A" }, { name: "A", ink: "black", start: "G" }, { name: " ", join: "x" }])
    assert.equal((await v("POST", "/play", bad)).status, 400, JSON.stringify(bad));
  assert.equal((await v("POST", "/play", { name: "A", join: "nope" })).status, 404);
  assert.equal((await v("POST", "/play", { name: "x".repeat(300000), start: "G" })).status, 413);
  const { people: [ana] } = await club("Ana");
  assert.equal((await ana("GET", "/board/2020")).status, 404);
  assert.equal((await ana("POST", `/card/${YEAR}`, { type: "mark", pos: 0, done: true })).status, 409);
  assert.equal((await ana("POST", `/card/${YEAR}`)).status, 400);
});

test("abuse limits: group size, groups each, changes, new cards per network and per day", async () => {
  const { group, code, people: [ana] } = await club("Ana");
  await q(`insert into players (id, key_hash, name, ink) select gen_random_uuid(), 'k' || i, 'P' || i, 'red' from generate_series(1, $1::int) i`, [MAX_MEMBERS - 1]);
  await q(`insert into members (group_id, player_id) select $1, id from players where key_hash like 'k%'`, [group]);
  assert.equal((await visitor()("POST", "/play", { name: "Extra", join: code })).status, 409);

  for (let i = 0; i < 9; i++) assert.equal((await ana("POST", "/play", { start: `G${i}` })).status, 200);
  assert.equal((await ana("POST", "/play", { start: "G10" })).status, 409);

  await q(`update limits set n = 600 where key like 'write:' || $1 || ':%'`, [ana.id]);
  assert.equal((await ana("POST", `/card/${YEAR}`, { type: "shuffle" })).status, 429);

  const statuses = [];
  for (let i = 0; i < 61; i++) statuses.push((await visitor("2001:db8:1:2::" + i)("POST", "/play", {})).status);
  assert.equal(statuses[59], 200);
  assert.equal(statuses[60], 429, "one IPv6 network counts as one visitor");
  assert.ok(!/2001|10\.0/.test(JSON.stringify(await q("select key from limits"))), "no addresses are stored");

  await q(`update limits set n = 150 where key like 'newPlayer:all:%'`);
  assert.equal((await visitor()("POST", "/play", {})).status, 503);
});
