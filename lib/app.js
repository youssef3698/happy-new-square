import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { HTTPException } from "hono/http-exception";
import { FIRST_YEAR, INKS, RuleError, clean, cleanCard, emptyCard, phase, play, standing, winners } from "../public/game.js";

// Settings from wrangler.jsonc, .dev.vars and `wrangler secret`.
const env = process.env;
const ORIGIN = (env.APP_ORIGIN ?? "http://localhost:3000").replace(/\/$/, "");
const SECURE = ORIGIN.startsWith("https:");
const KEY = SECURE ? "__Host-key" : "key";
const KEEP_DAYS = 400; // the longest browsers keep a cookie, and how long unused data stays
const EVENT_DAYS = 60;

// Also enforced by a trigger in migrations/.
export const MAX_MEMBERS = 30;
const MAX_GROUPS = 10;
const HOUR = 3600;
const PER_HOUR = { newPlayer: 60, lookup: 300, write: 600 };
// A brake for the whole site, so abuse can't fill the database.
const NEW_PER_DAY = Number(env.MAX_NEW_PLAYERS_PER_DAY ?? 5000);

const sha = (s) => createHash("sha256").update(s).digest("hex");
const secret = (bytes) => randomBytes(bytes).toString("base64url");
const FULL = `This group is full. ${MAX_MEMBERS} people is the most.`;
const TOO_MANY = `You can be in ${MAX_GROUPS} groups at most.`;
const NO_INVITE = "This invite link doesn't work any more. Ask for a new one.";
const fail = (status, message) => {
  throw new HTTPException(status, { message });
};

// One database for the life of the process, set on each request.
let db;
const sql = (text, params = []) => db.prepare(text).bind(...params);
const q = async (text, params) => (await sql(text, params).all()).results;
// Runs [text, params] pairs in one transaction and returns the rows of each.
const all = async (...list) => (await db.batch(list.map(([text, params]) => sql(text, params)))).map((r) => r.results);

export const app = new Hono().basePath("/api");

app.onError((err, c) => {
  if (err instanceof RuleError) return c.json({ error: err.message }, 409);
  if (err instanceof HTTPException) return c.json({ error: err.message || "Bad request" }, err.status);
  const why = String(err?.message);
  if (why.includes("group_full")) return c.json({ error: FULL }, 409);
  if (why.includes("too_many_groups")) return c.json({ error: TOO_MANY }, 409);
  if (why.includes("members.group_id")) return c.json({ error: NO_INVITE }, 404); // the code was replaced meanwhile
  console.error(err);
  if (/daily|quota|exceeded/i.test(why)) return c.json({ error: "Saved cards and groups are so busy today that they’re resting. Nothing is lost. Try again tomorrow." }, 503);
  return c.json({ error: "Something went wrong. Try again in a moment." }, 500);
});

app.use(bodyLimit({ maxSize: 256 * 1024, onError: () => fail(413, "That's too much at once.") }));
app.use(async (c, next) => {
  db = c.env.DB;
  c.header("Cache-Control", "no-store");
  if (c.req.method !== "GET" && c.req.header("origin") !== ORIGIN) fail(403, `Open the site at ${ORIGIN}`);
  const key = getCookie(c, KEY);
  const [player] = key ? await q(`select id, name, ink from players where key_hash = ?1`, [sha(key)]) : [];
  c.set("player", player ?? null);
  await next();
});

const body = async (c) => {
  const data = await c.req.json().catch(() => null);
  return data && typeof data === "object" ? data : fail(400, "Bad request");
};

// ---------- limits ----------

// Counts calls in fixed windows and returns the count so far.
async function count(key, seconds) {
  const slot = Math.floor(Date.now() / 1000 / seconds);
  const [{ n }] = await q(
    `insert into limits values (?1, 1, ?2) on conflict (key) do update set n = n + 1 returning n`,
    [`${key}:${slot}`, new Date((slot + 1) * seconds * 1000).toISOString()],
  );
  return n;
}

