// Bingo rules. The browser uses them for cards kept on the device, the server
// uses the same ones for saved cards and groups.
export const JOKER = 12; // the free square in the middle
export const SIZE = 5;
export const MAX_TEXT = 80;
export const MAX_NOTE = 120;
export const MAX_STEPS = 200; // progress updates on one card
export const FIRST_YEAR = 2027;
export const MAX_TARGET = 99999;
export const INKS = ["red", "blue", "green", "pink", "orange", "violet", "teal", "lime"];

export const IDEAS = [
  "Read 12 books", "Run 5 km without stopping", "Learn to cook 5 new dishes", "Call a grandparent every month",
  "Visit a new country", "Swim in the sea", "Finish a 1,000-piece puzzle", "A whole week without takeaway",
  "Watch a sunrise", "Learn 20 phrases in a new language", "Donate clothes I don't wear", "Print a photo album",
  "Write a letter by hand", "Try a sport I've never played", "Keep a plant alive all year", "Host a dinner for friends",
  "Go a full day without my phone", "Learn a song on an instrument", "Sleep 8 hours, 7 nights in a row", "Sleep under the stars",
  "Bake bread from scratch", "Climb something tall", "Save a little every month", "Visit a museum",
  "See an old friend again", "Volunteer for a day", "Do 10 push-ups in a row", "Fix something instead of replacing it",
  "Learn a card trick", "Go to a concert", "Walk 10,000 steps, 30 days in a row", "Clear out one messy drawer",
  "Cook a family recipe", "Plan a surprise for someone", "Finish a course", "Ride a bike 20 km",
  "Take a photo every day for a month", "Win a board game night", "Go to the dentist", "Say yes to something scary",
];

export const total = (steps = []) => steps.reduce((sum, s) => sum + s.amount, 0);
export const clean = (s, max) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, max);

// A guess at what a square counts up to. Only ever offered, never applied.
export function suggestTarget(text) {
  if (/\b(every|each|a|per) month\b|\bmonthly\b/i.test(text)) return 12;
  if (/\b(every|each|a|per) week\b|\bweekly\b/i.test(text)) return 52;
  const n = Number(text.match(/\d[\d,]*/)?.[0].replaceAll(",", ""));
  return n >= 2 && n <= MAX_TARGET ? n : null;
}

const range = [0, 1, 2, 3, 4];
export const LINES = [
  ...range.map((r) => range.map((c) => r * SIZE + c)),
  ...range.map((c) => range.map((r) => r * SIZE + c)),
  range.map((i) => i * 6),
  range.map((i) => (i + 1) * 4),
];
const SPOTS = [...Array(25).keys()].filter((pos) => pos !== JOKER);

// `done` maps position -> ISO time it was crossed off. The free square always counts.
export const completedLines = (done) =>
  LINES.filter((line) => line.every((p) => p === JOKER || done[p]));

const lastTime = (positions, done) =>
  positions.filter((p) => p !== JOKER).map((p) => done[p]).sort().at(-1);

export function progress(done) {
  const lines = completedLines(done);
  const count = Object.values(done).filter(Boolean).length;
  return {
    count,
    lines,
    bingoAt: lines.map((l) => lastTime(l, done)).sort()[0] ?? null,
    fullAt: count === 24 ? Object.values(done).sort().at(-1) : null,
  };
}

// In a group, a line finished before someone joined counts from the moment they
// joined, so a newcomer can't take a prize that was already won.
export function standing(done, joinedAt = "") {
  const { count, bingoAt, fullAt } = progress(done);
  const since = (t) => (t && t < joinedAt ? joinedAt : t);
  return { count, bingoAt: since(bingoAt), fullAt: since(fullAt) };
}

// Winners are worked out from crossing times rather than stored, so undoing a
// square hands the prize to whoever is really first.
export function winners(players) {
  const first = (key) =>
    players
      .filter((p) => p[key])
      .sort((a, b) => (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : a.id < b.id ? -1 : 1))[0]?.id ?? null;
  return { bingo: first("bingoAt"), full: first("fullAt") };
}

