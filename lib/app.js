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
const PER_HOUR = { newPlayer: 60, lookup: 300, write: 200 };
// A brake for the whole site, so abuse can't fill the database.
const NEW_PER_DAY = Number(env.MAX_NEW_PLAYERS_PER_DAY ?? 1000);

const sha = (s) => createHash("sha256").update(s).digest("hex");
const secret = (bytes) => randomBytes(bytes).toString("base64url");
const FULL = `This group is full. ${MAX_MEMBERS} people is the most.`;
const TOO_MANY = `You can be in ${MAX_GROUPS} groups at most.`;
const GONE = "You're not in this group any more.";
const SIGNED_OUT = "This device isn't connected to a saved card any more. Open your private link again.";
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
  if (err instanceof HTTPException) return c.json({ error: err.message || "Bad request", gone: err.message === GONE || undefined }, err.status);
  const why = String(err?.message);
  if (why.includes("group_full")) return c.json({ error: FULL }, 409);
  if (why.includes("too_many_groups")) return c.json({ error: TOO_MANY }, 409);
  if (why.includes("NOT NULL constraint failed: members.group_id")) return c.json({ error: NO_INVITE }, 404); // the code was replaced meanwhile
  console.error(err);
  if (/daily|quota|exceeded/i.test(why)) return c.json({ error: "Saved cards and groups are so busy today that they’re resting. Nothing is lost. Try again tomorrow." }, 503);
  return c.json({ error: "Something went wrong. Try again in a moment." }, 500);
});

app.use(async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
  await next();
});
app.use(bodyLimit({ maxSize: 256 * 1024, onError: () => fail(413, "That's too much at once.") }));
app.use(async (c, next) => {
  db = c.env.DB;
  if (c.req.method !== "GET" && c.req.header("origin") !== ORIGIN) fail(403, `Open the site at ${ORIGIN}`);
  const key = getCookie(c, KEY);
  const [player] = key ? await q(`select id, name, ink from players where key_hash = ?1`, [sha(key)]) : [];
  c.set("player", player ?? null);
  // The page says whose card it shows. Another tab may have opened a different one since.
  const shown = c.req.header("x-player") ?? "";
  if (c.req.path !== "/api/me" || c.req.method !== "GET")
    if (shown !== (player?.id ?? "")) {
      if (player) fail(409, "A different card was opened in this browser. Reload the page to see it.");
      forget(c);
      fail(401, SIGNED_OUT);
    }
  await next();
});

const body = async (c) => {
  const data = await c.req.json().catch(() => null);
  return data && typeof data === "object" ? data : fail(400, "Bad request");
};

// ---------- limits ----------

// Counts calls in fixed windows. Once over the limit, nothing more is written.
async function allow(key, seconds, max) {
  const slot = Math.floor(Date.now() / 1000 / seconds);
  const counted = await q(
    `insert into limits values (?1, 1, ?2) on conflict (key) do update set n = n + 1 where n < ?3 returning n`,
    [`${key}:${slot}`, new Date((slot + 1) * seconds * 1000).toISOString(), max],
  );
  return counted.length > 0;
}

// Visitors are told apart by a keyed hash of their address that changes daily.
// Cloudflare sets cf-connecting-ip itself, so it can't be faked.
function visitor(c) {
  if (!env.PEPPER) throw new Error("The PEPPER secret is not set");
  const ip = c.req.header("cf-connecting-ip") ?? "local";
  // One IPv6 household has a whole /64, so only the first half counts. "::" stands for the missing zeros.
  const [left, right] = ip.split("::").map((side) => side.split(":").filter(Boolean));
  const net = !ip.includes(":") ? ip
    : [...left, ...(right ? Array(Math.max(0, 8 - left.length - right.length)).fill("0") : []), ...(right ?? [])]
      .slice(0, 4).map((part) => part.replace(/^0+(?=.)/, "")).join(":");
  return createHmac("sha256", env.PEPPER).update(new Date().toISOString().slice(0, 10) + net).digest("base64url").slice(0, 22);
}
const limitVisitor = async (c, what) => {
  if (!(await allow(`${what}:${visitor(c)}`, HOUR, PER_HOUR[what])))
    fail(429, "Too many tries from your network. Wait an hour and try again.");
};

// Forgets what is no longer needed, a little every hour so it can't use up the day's database writes.
const daysAgo = (n) => new Date(Date.now() - n * 86400e3).toISOString();
export async function purge() {
  await q(`delete from limits where key in (select key from limits where expires_at < ?1 limit 1000)`, [daysAgo(0)]);
  // Ids grow with time, so the oldest 300 are enough to look at.
  await q(`delete from events where id in (select id from events order by id limit 300) and at < ?1`, [daysAgo(EVENT_DAYS)]);
  await q(`delete from players where id in (select id from players where last_seen < ?1 limit 50)`, [daysAgo(KEEP_DAYS).slice(0, 10)]);
}