// Visitors are told apart by a keyed hash of their address that changes daily.
// Cloudflare sets cf-connecting-ip itself, so it can't be faked.
function visitor(c) {
  if (!env.PEPPER) throw new Error("The PEPPER secret is not set");
  const ip = c.req.header("cf-connecting-ip") ?? "local";
  const net = ip.includes(":") ? ip.split(":").slice(0, 4).join(":") : ip;
  return createHmac("sha256", env.PEPPER).update(new Date().toISOString().slice(0, 10) + net).digest("base64url").slice(0, 22);
}
const limitVisitor = async (c, what) => {
  if ((await count(`${what}:${visitor(c)}`, HOUR)) > PER_HOUR[what])
    fail(429, "Too many tries from your network. Wait an hour and try again.");
};

// Forgets what is no longer needed. Runs once a day, on the first visit.
const daysAgo = (n) => new Date(Date.now() - n * 86400e3).toISOString();
export async function purge() {
  await all(
    [`delete from limits where expires_at < ?1`, [daysAgo(0)]],
    // Ids grow with time, so this only reads the rows it deletes.
    [`delete from events where id < coalesce((select id from events where at >= ?1 order by id limit 1), 9e15)`, [daysAgo(EVENT_DAYS)]],
    [`delete from players where last_seen < ?1`, [daysAgo(KEEP_DAYS).slice(0, 10)]],
  );
}

// ---------- you ----------

const signedIn = async (c, next) => {
  if (!c.get("player")) fail(401, "This device isn't connected to a saved card any more. Open your private link again.");
  await next();
};
for (const path of ["/me/link", "/board/*", "/card/*", "/groups/*"]) app.use(path, signedIn);

function remember(c, key) {
  const keep = { secure: SECURE, sameSite: "Lax", path: "/", maxAge: KEEP_DAYS * 86400 };
  setCookie(c, KEY, key, { ...keep, httpOnly: true });
  // Lets the page skip the API for everyone who has nothing saved.
  setCookie(c, "saved", "1", keep);
}
function forget(c) {
  deleteCookie(c, KEY, { path: "/", secure: SECURE });
  deleteCookie(c, "saved", { path: "/", secure: SECURE });
}
const linkTo = (key) => `${ORIGIN}/#me=${key}`;

async function whoami(player) {
  const groups = await q(
    `select g.id, g.name, m.organizer from members m join groups g on g.id = m.group_id
     where m.player_id = ?1 order by m.joined_at`, [player.id]);
  return { player, groups: groups.map((g) => ({ ...g, organizer: Boolean(g.organizer) })) };
}

app.get("/me", async (c) => {
  const player = c.get("player");
  if (!player) {
    forget(c);
    return c.json({ player: null, groups: [] });
  }
  remember(c, getCookie(c, KEY));
  await q(`update players set last_seen = date('now') where id = ?1 and last_seen < date('now')`, [player.id]);
  if ((await count("purge", 86400)) === 1) await purge();
  return c.json(await whoami(player));
});

// Your private link is your key: it opens your card on any device.
app.get("/me/link", (c) => c.json({ url: linkTo(getCookie(c, KEY)) }));
app.post("/me/link", async (c) => {
  const key = secret(24);
  await q(`update players set key_hash = ?2 where id = ?1`, [c.get("player").id, sha(key)]);
  remember(c, key);
  return c.json({ url: linkTo(key) });
});

app.delete("/me", async (c) => {
  const me = c.get("player");
  if (me) await q(`delete from players where id = ?1`, [me.id]);
  forget(c);
  return c.json({ ok: true });
});

const ownerOf = async (key) =>
  (await q(`select id, name, ink from players where key_hash = ?1`, [sha(String(key ?? ""))]))[0] ??
  fail(404, "This private link doesn't work. It may have been replaced, or the card was deleted.");