// A card can be crossed off during its own year, with slack for time zones and
// for logging the last days of December in early January.
const opens = (year) => Date.UTC(year, 0, 1) - 14 * 3600e3;
const closes = (year) => Date.UTC(year + 1, 0, 4);
export function phase(year, now = new Date()) {
  if (now < opens(year)) return "upcoming";
  if (now >= closes(year)) return "over";
  return "open";
}

// ---------- cards ----------

// text: 25 strings. target, done, steps: keyed by position, only where set.
// last: the highest id an update has had, once there is one.
export const emptyCard = () => ({ text: Array(25).fill(""), target: {}, done: {}, steps: {} });

export class RuleError extends Error {}
const rule = (ok, message) => {
  if (!ok) throw new RuleError(message);
};
const isTarget = (n) => Number.isInteger(n) && n >= 2 && n <= MAX_TARGET;

// Rebuilds a card from untrusted data (browser storage, or a card being saved).
export function cleanCard(raw, year, now = new Date()) {
  const card = emptyCard();
  const time = (value) => {
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : new Date(Math.max(opens(year), Math.min(t, now, closes(year)))).toISOString();
  };
  const isId = (n) => Number.isInteger(n) && n > 0 && n < 1e6;
  const used = new Set();
  let last = isId(raw?.last) ? raw.last : 0;
  for (const pos of SPOTS) {
    const text = clean(raw?.text?.[pos], MAX_TEXT);
    if (!text) continue;
    card.text[pos] = text;
    if (isTarget(raw.target?.[pos])) card.target[pos] = raw.target[pos];
    if (phase(year, now) === "upcoming") continue;
    const done = raw.done?.[pos] && time(raw.done[pos]);
    if (done) card.done[pos] = done;
    const steps = Array.isArray(raw.steps?.[pos]) ? raw.steps[pos] : [];
    for (const s of steps) {
      const at = time(s?.at);
      const amount = Number.isInteger(s?.amount) && s.amount >= 0 && s.amount <= MAX_TARGET ? s.amount : 0;
      const note = clean(s?.note, MAX_NOTE);
      if (at && (amount || note) && used.size < MAX_STEPS) {
        const id = isId(s.id) && !used.has(s.id) ? s.id : Math.max(last, ...used) + 1;
        used.add(id);
        (card.steps[pos] ??= []).push({ id, amount, note, at });
      }
    }
  }
  last = Math.max(last, ...used);
  if (last) card.last = last;
  return card;
}

export const seen = (card, pos) =>
  ({ text: card.text[pos], target: card.target[pos] ?? null, steps: (card.steps[pos] ?? []).map((s) => s.id) });

