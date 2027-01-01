import assert from "node:assert/strict";
import { test } from "node:test";
import { IDEAS, JOKER, MAX_TEXT, RuleError, cleanCard, emptyCard, phase, play, progress, standing, suggestTarget, winners } from "../public/game.js";

const at = (day) => `2027-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const crossed = (...positions) => Object.fromEntries(positions.map((p, i) => [p, at(i + 1)]));
const spots = [...Array(25).keys()].filter((p) => p !== JOKER);
const june = { year: 2027, now: new Date("2027-06-01T12:00:00Z") };
const run = (card, ...actions) => actions.reduce((r, a) => play(r.card, a, june), { card });
const full = () => run(emptyCard(), { type: "write", squares: spots.map((pos) => ({ pos, text: `Thing ${pos}` })) }).card;

test("a row needs five squares, a line through the free square needs four", () => {
  assert.equal(progress(crossed(0, 1, 2, 3)).bingoAt, null);
  assert.equal(progress(crossed(0, 1, 2, 3, 4)).bingoAt, at(5));
  assert.equal(progress(crossed(10, 11, 13, 14)).bingoAt, at(4));
  assert.equal(progress(crossed(4, 8, 16, 20)).bingoAt, at(4));
  assert.equal(progress({}).bingoAt, null);
});

test("bingo time is the earliest finished line", () => {
  const p = progress(crossed(0, 6, 18, 24, 1, 2, 3, 4));
  assert.equal(p.lines.length, 2);
  assert.equal(p.bingoAt, at(4));
});

test("a full card needs all 24", () => {
  assert.equal(progress(crossed(...spots.slice(1))).fullAt, null);
  assert.equal(progress(crossed(...spots)).fullAt, at(24));
  assert.equal(progress(crossed(...spots)).lines.length, 12);
});

test("first to finish wins, nobody wins an empty game", () => {
  assert.deepEqual(winners([{ id: "a", bingoAt: null }, { id: "b" }]), { bingo: null, full: null });
  assert.equal(winners([{ id: "a", bingoAt: at(9) }, { id: "b", bingoAt: at(3) }]).bingo, "b");
});

test("a line finished before joining counts from the day of joining", () => {
  const done = crossed(0, 1, 2, 3, 4);
  assert.equal(standing(done, at(20)).bingoAt, at(20));
  assert.equal(standing(done, at(2)).bingoAt, at(5));
  assert.equal(standing({}, at(2)).bingoAt, null);
});

test("crossing off is open during the card's year", () => {
  assert.equal(phase(2027, new Date("2026-12-20")), "upcoming");
  assert.equal(phase(2027, new Date("2027-01-01T00:30Z")), "open");
  assert.equal(phase(2027, new Date("2028-01-02")), "open");
  assert.equal(phase(2027, new Date("2028-02-01")), "over");
  const before = { year: 2027, now: new Date("2026-12-20") };
  assert.throws(() => play(full(), { type: "mark", pos: 0, done: true }, before), /1 January 2027/);
  assert.throws(() => play(full(), { type: "shuffle" }, { year: 2027, now: new Date("2028-02-01") }), /over/);
});

test("goals are suggested from the wording", () => {
  assert.equal(suggestTarget("Read 12 books"), 12);
  assert.equal(suggestTarget("Finish a 1,000-piece puzzle"), 1000);
  assert.equal(suggestTarget("Call a grandparent every month"), 12);
  assert.equal(suggestTarget("Swim in the sea"), null);
});

test("there are enough ideas for a whole card, and they fit", () => {
  assert.ok(new Set(IDEAS).size === IDEAS.length && IDEAS.length >= 24);
  assert.ok(IDEAS.every((i) => i.length <= MAX_TEXT));
});

test("crossing off scores lines and the full card, and a double tap changes nothing", () => {
  let card = full();
  const scores = spots.map((pos) => {
    const r = play(card, { type: "mark", pos, done: true }, june);
    card = r.card;
    return r.scored;
  });
  assert.deepEqual(scores.slice(0, 5), [null, null, null, null, "bingo"]);
  assert.equal(scores.at(-1), "full");
  const again = play(card, { type: "mark", pos: 0, done: true }, june);
  assert.deepEqual([again.card, again.events, again.scored], [card, [], null]);
  assert.equal(progress(run(card, { type: "mark", pos: 0, done: false }).card.done).count, 23);
});

test("a crossed square can't be reworded, and later edits are announced", () => {
  const { card } = run(full(), { type: "mark", pos: 0, done: true });
  assert.throws(() => run(card, { type: "write", squares: [{ pos: 0, text: "easier" }] }), RuleError);
  assert.throws(() => run(card, { type: "shuffle" }), RuleError);
  const edit = run(card, { type: "write", squares: [{ pos: 1, text: "new" }] });
  assert.deepEqual(edit.events, [{ kind: "edit", detail: "“Thing 1” → “new”" }]);
  assert.deepEqual(run(full(), { type: "write", squares: [{ pos: 1, text: "new" }] }).events, []);
});

test("shuffling keeps every square with its goal", () => {
  const { card } = run(full(), { type: "write", squares: [{ pos: 3, text: "Read", target: 12 }] });
  const mixed = run(card, { type: "shuffle" }).card;
  assert.deepEqual([...mixed.text].sort(), [...card.text].sort());
  assert.equal(mixed.text[JOKER], "");
  assert.equal(mixed.target[mixed.text.indexOf("Read")], 12);
});

test("an update's id is never used again", () => {
  const note = { type: "step", pos: 0, note: "x" };
  const r = run(full(), note, note, { type: "unstep", pos: 0, id: 2 }, note);
  assert.deepEqual(r.card.steps[0].map((s) => s.id), [1, 3]);
});

test("ids survive the trip through browser storage", () => {
  const now = new Date("2027-06-01");
  const stored = (card) => cleanCard(JSON.parse(JSON.stringify(card)), 2027, now);
  const note = { type: "step", pos: 0, note: "x" };
  let card = full();
  for (const action of [note, note, { type: "unstep", pos: 0, id: 1 }, { type: "unstep", pos: 0, id: 2 }, note]) card = run(stored(card), action).card;
  assert.deepEqual(stored(card).steps[0].map((s) => s.id), [3]);
  const odd = stored({ text: ["a"], steps: { 0: [{ id: 2, note: "a", at: now }, { id: 2, note: "b", at: now }, { id: "x", note: "c", at: now }] } });
  assert.deepEqual(odd.steps[0].map((s) => s.id), [2, 3, 4]);
  assert.equal(odd.last, 4);
});

test("filling with ideas never replaces something written meanwhile", () => {
  const before = emptyCard();
  before.text[0] = "Finish the quilt";
  const { card } = run(before, { type: "write", fill: true, squares: [{ pos: 0, text: "Watch a sunrise" }, { pos: 1, text: "Bake bread" }] });
  assert.deepEqual(card.text.slice(0, 2), ["Finish the quilt", "Bake bread"]);
});

test("an edit from an older view is refused instead of replacing newer words", () => {
  const was = { text: "Thing 0", target: null, steps: [] };
  const edit = (text) => ({ type: "write", squares: [{ pos: 0, text, target: "", was }] });
  const { card } = run(full(), edit("Newer"));
  assert.throws(() => run(card, edit("Older")), /now says “Newer”/);
  assert.throws(() => run(card, { type: "mark", pos: 0, done: true, was }), /now says “Newer”/);
  const goal = { text: "Thing 0", target: 8, steps: [] };
  assert.throws(() => run(full(), { type: "step", pos: 0, amount: 4, note: "x", was: goal }), /without a goal/);
  const noted = run(full(), { type: "step", pos: 0, note: "Keep" }).card;
  assert.throws(() => run(noted, edit("")), /with 1 update/);
  assert.equal(run(noted, edit("Reworded")).card.steps[0].length, 1);
  assert.throws(() => run(run(full(), { type: "write", squares: [{ pos: 0, text: "Thing 0", target: 8 }] }).card, edit("Thing 0")), /up to 8/);
});

test("progress adds up, and emptying a square clears it", () => {
  const r = run(full(), { type: "write", squares: [{ pos: 0, text: "Read", target: "12" }] },
    { type: "step", pos: 0, amount: "3", note: "Dune" }, { type: "step", pos: 0, amount: 2 });
  assert.deepEqual(r.events, [{ kind: "step", detail: "“Read” 5/12", step: 2 }]);
  assert.equal(run(r.card, { type: "unstep", pos: 0, id: 1 }).card.steps[0].length, 1);
  assert.equal(run(r.card, { type: "write", squares: [{ pos: 0, text: "" }] }).card.steps[0], undefined);
  for (const bad of [-3, 0, 1.5, "x", 1e9]) assert.throws(() => run(r.card, { type: "step", pos: 0, amount: bad }), RuleError);
  assert.throws(() => run(r.card, { type: "step", pos: 1, note: "" }), RuleError);
});

test("nonsense actions are refused", () => {
  for (const a of [{}, { type: "x" }, { type: "mark", pos: 12, done: true }, { type: "mark", pos: "__proto__", done: true },
    { type: "write" }, { type: "write", squares: [{ pos: 12, text: "x" }] }, { type: "write", squares: [{ pos: 99, text: "x" }] },
    { type: "write", squares: [{ pos: 0, text: "x", target: 1 }] }, { type: "mark", pos: 0, done: true }])
    assert.throws(() => play(emptyCard(), a, june), RuleError, JSON.stringify(a));
});

test("cards from outside are rebuilt, with times that can't lie outside the year", () => {
  const raw = { text: ["  a   b ", "x".repeat(500), "", null, { bad: 1 }], target: { 0: 5, 1: "9", 2: 3 }, evil: 1,
    done: { 0: "1999-01-01", 1: "2099-01-01", 2: at(3) },
    steps: { 0: [{ id: 7, amount: 2, note: "ok", at: at(5) }, { amount: -1, note: "", at: at(5) }, null, { note: "no date" }], 1: "x" } };
  const card = cleanCard(raw, 2027, june.now);
  assert.equal(card.text[0], "a b");
  assert.equal(card.text[1].length, MAX_TEXT);
  assert.deepEqual(card.target, { 0: 5 });
  assert.deepEqual(card.done, { 0: "2026-12-31T10:00:00.000Z", 1: june.now.toISOString() });
  assert.deepEqual(card.steps, { 0: [{ id: 7, amount: 2, note: "ok", at: at(5) }] });
  assert.equal(card.evil, undefined);
  for (const junk of [null, 5, "x", [], {}, { text: 5, done: [], steps: null }]) assert.deepEqual(cleanCard(junk, 2027, june.now), emptyCard());
  assert.deepEqual(cleanCard(full(), 2027, june.now), full());
});