app.post("/signin/check", async (c) => {
  await limitVisitor(c, "lookup");
  return c.json({ name: (await ownerOf((await body(c)).key)).name });
});
app.post("/signin", async (c) => {
  await limitVisitor(c, "lookup");
  const { key } = await body(c);
  await ownerOf(key);
  remember(c, String(key));
  return c.json({ ok: true });
});
app.post("/signout", (c) => {
  forget(c);
  return c.json({ ok: true });
});

// ---------- saving, starting and joining ----------

const groupByCode = async (code) =>
  (await q(`select id, name from groups where code = ?1`, [String(code ?? "")]))[0] ?? fail(404, NO_INVITE);

app.post("/join/check", async (c) => {
  await limitVisitor(c, "lookup");
  const group = await groupByCode((await body(c)).code);
  const people = await q(`select p.id, p.ink from members m join players p on p.id = m.player_id where m.group_id = ?1`, [group.id]);
  return c.json({
    id: group.id, name: group.name, size: people.length, full: people.length >= MAX_MEMBERS,
    taken: people.map((p) => p.ink), member: people.some((p) => p.id === c.get("player")?.id),
  });
});

// One call for all three: save a card, start a group, or join one.
// { name?, ink?, cards?: { [year]: card }, start?: "group name", join?: "code" }
app.post("/play", async (c) => {
  const data = await body(c);
  const me = c.get("player");
  const name = data.name === undefined ? (me?.name ?? "") : clean(data.name, 24);
  const ink = data.ink ?? me?.ink ?? INKS[0];
  const start = data.start === undefined ? null : clean(data.start, 40);
  if (!INKS.includes(ink)) fail(400, "Pick a colour.");
  if (start === "") fail(400, "Give the group a name.");
  if ((start || data.join || me?.name) && !name) fail(400, "Type a name first.");

  const thisYear = new Date().getUTCFullYear();
  const cards = [];
  if (!me)
    for (let year = FIRST_YEAR; year <= thisYear + 1; year++) {
      const card = data.cards?.[year] && cleanCard(data.cards[year], year);
      if (card?.text.some(Boolean)) cards.push([year, card]);
    }

  if (me) await limitWrites(me);
  else {
    await limitVisitor(c, "newPlayer");
    if ((await count("newPlayer:all", 86400)) > NEW_PER_DAY)
      fail(503, "So many people saved a card today that we had to pause. Yours is still on this device. Try again tomorrow.");
  }

  const id = me?.id ?? randomUUID();
  const key = secret(24);
  const steps = [me
    ? [`update players set name = ?2, ink = ?3 where id = ?1`, [id, name, ink]]
    : [`insert into players (id, key_hash, name, ink) values (?1, ?2, ?3, ?4)`, [id, sha(key), name, ink]]];
  for (const [year, card] of cards)
    steps.push([`insert into cards (player_id, year, card) values (?1, ?2, ?3)`, [id, year, JSON.stringify(card)]]);

  let group = null;
  if (start) {
    group = randomUUID();
    steps.push([`insert into groups (id, name, code) values (?1, ?2, ?3)`, [group, start, secret(12)]],
      [`insert into members (group_id, player_id, organizer) values (?1, ?2, 1)`, [group, id]]);
  } else if (data.join) {
    group = (await groupByCode(data.join)).id;
    const [already] = await q(`select 1 from members where group_id = ?1 and player_id = ?2`, [group, id]);
    // Looks the code up again, so a link that was just replaced lets nobody in.
    if (!already) steps.push([`insert into members (group_id, player_id) values ((select id from groups where code = ?1), ?2)`, [String(data.join), id]]);
  }
  await all(...steps); // all or nothing: no half-made players if the group is full
  if (!me) remember(c, key);
  return c.json({ ...(await whoami({ id, name, ink })), group });
});

// ---------- the board ----------