// Applies one action to a card. Returns the new card, what to tell the group
// about it, and whether it finished a line ("bingo") or the card ("full").
export function play(before, action, { year, now = new Date(), random = Math.random }) {
  const card = structuredClone(before);
  const events = [];
  const tell = (kind, detail = "", step) => events.push({ kind, detail, ...(step && { step }) });
  const stage = phase(year, now);
  const started = Object.keys(before.done).length > 0 || Object.keys(before.steps).length > 0;
  const { pos } = action;
  // Every action on a square may carry `was`: the { text, target, steps } on the screen it came from.
  // If the square changed since, the action was meant for something else. steps are update ids.
  const same = (was, at, parts) => {
    const is = seen(card, at);
    rule(!was || parts.every((part) => String(was[part] ?? "") === String(is[part] ?? "")),
      `This square was changed on another device or tab. It now says “${is.text || "nothing"}”${is.target ? `, up to ${is.target}` : was?.target ? ", without a goal" : ""}${is.steps.length ? `, with ${is.steps.length} ${is.steps.length === 1 ? "update" : "updates"}` : ""}. Close this and open it again.`);
  };
  let scored = null;
  rule(stage !== "over", `The ${year} game is over.`);
  if (!["write", "shuffle"].includes(action.type)) {
    rule(stage === "open", `You can start crossing off on 1 January ${year}.`);
    rule(SPOTS.includes(pos), "No such square.");
    same(action.was, pos, action.type === "step" ? ["text", "target"] : ["text"]);
    rule(card.text[pos], "Write something in that square first.");
  }

  switch (action.type) {
    // { squares: [{ pos, text, target?, was? }], fill? }. Leaving target out keeps it.
    // fill only touches squares that are empty now, whatever the page showed.
    case "write": {
      rule(Array.isArray(action.squares) && action.squares.length > 0 && action.squares.length <= 24, "Bad request");
      for (const s of action.squares) {
        rule(SPOTS.includes(s?.pos), "No such square.");
        if (action.fill && card.text[s.pos]) continue;
        const old = { text: card.text[s.pos], target: card.target[s.pos] ?? null };
        const text = clean(s.text, MAX_TEXT);
        same(s.was, s.pos, text ? ["text", "target"] : ["text", "target", "steps"]); // emptying deletes the updates too
        const target = !text ? null : s.target === undefined ? old.target
          : s.target === null || s.target === "" ? null : Number(s.target);
        rule(target === null || isTarget(target), `A goal is a whole number from 2 to ${MAX_TARGET}.`);
        rule(!card.done[s.pos] || (text === old.text && target === old.target),
          "That square is already crossed off. Undo it before changing it.");
        card.text[s.pos] = text;
        if (target) card.target[s.pos] = target;
        else delete card.target[s.pos];
        if (!text) delete card.steps[s.pos]; // an emptied square starts from scratch
        // Once someone is under way, changes are allowed but shown to the group.
        if (started && old.text && text !== old.text) tell("edit", `“${old.text}” → “${text || "blank"}”`);
        if (started && text && old.target && target !== old.target)
          tell("edit", `the goal for “${text}” from ${old.target} to ${target ?? "no number"}`);
      }
      break;
    }
    case "shuffle": {
      rule(!started, "You've already started, so the layout is fixed.");
      const pile = [...SPOTS];
      for (let i = pile.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [pile[i], pile[j]] = [pile[j], pile[i]];
      }
      card.target = {};
      SPOTS.forEach((to, i) => {
        card.text[to] = before.text[pile[i]];
        if (before.target[pile[i]]) card.target[to] = before.target[pile[i]];
      });
      break;
    }
    // { pos, amount, note }. Squares without a goal only take notes.
    case "step": {
      rule(!card.done[pos], "That square is already crossed off.");
      const goal = card.target[pos];
      const amount = goal ? Number(action.amount) : 0;
      const note = clean(action.note, MAX_NOTE);
      const all = Object.values(card.steps).flat();
      if (goal) rule(Number.isInteger(amount) && amount >= 1 && amount <= MAX_TARGET, "Add a whole number, 1 or more.");
      else rule(note, "Write a few words first.");
      rule(all.length < MAX_STEPS, "This card has no room for more updates. Remove an old one first.");
      // Never reused, so a late "remove" can't hit a newer update
      const id = (card.last = Math.max(card.last ?? 0, ...all.map((s) => s.id)) + 1);
      (card.steps[pos] ??= []).push({ id, amount, note, at: now.toISOString() });
      tell("step", `“${card.text[pos]}”${goal ? ` ${total(card.steps[pos])}/${goal}` : ""}${note ? `: ${note}` : ""}`, id);
      break;
    }
    case "unstep": {
      rule(!card.done[pos], "That square is already crossed off.");
      const left = (card.steps[pos] ?? []).filter((s) => s.id !== action.id);
      if (left.length) card.steps[pos] = left;
      else delete card.steps[pos];
      break;
    }
    case "mark": {
      if (Boolean(action.done) === Boolean(card.done[pos])) break; // a double tap
      if (action.done) {
        card.done[pos] = now.toISOString();
        tell("cross", card.text[pos]);
        const { fullAt, lines } = progress(card.done);
        scored = fullAt ? "full" : lines.some((l) => l.includes(pos)) ? "bingo" : null;
        if (scored) tell(scored);
      } else {
        delete card.done[pos];
        tell("undo", card.text[pos]);
      }
      break;
    }
    default:
      rule(false, "Bad request");
  }
  // Updates that are gone now, so their notes can go from the group's news as well
  const ids = (c) => Object.values(c.steps).flat().map((s) => s.id);
  const kept = new Set(ids(card));
  return { card, events, scored, dropped: ids(before).filter((id) => !kept.has(id)) };
}
