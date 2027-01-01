// Talks to the API directly, without a browser.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { getPlatformProxy } from "wrangler";

const YEAR = Math.max(2027, new Date().getFullYear());
const ORIGIN = "http://localhost:3000";
let app, q, purge, MAX_MEMBERS, dir, platform, env;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "bingo-"));
  Object.assign(process.env, { APP_ORIGIN: ORIGIN, MAX_NEW_PLAYERS_PER_DAY: "150", PEPPER: "test", CI: "1", WRANGLER_SEND_METRICS: "false" });
  execFileSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "d1", "migrations", "apply", "DB", "--local", "--persist-to", dir], { stdio: ["ignore", "ignore", "inherit"] });
  platform = await getPlatformProxy({ persist: { path: join(dir, "v3") } });
  env = platform.env;
  q = async (text, params = []) => (await env.DB.prepare(text.replace(/\$(\d)/g, "?$1")).bind(...params).all()).results;
  ({ app, purge, MAX_MEMBERS } = await import("../lib/app.js"));
});
after(async () => {
  await platform?.dispose();
  await rm(dir, { recursive: true, force: true });
});

let net = 0;
// A browser with its own cookie and network address
function visitor(ip = `10.0.0.${++net}`) {
  let cookie = "", shown = ""; // whose card the page shows
  const send = async (method, path, data, headers = {}) => {
    const res = await app.request(`/api${path}`, {
      method, body: data && JSON.stringify(data),
      headers: { origin: ORIGIN, "content-type": "application/json", "cf-connecting-ip": ip, "x-player": shown, cookie, ...headers },
    }, env);
    for (const line of res.headers.getSetCookie()) if (line.startsWith("key=")) cookie = line.split(";")[0];
    const json = await res.json();
    if (res.ok && (path === "/play" || (method === "GET" && path === "/me"))) shown = json.player?.id ?? "";
    if (res.ok && method === "DELETE" && path === "/me") shown = "";
    if (res.ok && path === "/signin") await send("GET", "/me");
    return { status: res.status, ...json };
  };
  return send;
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

test("other sites can't send changes", async () => {
  const send = (headers) => app.request("/api/signout", { method: "POST", headers }, env);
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
  await q("update players set last_seen = date('now', '-401 days') where id = $1", [ana.id]);
  await q("update events set at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-61 days')");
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

test("cheers are for other people's crossed-off squares, inside the group", async () => {
  const { group, people: [ana, ben] } = await club("Ana", "Ben");
  const other = await club("Cleo");
  const cheer = (v, player, pos, on = true, g = group) => v("POST", `/cheers/${YEAR}?group=${g}`, { player, pos, on });
  await fill(ana);
  await cross(ana, 0, 1);
  const seen = async () => (await ana("GET", `/board/${YEAR}?group=${group}`)).players[0].cheers;
  assert.equal((await cheer(ben, ana.id, 0)).status, 200);
  assert.equal((await cheer(ben, ana.id, 0)).status, 200, "twice counts once");
  assert.equal((await cheer(ben, ana.id, 2)).status, 409);
  assert.equal((await cheer(ana, ana.id, 0)).status, 404);
  assert.equal((await cheer(other.people[0], ana.id, 0)).status, 404);
  assert.equal((await cheer(other.people[0], ana.id, 0, true, other.group)).status, 404);
  assert.deepEqual(await seen(), { 0: [ben.id] });
  const { group: second } = await ana("POST", "/play", { start: "Second" });
  assert.deepEqual((await ana("GET", `/board/${YEAR}?group=${second}`)).players[0].cheers, {}, "not shown to people who don't know Ben");
  await cheer(ben, ana.id, 1);
  await cheer(ben, ana.id, 1, false);
  await ana("POST", `/card/${YEAR}`, { type: "mark", pos: 0, done: false });
  await cross(ana, 0);
  assert.deepEqual(await seen(), {});
  await cheer(ben, ana.id, 0);
  assert.equal((await cheer(ben, [ana.id], "0")).status, 409);
  await ben("DELETE", "/me");
  assert.deepEqual(await seen(), {});
  assert.ok(!JSON.stringify(await q("select * from cards")).includes(ben.id));
});

test("a tab that still shows another card can't change or read the one opened since", async () => {
  const { people: [ana] } = await club("Ana");
  const { people: [ben] } = await club("Ben");
  const key = (await ben("GET", "/me/link")).url.split("#me=")[1];
  await ana("POST", "/signin", { key }); // one browser, now on Ben's card
  const stale = { "x-player": ana.id };
  assert.equal((await ana("DELETE", "/me", undefined, stale)).status, 409);
  assert.equal((await ana("GET", "/me/link", undefined, stale)).status, 409);
  assert.equal((await ana("POST", "/play", { cards: { [YEAR]: { text: ["Draft"] } } }, { "x-player": "" })).status, 409, "a draft isn't dropped silently");
  assert.equal((await ben("GET", `/board/${YEAR}`)).status, 200);
  await q("update players set key_hash = 'replaced' where id = $1", [ana.id]);
  const out = await app.request(`/api/board/${YEAR}`, { headers: { cookie: "key=old; saved=1", "x-player": ana.id } }, env);
  assert.match(out.headers.getSetCookie().join(), /saved=;/);
  const gone = visitor();
  assert.equal((await gone("POST", "/play", { start: "G", name: "A" }, { "x-player": ana.id })).status, 401);
  assert.equal((await gone("POST", `/cheers/${YEAR}?group=${crypto.randomUUID()}`, { player: ana.id, pos: 0, on: true })).status, 401);
});

test("removing a progress update takes its note out of the news", async () => {
  const { group, people: [ana] } = await club("Ana");
  await fill(ana);
  const play = (action) => ana("POST", `/card/${YEAR}?group=${group}`, action);
  await play({ type: "step", pos: 0, note: "Keep this" });
  await play({ type: "step", pos: 0, note: "Secret" });
  assert.ok(!JSON.stringify(await play({ type: "unstep", pos: 0, id: 2 })).includes("Secret"));
  assert.ok(JSON.stringify(await play({ type: "step", pos: 1, note: "Later" })).includes("Keep this"));
  assert.ok(!JSON.stringify(await play({ type: "write", squares: [{ pos: 0, text: "" }] })).includes("Keep this"));
});

test("a card that changed meanwhile undoes the whole change, and a busy card loses nothing", async () => {
  const { group, people: [ana, ben, cleo] } = await club("Ana", "Ben", "Cleo");
  await fill(ana);
  await cross(ana, 0);
  const late = env.DB.batch([
    env.DB.prepare("update cards set card = '{}', rev = 2 where player_id = ?1").bind(ana.id),
    env.DB.prepare("insert into events (player_id, year, kind) values (?1, 2027, 'late')").bind(ana.id)]);
  await assert.rejects(late, /stale_card/);
  assert.equal((await q("select 1 from events where kind = 'late'")).length, 0);
  const cheer = (v) => v("POST", `/cheers/${YEAR}?group=${group}`, { player: ana.id, pos: 0, on: true });
  await Promise.all([cheer(ben), cheer(cleo), cross(ana, 1)]);
  const { players: [card] } = await ana("GET", `/board/${YEAR}?group=${group}`);
  assert.deepEqual([card.count, card.cheers[0].length], [2, 2]);
});

test("looking at a full, busy group stays cheap, and so does coming back", async () => {
  const { group, people: [ana] } = await club("Ana");
  await q(`insert into players (id, key_hash, name, ink) with recursive s(i) as (select 1 union all select i + 1 from s where i < 29) select 'full' || i, 'full' || i, 'F' || i, 'red' from s`);
  await q(`insert into members (group_id, player_id, joined_at) select ?1, id, '2026-01-01' from players where id like 'full%'`, [group]);
  const fans = JSON.stringify(Object.fromEntries([...Array(29).keys()].map((i) => [`full${i + 1}`, [0, 1, 2, 3, 4]])));
  await q(`insert into cards (player_id, year, card, cheers) select id, ${YEAR}, '{"text":[],"done":{},"target":{},"steps":{}}', ?1 from players where id like 'full%'`, [fans]);
  await q(`insert into events (player_id, year, kind) with recursive s(i) as (select 1 union all select i + 1 from s where i < 100) select p.id, ${YEAR}, 'cross' from s, players p where p.id like 'full%'`);
  const { group: elsewhere } = await ana("POST", "/play", { start: "Elsewhere" });
  await q(`insert into events (player_id, group_id, year, kind) with recursive s(i) as (select 1 union all select i + 1 from s where i < 100) select p.id, ?1, ${YEAR}, 'prizes' from s, players p where p.id like 'full%'`, [elsewhere]);
  await ana("GET", "/me");
  const used = { rows_read: 0, rows_written: 0 };
  const add = (r) => { for (const k in used) used[k] += r.meta[k]; return r; };
  const real = env.DB;
  const spy = (stmt) => ({ stmt, bind: (...v) => spy(stmt.bind(...v)), all: async () => add(await stmt.all()) });
  env = { ...env, DB: { prepare: (t) => spy(real.prepare(t)), batch: async (list) => (await real.batch(list.map((s) => s.stmt))).map(add) } };
  const { players, events } = await ana("GET", `/board/${YEAR}?group=${group}`);
  assert.deepEqual([players.length, events.length], [30, 12]);
  assert.ok(used.rows_read < 1600, `${used.rows_read} rows read`);
  await ana("GET", "/me");
  assert.equal(used.rows_written, 0);
  env = { ...env, DB: real };
});

test("someone who just left can't cheer, and keeps cheers only where they still share a group", async () => {
  const { group, people: [ana, ben] } = await club("Ana", "Ben");
  await fill(ana);
  await cross(ana, 0);
  const second = (await ana("POST", "/play", { start: "Second" })).group;
  await ben("POST", "/play", { join: await codeOf(ana, second) });
  const cheer = () => ben("POST", `/cheers/${YEAR}?group=${group}`, { player: ana.id, pos: 0, on: true });
  const cheers = async (g) => (await ana("GET", `/board/${YEAR}?group=${g}`)).players[0].cheers;
  await cheer();
  await ben("DELETE", `/groups/${second}/members/${ben.id}`);
  assert.deepEqual(await cheers(group), { 0: [ben.id] });
  await ben("POST", `/cheers/${YEAR}?group=${group}`, { player: ana.id, pos: 0, on: false });
  // Ben is removed between the checks and the write
  const real = env.DB;
  env = { ...env, DB: { prepare: (t) => real.prepare(t), batch: async (list) => {
    await real.prepare("delete from members where group_id = ?1 and player_id = ?2").bind(group, ben.id).run();
    return real.batch(list);
  } } };
  assert.equal((await cheer()).status, 404);
  env = { ...env, DB: real };
  assert.equal((await q("select cheers from cards where player_id = $1", [ana.id]))[0].cheers, "{}");
});

test("joining twice at once is fine", async () => {
  const { code } = await club("Ana");
  const { people: [ben] } = await club("Ben");
  const both = await Promise.all([1, 2].map(() => ben("POST", "/play", { join: code })));
  assert.deepEqual(both.map((r) => r.status), [200, 200]);
});

test("a wrong invite link doesn't use up the day's new cards", async () => {
  const before = await q("select n from limits where key like 'newPlayer:all%'");
  assert.equal((await visitor()("POST", "/play", { name: "A", join: "nope" })).status, 404);
  assert.deepEqual(await q("select n from limits where key like 'newPlayer:all%'"), before);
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
  await q(`insert into players (id, key_hash, name, ink) with recursive s(i) as (select 1 union all select i + 1 from s where i < $1) select 'id' || i, 'k' || i, 'P' || i, 'red' from s`, [MAX_MEMBERS - 1]);
  await q(`insert into members (group_id, player_id) select $1, id from players where key_hash like 'k%'`, [group]);
  assert.equal((await visitor()("POST", "/play", { name: "Extra", join: code })).status, 409);

  // Ten people racing for the last place: one gets in, and the others leave nothing behind.
  await q("delete from players where id = 'id1'");
  const before = (await q("select count(*) as n from players"))[0].n;
  const race = await Promise.all(Array.from({ length: 10 }, () => visitor()("POST", "/play", { name: "Racer", join: code })));
  assert.deepEqual(race.map((r) => r.status).sort(), [200, ...Array(9).fill(409)]);
  assert.equal((await q("select count(*) as n from players"))[0].n, before + 1);

  for (let i = 0; i < 9; i++) assert.equal((await ana("POST", "/play", { start: `G${i}` })).status, 200);
  assert.equal((await ana("POST", "/play", { start: "G10" })).status, 409);

  await q(`update limits set n = 200 where key like 'write:' || $1 || ':%'`, [ana.id]);
  assert.equal((await ana("POST", `/card/${YEAR}`, { type: "shuffle" })).status, 429);

  const statuses = [];
  for (let i = 0; i < 61; i++) statuses.push((await visitor("2001:db8:1:2::" + i)("POST", "/play", {})).status);
  assert.equal(statuses[59], 200);
  assert.equal(statuses[60], 429, "one IPv6 network counts as one visitor");
  await q("update limits set n = 60 where key like 'newPlayer:%' and n = (select max(n) from limits where key like 'newPlayer:%' and key not like '%all%')");
  for (const same of ["2001:db8:1:2:aaaa::1", "2001:0db8:0001:0002::", "2001:db8:1:2:3:4:5:6"]) assert.equal((await visitor(same)("POST", "/play", {})).status, 429, same);
  assert.equal((await visitor("2001:db8::1")("POST", "/play", {})).status, 200);
  assert.ok(!/2001:0?db8|10\.0\./.test(JSON.stringify(await q("select key from limits"))), "no addresses are stored");

  await q(`update limits set n = 150 where key like 'newPlayer:all:%'`);
  assert.equal((await visitor()("POST", "/play", {})).status, 503);
});