const yearOf = (c) => {
  const year = Number(c.req.param("year"));
  return Number.isInteger(year) && year >= FIRST_YEAR && year <= new Date().getUTCFullYear() + 1 ? year : fail(404, "No such year.");
};
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
async function groupOf(c, id) {
  const [group] = UUID.test(id)
    ? await q(
        `select g.id, g.name, g.code, m.organizer from groups g join members m on m.group_id = g.id
         where g.id = ?1 and m.player_id = ?2`, [id, c.get("player").id])
    : [];
  return group ? { ...group, organizer: Boolean(group.organizer) } : fail(404, "You're not in this group any more.");
}
const wantedGroup = (c) => (c.req.query("group") ? groupOf(c, c.req.query("group")) : null);

async function board(me, year, group) {
  const [people, [prize], events, cheers] = group
    ? await all(
        [`select p.id, p.name, p.ink, m.organizer, m.joined_at, c.card
          from members m join players p on p.id = m.player_id
          left join cards c on c.player_id = p.id and c.year = ?2
          where m.group_id = ?1 order by m.joined_at, p.id`, [group.id, year]],
        [`select bingo, full_card from prizes where group_id = ?1 and year = ?2`, [group.id, year]],
        [`select e.player_id, e.kind, e.detail, e.at from members m
          join events e on e.player_id = m.player_id and e.year = ?2
          where m.group_id = ?1 and e.at >= m.joined_at and (e.group_id is null or e.group_id = ?1)
          order by e.id desc limit 12`, [group.id, year]],
        // Only from people in this group: others may share the card in another one.
        [`select c.player_id, c.pos, c.fan_id from members m
          join cheers c on c.player_id = m.player_id and c.year = ?2
          join members fan on fan.group_id = ?1 and fan.player_id = c.fan_id
          where m.group_id = ?1 order by fan.joined_at`, [group.id, year]],
      )
    : [await q(`select p.id, p.name, p.ink, c.card from players p
                left join cards c on c.player_id = p.id and c.year = ?2 where p.id = ?1`, [me, year]), [], [], []];
  const players = people.map(({ card: saved, joined_at: joinedAt = "", organizer, ...p }) => {
    const card = saved ? JSON.parse(saved) : emptyCard();
    return { ...p, organizer: Boolean(organizer), joinedAt, ...card, cheers: {}, ...standing(card.done, joinedAt) };
  });
  for (const c of cheers) (players.find((p) => p.id === c.player_id).cheers[c.pos] ??= []).push(c.fan_id);
  const joins = group
    ? players.filter((p) => new Date(p.joinedAt).getUTCFullYear() <= year).map((p) => ({ user: p.id, kind: "join", detail: "", at: p.joinedAt }))
    : [];
  return {
    year,
    phase: phase(year),
    group: group && { id: group.id, name: group.name, organizer: group.organizer },
    prizes: { bingo: prize?.bingo ?? "", full: prize?.full_card ?? "" },
    players,
    winners: winners(players),
    events: [...events.map((e) => ({ user: e.player_id, kind: e.kind, detail: e.detail, at: e.at })), ...joins]
      .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, 12),
  };
}

app.get("/board/:year", async (c) => {
  const year = yearOf(c);
  return c.json(await board(c.get("player").id, year, await wantedGroup(c)));
});

const limitWrites = async (me) => {
  if ((await count(`write:${me.id}`, HOUR)) > PER_HOUR.write) fail(429, "That's a lot of changes. Take a break and try again in an hour.");
};