// ---------- you ----------

const signedIn = async (c, next) => {
  if (!c.get("player")) fail(401, SIGNED_OUT);
  await next();
};
for (const path of ["/me/link", "/board/*", "/card/*", "/cheers/*", "/groups/*"]) app.use(path, signedIn);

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
  // Housekeeping. Looking at your card still works when the day's writes are used up.
  try {
    await q(`update players set last_seen = date('now') where id = ?1 and last_seen < date('now')`, [player.id]);
    if (await allow("purge", HOUR, 1)) await purge();
  } catch (err) {
    console.error(err);
  }
  return c.json(await whoami(player));
});

// Your private link is your key: it opens your card on any device.
app.get("/me/link", (c) => c.json({ url: linkTo(getCookie(c, KEY)) }));
app.post("/me/link", async (c) => {
  if (!(await allow(`link:${c.get("player").id}`, HOUR, 20))) fail(429, "That's a lot of new links. Try again in an hour.");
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
  else await limitVisitor(c, "newPlayer");
  let group = !start && data.join ? (await groupByCode(data.join)).id : null;
  if (!me) {
    if (!(await allow("newPlayer:all", 86400, NEW_PER_DAY)))
      fail(503, "So many people saved a card today that we had to pause. Yours is still on this device. Try again tomorrow.");
  }

  const id = me?.id ?? randomUUID();
  const key = secret(24);
  const steps = [me
    ? [`update players set name = ?2, ink = ?3 where id = ?1`, [id, name, ink]]
    : [`insert into players (id, key_hash, name, ink) values (?1, ?2, ?3, ?4)`, [id, sha(key), name, ink]]];
  for (const [year, card] of cards)
    steps.push([`insert into cards (player_id, year, card) values (?1, ?2, ?3)`, [id, year, JSON.stringify(card)]]);

  if (start) {
    group = randomUUID();
    steps.push([`insert into groups (id, name, code) values (?1, ?2, ?3)`, [group, start, secret(12)]],
      [`insert into members (group_id, player_id, organizer) values (?1, ?2, 1)`, [group, id]]);
  } else if (data.join) {
    const [already] = await q(`select 1 from members where group_id = ?1 and player_id = ?2`, [group, id]);
    // Looks the code up again, so a link that was just replaced lets nobody in.
    if (!already) steps.push([`insert into members (group_id, player_id) values ((select id from groups where code = ?1), ?2) on conflict (group_id, player_id) do nothing`, [String(data.join), id]]);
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
  return group ? { ...group, organizer: Boolean(group.organizer) } : fail(404, GONE);
}
const wantedGroup = (c) => (c.req.query("group") ? groupOf(c, c.req.query("group")) : null);

// { fan: [squares] } as stored, to { square: [fans] } as shown. Fans from someone's other groups stay out of it.
function cheersFor(stored, people) {
  const byFan = JSON.parse(stored ?? "{}");
  const shown = {};
  for (const { id } of people) for (const pos of byFan[id] ?? []) (shown[pos] ??= []).push(id);
  return shown;
}

async function board(me, year, group) {
  const [people, [prize], events] = group
    ? await all(
        [`select p.id, p.name, p.ink, m.organizer, m.joined_at, c.card, c.cheers
          from members m join players p on p.id = m.player_id
          left join cards c on c.player_id = p.id and c.year = ?2
          where m.group_id = ?1 order by m.joined_at, p.id`, [group.id, year]],
        [`select bingo, full_card from prizes where group_id = ?1 and year = ?2`, [group.id, year]],
        // The latest 12 of each person and of the group, then the latest 12 of those. Ids grow with time, so
        // checking the joining date afterwards misses nothing, and reads stay small however much happened.
        [`select e.player_id, e.kind, e.detail, e.at, e.id from members m join events e on e.id in (
            select id from events where player_id = m.player_id and year = ?2 and group_id is null order by id desc limit 12)
          where m.group_id = ?1 and e.at >= m.joined_at
          union all
          select e.player_id, e.kind, e.detail, e.at, e.id from (
            select * from events where group_id = ?1 and year = ?2 order by id desc limit 12) e
          join members m on m.group_id = ?1 and m.player_id = e.player_id
          order by id desc limit 12`, [group.id, year]],
      )
    : [await q(`select p.id, p.name, p.ink, c.card from players p
                left join cards c on c.player_id = p.id and c.year = ?2 where p.id = ?1`, [me, year]), [], []];
  // Checked again here, in the same read as the cards: you may have been removed a moment ago.
  if (group && !people.some((p) => p.id === me)) fail(404, GONE);
  const players = people.map(({ card: saved, cheers: fans, joined_at: joinedAt = "", organizer, ...p }) => {
    const card = saved ? JSON.parse(saved) : emptyCard();
    return { ...p, organizer: Boolean(organizer), joinedAt, ...card, cheers: cheersFor(fans, people), ...standing(card.done, joinedAt) };
  });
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
  if (!(await allow(`write:${me.id}`, HOUR, PER_HOUR.write))) fail(429, "That's a lot of changes. Take a break and try again in an hour.");
};

// Changes a card, with everything that goes with it or not at all. Two devices at once: whoever
// is second starts over from the first one's result. change() gets the card, its cheers and version.
async function changeCard(playerId, year, change) {
  for (let i = 0; i < 6; i++) {
    const [row] = await q(`select card, cheers, rev from cards where player_id = ?1 and year = ?2`, [playerId, year]);
    const { card, cheers, also = [], ...result } = change(row ? JSON.parse(row.card) : emptyCard(), JSON.parse(row?.cheers ?? "{}"));
    const values = [playerId, year, JSON.stringify(card), JSON.stringify(cheers), (row?.rev ?? 0) + 1];
    try {
      await all([row
        ? `update cards set card = ?3, cheers = ?4, rev = ?5 where player_id = ?1 and year = ?2`
        : `insert into cards (player_id, year, card, cheers, rev) values (?1, ?2, ?3, ?4, ?5)`, values], ...also);
      return result;
    } catch (err) {
      if (!/stale_card|UNIQUE constraint failed: cards/.test(String(err?.message))) throw err;
    }
  }
  fail(409, "This card is changing on another device. Try again.");
}

// Plays one action on your own card, see play() in public/game.js.
app.post("/card/:year", async (c) => {
  const year = yearOf(c);
  const me = c.get("player");
  const group = await wantedGroup(c);
  const action = await body(c);
  await limitWrites(me);
  const { scored } = await changeCard(me.id, year, (before, cheers) => {
    const { card, events, scored, dropped } = play(before, action, { year });
    if (events.some((e) => e.kind === "undo")) cheers = withoutSquare(cheers, action.pos);
    const also = events.map((e) => [`insert into events (player_id, year, kind, detail, step) values (?1, ?2, ?3, ?4, ?5)`, [me.id, year, e.kind, e.detail, e.step ?? null]]);
    if (dropped.length) also.push([`delete from events where player_id = ?1 and year = ?2 and group_id is null and step in (select value from json_each(?3))`, [me.id, year, JSON.stringify(dropped)]]);
    return { card, cheers, also, scored };
  });
  return c.json({ ...(await board(me.id, year, group)), scored });
});

const withoutSquare = (cheers, pos) =>
  Object.fromEntries(Object.entries(cheers).map(([fan, spots]) => [fan, spots.filter((p) => p !== pos)]).filter(([, spots]) => spots.length));

// { player, pos, on }: cheer for someone's crossed-off square, or take it back.
app.post("/cheers/:year", async (c) => {
  const year = yearOf(c);
  const me = c.get("player");
  const group = (await wantedGroup(c)) ?? fail(400, "Bad request");
  const { player, pos, on } = await body(c);
  const friend = String(player ?? "");
  await limitWrites(me);
  if (friend === me.id || !(await q(`select 1 from members where group_id = ?1 and player_id = ?2`, [group.id, friend])).length)
    fail(404, "You can only cheer for other people in your group.");
  // Goes along with the change: a null group isn't allowed, so this stops it if either of you has just left.
  const stillTogether = [`insert into members (group_id, player_id) select null, ?2
    where (select count(*) from members where group_id = ?1 and player_id in (?2, ?3)) < 2`, [group.id, me.id, friend]];
  await changeCard(friend, year, (card, cheers) => {
    if (!Number.isInteger(pos) || !card.done[pos]) fail(409, "That square isn't crossed off any more.");
    const spots = (cheers[me.id] ?? []).filter((p) => p !== pos);
    if (on) spots.push(pos);
    const { [me.id]: _, ...others } = cheers;
    return { card, cheers: spots.length ? { ...others, [me.id]: spots } : others, also: [stillTogether] };
  }).catch((err) => { throw String(err?.message).includes("members.group_id") ? new HTTPException(404, { message: "You can only cheer for other people in your group." }) : err; });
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
app.post("/groups/:id/invite", async (c) => {
  const group = await runs(c);
  await limitWrites(c.get("player"));
  return c.json(invite((await q(...newCode(group.id)))[0].code));
});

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