// Plays one action on your own card, see play() in public/game.js.
app.post("/card/:year", async (c) => {
  const year = yearOf(c);
  const me = c.get("player");
  const group = await wantedGroup(c);
  const action = await body(c);
  await limitWrites(me);
  // Two devices at once: whoever is second works on the first one's result.
  const save = async () => {
    const [row] = await q(`select card, rev from cards where player_id = ?1 and year = ?2`, [me.id, year]);
    const result = play(row ? JSON.parse(row.card) : emptyCard(), action, { year });
    const saved = await q(
      row
        ? `update cards set card = ?3, rev = rev + 1 where player_id = ?1 and year = ?2 and rev = ?4 returning 1`
        : `insert into cards (player_id, year, card) values (?1, ?2, ?3) on conflict do nothing returning 1`,
      [me.id, year, JSON.stringify(result.card), ...(row ? [row.rev] : [])],
    );
    return saved.length ? result : null;
  };
  let result = null;
  for (let i = 0; i < 5 && !result; i++) result = await save();
  if (!result) fail(409, "Your card is changing on another device. Try again.");
  const after = result.events.map((e) => [`insert into events (player_id, year, kind, detail) values (?1, ?2, ?3, ?4)`, [me.id, year, e.kind, e.detail]]);
  if (result.events.some((e) => e.kind === "undo")) after.push([`delete from cheers where player_id = ?1 and year = ?2 and pos = ?3`, [me.id, year, action.pos]]);
  if (after.length) await all(...after);
  return c.json({ ...(await board(me.id, year, group)), scored: result.scored });
});

// { player, pos, on }: cheer for someone's crossed-off square, or take it back.
app.post("/cheers/:year", async (c) => {
  const year = yearOf(c);
  const me = c.get("player");
  const group = (await wantedGroup(c)) ?? fail(400, "Bad request");
  const { player, pos, on } = await body(c);
  await limitWrites(me);
  const [friend] = await q(
    `select c.card from members m join cards c on c.player_id = m.player_id and c.year = ?3
     where m.group_id = ?1 and m.player_id = ?2`, [group.id, String(player), year]);
  if (!friend || player === me.id) fail(404, "You can only cheer for other people in your group.");
  if (!Number.isInteger(pos) || (on && !JSON.parse(friend.card).done[pos])) fail(409, "That square isn't crossed off any more.");
  await q(on ? `insert into cheers values (?1, ?2, ?3, ?4) on conflict do nothing`
    : `delete from cheers where player_id = ?1 and year = ?2 and pos = ?3 and fan_id = ?4`, [player, year, pos, me.id]);
  return c.json(await board(me.id, year, group));
});

// ---------- running a group ----------

const runs = async (c) => {
  const group = await groupOf(c, c.req.param("id"));
  return group.organizer ? group : fail(403, "Only the organizer can do that.");
};
const invite = (code) => ({ url: `${ORIGIN}/#join=${code}` });
const newCode = (id, code = secret(12)) => [`update groups set code = ?2 where id = ?1 returning code`, [id, code]];

app.get("/groups/:id/invite", async (c) => c.json(invite((await runs(c)).code)));
app.post("/groups/:id/invite", async (c) => c.json(invite((await q(...newCode((await runs(c)).id)))[0].code)));

app.put("/groups/:id/prizes/:year", async (c) => {
  const group = await runs(c);
  const year = yearOf(c);
  const me = c.get("player");
  const { bingo, full } = await body(c);
  await limitWrites(me);
  await q(
    `insert into prizes values (?1, ?2, ?3, ?4)
     on conflict (group_id, year) do update set bingo = excluded.bingo, full_card = excluded.full_card`,
    [group.id, year, clean(bingo, 80), clean(full, 80)],
  );
  await q(`insert into events (player_id, group_id, year, kind) values (?1, ?2, ?3, 'prizes')`, [me.id, group.id, year]);
  return c.json(await board(me.id, year, group));
});

// Leave, or as the organizer remove someone. Removing also replaces the invite link.
app.delete("/groups/:id/members/:player", async (c) => {
  const group = await groupOf(c, c.req.param("id"));
  const who = c.req.param("player");
  const leaving = who === c.get("player").id;
  if (!leaving && !group.organizer) fail(403, "Only the organizer can do that.");
  await all(
    [`delete from events where group_id = ?1 and player_id = ?2`, [group.id, who]],
    [`delete from members where group_id = ?1 and player_id = ?2`, [group.id, who]],
    ...(leaving ? [] : [newCode(group.id)]),
  );
  return c.json({ ok: true });
});

app.delete("/groups/:id", async (c) => {
  await q(`delete from groups where id = ?1`, [(await runs(c)).id]);
  return c.json({ ok: true });
});
