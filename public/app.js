import {
  FIRST_YEAR, IDEAS, INKS, JOKER, MAX_NOTE, MAX_TARGET, MAX_TEXT, RuleError,
  cleanCard, emptyCard, phase, play, progress, seen, standing, suggestTarget, total,
} from "./game.js";

const root = document.getElementById("app");
const sheet = document.getElementById("sheet");
const toastEl = document.getElementById("toast");
const now = new Date();
const thisYear = Math.max(FIRST_YEAR, now.getFullYear());

// `player` is null until a card is saved. Until then everything stays on this
// device and nothing is sent to the server.
const state = { player: null, groups: [], groupId: null, year: thisYear, board: null, viewing: null, stamped: null };

// ---------- helpers ----------

function h(tag, props = {}, ...kids) {
  const el = tag === "svg" || tag === "line"
    ? document.createElementNS("http://www.w3.org/2000/svg", tag)
    : document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...kids.flat(9).filter((x) => x != null && x !== false));
  return el;
}

let regrouping = false;
async function api(method, path, data, as = state.player) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: { "X-Player": as?.id ?? "", ...(data && { "Content-Type": "application/json" }) },
      body: data ? JSON.stringify(data) : undefined,
    });
  } catch {
    throw new Error("No connection. Check your internet and try again.");
  }
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && state.player) disconnect();
  // Removed from the group, or it was deleted: carry on with what's left.
  // Not for savedElsewhere(), which asks for a player the page isn't showing.
  if (json.gone && as && as === state.player && !regrouping) {
    regrouping = true;
    try { await regroup(); } finally { regrouping = false; }
  }
  if (!res.ok) throw new Error(json.error ?? (res.status === 429 ? "Saved cards and groups are so busy today that they’re resting. Nothing is lost. Try again tomorrow." : "Something went wrong. Try again in a moment."));
  return json;
}

let toastTimer;
function toast(message) {
  toastEl.textContent = message;
  // Dialogs sit above everything, so the message has to move into an open one.
  (sheet.open ? sheet : document.body).append(toastEl);
  toastEl.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("on"), 4200);
}

// Runs an action from a button: blocks double taps, shows errors.
const act = (fn) => async (e) => {
  e?.preventDefault?.();
  const btn = e?.submitter ?? e?.currentTarget;
  if (btn?.disabled) return;
  if (btn) btn.disabled = true;
  try {
    await fn(e);
  } catch (err) {
    if (!(err instanceof RuleError)) console.warn(err);
    toast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
};

const when = (iso) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
const myId = () => state.player?.id ?? "me";
const player = (id) => state.board.players.find((p) => p.id === id);
const nameOf = (id) => (id === myId() ? "You" : player(id)?.name ?? "Someone");

function openSheet(...kids) {
  sheet.replaceChildren(
    h("button", { class: "close", type: "button", "aria-label": "Close", onclick: () => sheet.close() }, "×"),
    ...kids.filter(Boolean),
  );
  if (!sheet.open) sheet.showModal();
}
sheet.addEventListener("click", (e) => e.target === sheet && sheet.close());

// Browsers inside other apps often refuse to copy.
async function copy(url, message) {
  try {
    await navigator.clipboard.writeText(url);
    toast(message);
  } catch {
    sheet.querySelector(".link")?.select();
    toast("This browser won’t copy for you. Hold the link above to copy it.");
  }
}
async function share(url, text) {
  if (navigator.share && matchMedia("(pointer: coarse)").matches) {
    await navigator.share({ url, text }).catch((e) => e.name !== "AbortError" && copy(url, "Link copied. Paste it in a message."));
  } else {
    await copy(url, "Link copied. Paste it in a message.");
  }
}

// ---------- where the card lives ----------

// Browser storage can be switched off, so a copy in memory keeps the page usable.
let shelf = {};
function readShelf() {
  try { shelf = JSON.parse(localStorage.getItem("cards")) ?? {}; } catch { /* keep what's in memory */ }
  return shelf;
}
function writeShelf(cards) {
  shelf = cards;
  try {
    localStorage.setItem("cards", JSON.stringify(cards));
  } catch {
    toast("This browser won't store your card. Save it with a private link to keep it.");
  }
}
function clearShelf() {
  shelf = {};
  try { localStorage.removeItem("cards"); } catch { /* nothing stored */ }
}
const localCard = (year) => {
  const raw = readShelf()[year];
  return raw ? cleanCard(raw, year) : emptyCard();
};
function localBoard(year) {
  const card = localCard(year);
  return {
    year, phase: phase(year), group: null, prizes: {}, winners: {}, events: [],
    players: [{ id: "me", name: "", ink: INKS[0], ...card, ...standing(card.done) }],
  };
}

const inGroup = (path) => path + (state.groupId ? `?group=${state.groupId}` : "");

const hasSaved = () => /(^|; )saved=1/.test(document.cookie);

// Plays one action on your own card, here or on the server. Same rules either way.
const move = (action) => send(action).catch((err) => {
  load().catch(() => {}); // the latest card, behind whatever is open
  throw err;
});
async function send(action) {
  if (state.player) return api("POST", inGroup(`/card/${state.year}`), action);
  return oneTab(async () => {
    if (hasSaved()) {
      const open = await savedElsewhere(); // without a connection this stops here, and what you typed stays open
      if (open) {
        open();
        throw new Error("This card was saved in another tab. Here’s the saved one. Make your change again.");
      }
    }
    const { card, scored } = play(localCard(state.year), action, { year: state.year });
    writeShelf({ ...readShelf(), [state.year]: card });
    return { ...localBoard(state.year), scored };
  });
}

// Another tab saved this browser's card. Fetches all of it before anything on the page changes.
async function savedElsewhere() {
  const me = await api("GET", "/me");
  if (!me.player) return null;
  const groupId = pick(me.groups);
  let year, board;
  do { // again if another year was chosen meanwhile
    year = state.year;
    board = await api("GET", `/board/${year}${groupId ? `?group=${groupId}` : ""}`, undefined, me.player);
  } while (year !== state.year);
  return () => { connect(me, groupId, false); setBoard(board); }; // the group on this board, without changing which one opens next time
}

// Tabs take turns with the card in this browser, so none of them changes it while another is saving it.
async function oneTab(fn) {
  let ran = false;
  const once = () => { ran = true; return fn(); };
  try {
    return await navigator.locks.request("cards", once);
  } catch (err) {
    if (ran) throw err;
    return fn(); // no locks in this browser
  }
}

async function load() {
  setBoard(state.player ? await api("GET", inGroup(`/board/${state.year}`)) : localBoard(state.year));
}

const pick = (groups, wanted = remembered()) => (groups.find((g) => g.id === wanted) ?? groups[0])?.id ?? null;
function connect({ player: p, groups }, groupId, chosen = true) {
  if (p?.id !== state.player?.id) sheet.close(); // it was about another card
  state.player = p;
  state.groups = groups;
  state.groupId = pick(groups, groupId);
  state.viewing = null;
  state.board = null;
  if (chosen) remember();
}
function disconnect() {
  Object.assign(state, { player: null, groups: [], groupId: null, viewing: null, board: null });
  sheet.close();
  load();
}
function remembered() {
  try { return localStorage.getItem("group"); } catch { return null; }
}
function remember() {
  try { localStorage.setItem("group", state.groupId ?? ""); } catch { /* the first group opens instead */ }
}

// Saves the card, starts a group or joins one.
async function enter(data) {
  const me = state.player ? await api("POST", "/play", data) : await oneTab(async () => {
    const saved = await api("POST", "/play", { ...data, cards: readShelf() });
    clearShelf(); // it lives on the server now
    return saved;
  });
  connect(me, me.group);
  history.replaceState(null, "", "/");
  await load();
}

// ---------- arriving by link ----------

const door = (...kids) =>
  h("main", { class: "door" },
    h("div", { class: "balls", "aria-hidden": "true" },
      [..."BINGO"].map((l, i) => h("span", { class: "ball", "data-ink": INKS[i] }, h("b", {}, l)))),
    ...kids);

const goHome = async () => {
  history.replaceState(null, "", "/");
  await load();
};

const inkPicker = (chosen, taken = []) =>
  h("fieldset", {},
    h("legend", {}, "Your colour"),
    h("div", { class: "inks" }, INKS.map((ink) =>
      h("label", { "data-ink": ink, title: ink },
        h("input", { type: "radio", name: "ink", value: ink, checked: ink === chosen, "aria-label": `${ink}${taken.includes(ink) ? ", already used" : ""}` }),
        h("i", { class: `blot ${taken.includes(ink) ? "taken" : ""}` })))));
const nameField = () =>
  h("label", {}, "Your nickname",
    h("input", { name: "name", required: true, maxlength: 24, autocomplete: "off", value: state.player?.name ?? "" }));

async function arriveByInvite(code) {
  const group = await api("POST", "/join/check", { code });
  if (group.member) {
    state.groupId = group.id;
    remember();
    return goHome();
  }
  const known = Boolean(state.player?.name);
  const hasCard = state.player || Object.values(readShelf()).some((card) => card?.text?.some(Boolean));
  const ink = known ? state.player.ink : INKS.find((i) => !group.taken.includes(i)) ?? INKS[0];
  root.replaceChildren(door(
    h("h1", {}, `Join ${group.name}`),
    h("p", {}, group.full ? "This group is full." : `${group.size} ${group.size === 1 ? "person is" : "people are"} playing New Year’s bingo: 24 things to do in ${thisYear}, and a race to the first line.`),
    !group.full && h("form", { onsubmit: act((e) => enter({ ...Object.fromEntries(new FormData(e.target)), join: code })) },
      nameField(),
      inkPicker(ink, group.taken),
      h("button", { class: "big" }, "Join"),
      h("p", { class: "small" }, hasCard
        ? "The card you already have comes with you. Everyone in the group can see it, with its notes."
        : "No account, no email. Everyone in the group can see your card.")),
    h("button", { class: "text", onclick: act(goHome) }, group.full ? "Make my own card" : "Not now")));
}

async function arriveByPrivateLink(key) {
  const { name } = await api("POST", "/signin/check", { key });
  root.replaceChildren(door(
    h("h1", {}, name ? `Hi ${name}` : "Welcome back"),
    h("p", {}, "This private link opens a saved card. Whoever has it can change the card, so only continue if it’s yours."),
    state.player && h("p", {}, "It replaces the card that’s open on this device. That one stays saved, and its own private link still opens it."),
    h("button", { class: "big", onclick: act(async () => {
      await api("POST", "/signin", { key });
      connect(await api("GET", "/me"));
      await goHome();
    }) }, "Open my card here"),
    h("button", { class: "text", onclick: act(goHome) }, "Not now")));
}

// ---------- the board ----------

const INK_LINE = (line) => {
  const at = (p) => [(p % 5) + 0.5, Math.floor(p / 5) + 0.5];
  const [[x1, y1], [x2, y2]] = [at(line[0]), at(line[4])];
  const stretch = (a, b) => [a - (b - a) * 0.085, b + (b - a) * 0.085];
  const [ax, bx] = stretch(x1, x2);
  const [ay, by] = stretch(y1, y2);
  return h("line", { x1: ax, y1: ay, x2: bx, y2: by });
};

function ticket(p) {
  const mine = p.id === myId();
  const { lines } = progress(p.done);
  const filled = p.text.filter(Boolean).length;
  const over = state.board.phase === "over";
  const cells = p.text.map((text, pos) => {
    if (pos === JOKER)
      return h("div", { class: "cell done joker" }, h("i", { class: "blot" }), h("span", {}, "Free"));
    const done = Boolean(p.done[pos]);
    const sum = total(p.steps[pos]);
    const goal = p.target[pos];
    const updates = p.steps[pos]?.length ?? 0;
    const claps = p.cheers?.[pos]?.length ?? 0;
    const status = done ? (claps ? `👏 ${claps}` : "") : goal ? `${sum}/${goal}` : updates ? `${updates} ${updates === 1 ? "note" : "notes"}` : "";
    const size = text.length > 45 ? "s" : text.length > 22 ? "m" : "l";
    return h("button", {
      type: "button",
      class: `cell ${done ? "done" : ""} ${text ? "" : "empty"} ${state.stamped === pos && mine ? "stamp" : ""}`,
      "data-size": size, "data-pos": pos,
      style: `--turn:${(pos * 47) % 360}deg;--fill:${goal && !done ? Math.min(100, (sum / goal) * 100) : 0}%`,
      disabled: !text && (!mine || over),
      "aria-label": text ? `${text}${done ? `, crossed off${claps ? `, ${claps} ${claps === 1 ? "cheer" : "cheers"}` : ""}` : status ? `, ${status}` : ""}` : `Empty square ${pos + 1}`,
      onclick: () => openSquare(p.id, pos),
    }, done && h("i", { class: "blot" }), h("span", {}, text || (mine && !over ? "+" : "")),
      status && h("small", {}, status));
  });
  const started = p.count > 0 || Object.keys(p.steps).length > 0;
  const canShuffle = mine && !started && filled > 1 && !over;
  return h("section", { class: "ticket", "data-ink": p.ink, "aria-label": mine ? "Your card" : `${p.name}'s card` },
    h("header", {},
      h("h2", {}, mine ? "Your card" : `${p.name}’s card`),
      h("p", {}, h("b", {}, p.count), " of 24")),
    h("div", { class: "letters", "aria-hidden": "true" }, [..."BINGO"].map((l) => h("span", {}, l))),
    h("div", { class: "grid" }, cells,
      h("svg", { viewBox: "0 0 5 5", "aria-hidden": "true" }, lines.map(INK_LINE))),
    mine && !over && (filled < 24 || canShuffle) && h("footer", {},
      h("p", {}, !filled ? "Tap a square to start" : filled < 24 ? `${24 - filled} left to fill` : "Card full. Tap a square to change it."),
      h("div", { class: "row" },
        filled < 24 && h("button", { onclick: act(fillWithIdeas) }, filled ? "Fill the rest" : "Fill it with ideas"),
        canShuffle && h("button", { onclick: act(async () => setBoard(await move({ type: "shuffle" }))) }, "Shuffle"))));
}

async function fillWithIdeas() {
  const { text } = player(myId());
  const pool = IDEAS.filter((i) => !text.includes(i));
  const squares = [];
  text.forEach((t, pos) => {
    if (t || pos === JOKER) return;
    const [idea] = pool.splice(Math.floor(Math.random() * pool.length), 1);
    squares.push({ pos, text: idea });
  });
  setBoard(await move({ type: "write", squares, fill: true }));
}

const mini = (p) =>
  h("button", {
    class: "mini", type: "button", "data-ink": p.ink,
    "aria-pressed": String(p.id === state.viewing),
    onclick: () => { state.viewing = p.id; render(); scrollTo({ top: 0, behavior: "smooth" }); },
  },
    h("span", { class: "dots", "aria-hidden": "true" },
      p.text.map((t, i) => h("i", { class: i === JOKER || p.done[i] ? "on" : p.steps[i] ? "part" : t ? "set" : "" }))),
    h("span", { class: "who" }, h("b", {}, p.id === myId() ? "You" : p.name),
      h("small", {}, p.fullAt ? "Full card!" : p.bingoAt ? `Bingo · ${p.count}/24` : `${p.count}/24`)));

function prizes() {
  const { prizes: z, winners: w, group } = state.board;
  const row = (title, prize, id, key) =>
    h("div", { class: `prize ${id ? "won" : ""}`, "data-ink": id ? player(id).ink : null },
      h("h3", {}, title),
      h("p", {}, prize || "Prize to be decided"),
      h("small", {}, id ? `Won by ${id === myId() ? "you" : player(id).name}, ${when(player(id)[key])}` : "Still up for grabs"));
  return h("section", { class: "prizes", "aria-label": "Prizes" },
    row("First bingo", z.bingo, w.bingo, "bingoAt"),
    row("First full card", z.full, w.full, "fullAt"),
    group.organizer && h("button", { class: "text", onclick: editPrizes }, "Edit prizes"));
}

function story(e) {
  const text = {
    join: "joined the group", cross: `crossed off “${e.detail}”`, step: `made progress on ${e.detail}`, undo: `took back “${e.detail}”`,
    edit: `changed ${e.detail}`, bingo: "got a line. Bingo!", full: "crossed off the whole card!", prizes: "updated the prizes",
  }[e.kind];
  return h("li", { "data-ink": player(e.user)?.ink, class: `is-${e.kind}` }, h("i", { class: "blot" }),
    h("span", {}, h("b", {}, nameOf(e.user)), ` ${text} `, h("time", { datetime: e.at }, when(e.at))));
}

const invitePanel = () =>
  h("section", { class: "panel" },
    h("h2", {}, "Make it a race"),
    h("p", {}, "Start a private group and send the link to your family or friends. You see each other’s cards, and the first bingo wins a prize you pick. Two people is enough."),
    h("button", { class: "solid", onclick: startGroup }, "Start a group"));

const keepPanel = () =>
  h("section", { class: "panel" },
    h("h2", {}, state.player ? "Your card is saved" : "Keep it all year"),
    h("p", {}, state.player ? "Your private link opens it on any device. Keep it somewhere safe, because there’s no other way back in."
      : "Your card is only in this browser. Some browsers, Safari included, clear it after a week without a visit. Save it to get a private link that opens it on any device."),
    h("button", { onclick: act(state.player ? openPrivateLink : async () => { await enter({}); await openPrivateLink(); }) },
      state.player ? "Show my private link" : "Save my card"));

function render() {
  const b = state.board;
  const me = player(myId());
  const p = player(state.viewing) ?? me;
  state.viewing = p.id;
  const blank = !b.group && !me.text.some(Boolean);
  const focused = document.activeElement?.dataset?.pos;
  const years = [];
  for (let y = now.getMonth() === 11 && now.getFullYear() === thisYear ? thisYear + 1 : thisYear; y >= FIRST_YEAR; y--) years.push(y);
  root.replaceChildren(
    h("header", { class: "top" },
      h(blank ? "p" : "h1", { class: "brand" }, b.group?.name ?? "Happy New Square"),
      years.length > 1 && h("select", { "aria-label": "Year", onchange: act(async (e) => { state.year = Number(e.target.value); await load(); }) },
        years.map((y) => h("option", { value: y, selected: y === state.year }, y))),
      h("button", { onclick: openMenu }, b.group ? "Group" : "Menu")),
    b.phase !== "open" ? h("p", { class: "notice" }, b.phase === "upcoming"
      ? `Fill in your card now. Crossing off starts on 1 January ${b.year}.` : `The ${b.year} game is over. Cards are kept as they were.`) : "",
    h("main", { class: "table" },
      blank && h("div", { class: "intro" },
        h("h1", {}, `Your ${b.year} bingo card`),
        h("p", {}, "Write 24 things you want to do this year. Cross them off as they happen. Five in a row is a bingo.")),
      ticket(p),
      h("aside", {},
        b.group ? [
          prizes(),
          h("section", { class: "race", "aria-label": "Everyone's cards" }, b.players.map(mini)),
          b.players.length === 1 && b.group.organizer && h("section", { class: "panel" },
            h("h2", {}, "Nobody else yet"),
            h("p", {}, "Send the invite link to start the race."),
            h("button", { class: "solid", onclick: act(openInvite) }, "Invite people")),
          keepPanel(),
          b.events.length > 0 && h("section", { class: "feed" }, h("h2", {}, "Lately"), h("ul", {}, b.events.map(story))),
        ] : [!blank && keepPanel(), invitePanel()])),
    h("footer", { class: "about" },
      h("p", {}, "Inspired by ", h("a", { href: "https://www.youtube.com/shorts/cy5NJ4cNy1M", rel: "noopener" }, "a YouTube short by magnify"),
        ". This is an independent project, not made or endorsed by the channel."),
      h("p", {}, "Free, no ads, no tracking. ", h("a", { href: "/privacy" }, "Privacy"), " · ",
        h("a", { href: "https://github.com/youssef3698/happy-new-square", rel: "noopener" }, "Source code"))));
  if (focused && !sheet.open) root.querySelector(`[data-pos="${focused}"]`)?.focus({ preventScroll: true });
}

function setBoard(board) {
  // Announce what other people did since the last look.
  const old = state.board;
  if (old?.group && old.group.id === board.group?.id && old.year === board.year && old.events.length) {
    const news = board.events.find((e) => e.at > old.events[0].at && e.user !== myId() && ["bingo", "full"].includes(e.kind));
    const p = news && board.players.find((x) => x.id === news.user);
    if (p) {
      toast(news.kind === "full" ? `${p.name} crossed off the whole card!` : `Bingo! ${p.name} got a line.`);
      celebrate(p.ink);
    }
  }
  state.board = board;
  render();
  state.stamped = null;
}

// ---------- one square ----------

function openSquare(id, pos) {
  const p = player(id);
  const mine = id === myId();
  const open = state.board.phase === "open";
  if (mine && !p.done[pos] && state.board.phase !== "over" && (!p.text[pos] || !open)) return editSquare(pos);

  const was = seen(p, pos);
  const doneAt = p.done[pos];
  const goal = p.target[pos];
  const steps = p.steps[pos] ?? [];
  const sum = total(steps);
  const live = mine && open;
  const reached = goal && sum >= goal;
  const fans = p.cheers?.[pos] ?? [];
  const cheered = fans.includes(myId());
  const crossOff = (cls) => h("button", { class: cls, "data-ink": p.ink, onclick: act(() => mark(pos, true, was)) }, "Cross it off");

  openSheet(
    !mine && h("p", { class: "kicker" }, `${p.name}’s square`),
    h("h2", { id: "sheet-title" }, p.text[pos]),
    goal && h("div", { class: "meter", "data-ink": p.ink },
      h("p", {}, h("b", {}, sum), ` of ${goal}`),
      h("progress", { max: goal, value: Math.min(sum, goal), "aria-label": "Progress" })),
    doneAt ? h("p", {}, `Crossed off ${when(doneAt)}.`) : !live && !goal && !steps.length && h("p", {}, "Not crossed off yet."),
    fans.length > 0 && h("p", {}, `👏 Cheered by ${fans.map((f) => (f === myId() ? "you" : nameOf(f))).join(", ")}`),
    doneAt && !mine && h("button", { class: cheered ? "text" : "solid", onclick: act(async () => {
      setBoard(await api("POST", inGroup(`/cheers/${state.year}`), { player: id, pos, on: !cheered }));
      openSquare(id, pos);
    }) }, cheered ? "Take back your cheer" : "👏 Cheer"),
    live && !doneAt && (reached || !goal) && crossOff("big"),
    live && !doneAt && !reached && h("form", { class: "log", onsubmit: act(async (e) => {
      setBoard(await move({ type: "step", pos, was, ...Object.fromEntries(new FormData(e.target)) }));
      openSquare(myId(), pos);
    }) },
      goal && h("label", {}, "Add", h("input", { name: "amount", type: "number", inputmode: "numeric", min: 1, max: MAX_TARGET, step: 1, value: 1, required: true })),
      h("label", {}, goal ? "Note (optional)" : "How is it going?", h("input", { name: "note", maxlength: MAX_NOTE, required: !goal, autocomplete: "off", enterkeyhint: "done" })),
      h("button", { class: goal ? "solid" : "" }, goal ? "Log progress" : "Add a note")),
    steps.length > 0 && h("ul", { class: "steps", "aria-label": "Updates" }, [...steps].reverse().map((s) =>
      h("li", {},
        h("time", { datetime: s.at }, when(s.at)),
        h("span", {}, s.amount > 0 && h("b", {}, `+${s.amount} `), s.note),
        live && !doneAt && h("button", { class: "text", "aria-label": `Remove update from ${when(s.at)}`, onclick: act(async () => {
          setBoard(await move({ type: "unstep", pos, id: s.id, was }));
          openSquare(myId(), pos);
        }) }, "Remove")))),
    live && h("div", { class: "row" },
      doneAt ? h("button", { onclick: act(() => mark(pos, false, was)) }, "Undo, not done yet")
        : [h("button", { class: "text", onclick: () => editSquare(pos) }, goal ? "Edit square" : "Edit or set a goal"),
          goal && !reached && crossOff("text")]));
}

function editSquare(pos) {
  const mine = () => player(myId());
  const text = mine().text[pos];
  const goal = mine().target[pos] ?? "";
  const was = seen(mine(), pos);
  const input = h("textarea", { name: "text", rows: 3, maxlength: MAX_TEXT, value: text, "aria-labelledby": "sheet-title", placeholder: "Something you’d be proud to cross off", enterkeyhint: "done" });
  const target = h("input", { name: "target", type: "number", inputmode: "numeric", min: 2, max: MAX_TARGET, step: 1, value: goal, placeholder: "No goal" });
  const hint = h("button", { type: "button", onclick: () => { target.value = suggestTarget(input.value); offer(); } });
  const offer = () => {
    const n = suggestTarget(input.value);
    hint.hidden = !n || Boolean(target.value);
    hint.textContent = `Use ${n}`;
  };
  const nextEmpty = () => {
    const t = mine().text;
    return [...Array(24).keys()].map((i) => (pos + 1 + i) % 25).find((i) => i !== JOKER && i !== pos && !t[i]);
  };
  const form = h("form", { onsubmit: act(async () => {
    if (input.value.trim() !== text || target.value !== String(goal))
      setBoard(await move({ type: "write", squares: [{ pos, text: input.value, target: target.value, was }] }));
    const next = text || !input.value.trim() ? undefined : nextEmpty();
    next === undefined ? sheet.close() : editSquare(next);
  }) },
    input,
    h("button", { type: "button", class: "idea", onclick: () => {
      const used = new Set(mine().text);
      const pool = IDEAS.filter((i) => !used.has(i) && i !== input.value);
      input.value = pool[Math.floor(Math.random() * pool.length)];
      target.value = "";
      offer();
    } }, "Give me an idea"),
    h("div", { class: "goal" },
      h("label", {}, "Count up to (optional)", target), hint),
    h("button", { class: "solid" }, text || nextEmpty() === undefined ? "Save" : "Save and next"));
  input.addEventListener("input", offer);
  target.addEventListener("input", offer);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  offer();
  openSheet(h("h2", { id: "sheet-title" }, text ? "Edit square" : "I want to…"), form);
  if (!text) input.focus();
}

async function mark(pos, done, was) {
  const hadLine = progress(player(myId()).done).lines.length > 0;
  const board = await move({ type: "mark", pos, done, was });
  sheet.close();
  state.stamped = done ? pos : null;
  setBoard(board);
  if (!board.scored) return;
  const me = player(myId());
  const full = board.scored === "full";
  const first = board.group && board.winners[full ? "full" : "bingo"] === me.id && (full || !hadLine);
  const prize = board.prizes[full ? "full" : "bingo"];
  setTimeout(() => {
    celebrate(me.ink);
    openSheet(
      h("h2", { id: "sheet-title", class: "shout" }, full ? "Full card!" : "Bingo!"),
      h("p", {}, first ? `You’re the first in the group.${prize ? ` You win: ${prize}` : ""}`
        : full ? "All 24. What a year." : !hadLine ? "That’s your first line." : "Another line done."),
      h("button", { class: "solid", onclick: () => sheet.close() }, "Back to my card"));
  }, 650);
}

function celebrate(ink) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const rain = h("div", { class: "rain", popover: "manual", "aria-hidden": "true" },
    Array.from({ length: 34 }, (_, i) =>
      h("span", { class: "ball", "data-ink": i % 2 ? ink : INKS[i % INKS.length],
        style: `left:${Math.random() * 100}%;--s:${34 + Math.random() * 44}px;--d:${Math.random() * 1.1}s;--r:${Math.random() * 900 - 450}deg` },
        h("b", {}, 1 + Math.floor(Math.random() * 75)))));
  document.body.append(rain);
  setTimeout(() => rain.showPopover?.(), 0); // above the dialog
  setTimeout(() => rain.remove(), 4500);
}

// ---------- groups and your data ----------

function startGroup() {
  openSheet(
    h("h2", { id: "sheet-title" }, "Start a group"),
    h("form", { onsubmit: act(async (e) => {
      await enter(Object.fromEntries(new FormData(e.target)));
      await openInvite();
    }) },
      h("label", {}, "Group name", h("input", { name: "start", required: true, maxlength: 40, autocomplete: "off", placeholder: "The Friday crew" })),
      nameField(),
      inkPicker(state.player?.ink ?? INKS[0]),
      h("button", { class: "solid" }, "Start"),
      h("p", { class: "small" }, "No account, no email. Only people with the invite link can join, and everyone in the group sees your card and its notes.")));
}

const linkBox = (url) => h("input", { class: "link", readonly: true, value: url, "aria-label": "Link", onfocus: (e) => e.target.select() });

async function openInvite() {
  const { id, name } = state.board.group;
  const show = ({ url }) => openSheet(
    h("h2", { id: "sheet-title" }, "Invite people"),
    h("p", {}, "Anyone with this link can join and see every card in the group, so send it only to people you know."),
    linkBox(url),
    h("button", { class: "solid", onclick: act(() => share(url, `Join ${name} for New Year's bingo`)) }, "Share the invite link"),
    h("button", { class: "text", onclick: act(async () => {
      show(await api("POST", `/groups/${id}/invite`));
      toast("New link made. The old one no longer works.");
    }) }, "Replace the link"));
  show(await api("GET", `/groups/${id}/invite`));
}

async function openPrivateLink() {
  const show = ({ url }) => openSheet(
    h("h2", { id: "sheet-title" }, "Your private link"),
    h("p", {}, "It opens your card on any phone or computer. Send it to yourself or save it in your notes. Don’t share it: whoever has it can change your card."),
    linkBox(url),
    h("button", { class: "solid", onclick: act(async () => {
      await copy(url, "Private link copied. Keep it somewhere safe.");
    }) }, "Copy my private link"),
    h("button", { class: "text", onclick: act(async () => {
      if (!confirm("Make a new private link? The old one stops working, and other devices are signed out.")) return;
      show(await api("POST", "/me/link"));
    }) }, "Replace the link"));
  show(await api("GET", "/me/link"));
}

function editPrizes() {
  const { prizes: { bingo, full }, group } = state.board;
  openSheet(
    h("h2", { id: "sheet-title" }, `Prizes for ${state.year}`),
    h("form", { onsubmit: act(async (e) => {
      setBoard(await api("PUT", `/groups/${group.id}/prizes/${state.year}`, Object.fromEntries(new FormData(e.target))));
      sheet.close();
    }) },
      h("label", {}, "First bingo", h("input", { name: "bingo", value: bingo, maxlength: 80, placeholder: "Picks the restaurant" })),
      h("label", {}, "First full card", h("input", { name: "full", value: full, maxlength: 80, placeholder: "Picks the next trip" })),
      h("button", { class: "solid" }, "Save prizes")));
}

function editMe() {
  openSheet(
    h("h2", { id: "sheet-title" }, "Nickname and colour"),
    h("form", { onsubmit: act(async (e) => {
      connect(await api("POST", "/play", Object.fromEntries(new FormData(e.target))), state.groupId);
      await load();
      sheet.close();
    }) }, nameField(), inkPicker(state.player.ink), h("button", { class: "solid" }, "Save")));
}

// Back to whatever groups are left.
async function regroup() {
  connect(await api("GET", "/me"));
  await load();
  sheet.close();
}

function openMenu() {
  const { group, players } = state.board;
  const others = state.groups.filter((g) => g.id !== group?.id);
  const leave = act(async () => {
    if (!confirm(players.length > 1 ? `Leave ${group.name}? You keep your card.` : `Leave ${group.name}? You're the last one, so the group is deleted. You keep your card.`)) return;
    await api("DELETE", `/groups/${group.id}/members/${myId()}`);
    await regroup();
  });
  openSheet(
    h("h2", { id: "sheet-title" }, group ? group.name : "Menu"),
    group?.organizer && h("button", { class: "solid", onclick: act(openInvite) }, "Invite people"),
    group && h("ul", { class: "people" }, players.map((p) =>
      h("li", { "data-ink": p.ink }, h("i", { class: "blot" }), h("b", {}, p.name),
        p.id === myId() ? h("span", { class: "small" }, "You")
          : group.organizer && h("button", { class: "text", "aria-label": `Remove ${p.name}`, onclick: act(async () => {
            if (!confirm(`Remove ${p.name} from the group? The invite link is replaced too, so they can't rejoin with it.`)) return;
            await api("DELETE", `/groups/${group.id}/members/${p.id}`);
            await load();
            openMenu();
          }) }, "Remove")))),
    others.length > 0 && h("div", {}, h("h3", {}, group ? "Your other groups" : "Your groups"), others.map((g) =>
      h("button", { class: "text", onclick: act(async () => {
        connect({ player: state.player, groups: state.groups }, g.id);
        await load();
        sheet.close();
      }) }, g.name))),
    h("div", { class: "menu" },
      state.player && h("button", { onclick: act(openPrivateLink) }, "My private link"),
      h("button", { onclick: startGroup }, group ? "Start another group" : "Start a group"),
      state.player?.name && h("button", { onclick: editMe }, "Change nickname or colour"),
      group && h("button", { onclick: leave }, "Leave this group"),
      group?.organizer && players.length > 1 && h("button", { onclick: act(async () => {
        if (!confirm(`Delete ${group.name} for everyone? People keep their own cards.`)) return;
        await api("DELETE", `/groups/${group.id}`);
        await regroup();
      }) }, "Delete this group"),
      state.player && h("button", { onclick: act(async () => {
        if (!confirm("Sign out on this device? You need your private link to get back to your card.")) return;
        await api("POST", "/signout");
        disconnect();
      }) }, "Sign out"),
      h("button", { class: "danger", onclick: act(async () => {
        if (!confirm(state.player ? "Delete your card, notes and nickname from every group and every year? This can't be undone."
          : "Delete the card on this device? This can't be undone.")) return;
        if (state.player) await api("DELETE", "/me"); // a separate card kept only in this browser stays
        else clearShelf();
        disconnect();
        toast("Deleted.");
      }) }, state.player ? "Delete all my data" : "Delete my card")));
}

// ---------- start ----------

// Look for news while someone is actually looking, but never redraw under an open sheet.
let touched = Date.now();
for (const type of ["pointerdown", "keydown", "scroll"]) addEventListener(type, () => { touched = Date.now(); }, { passive: true });
async function refresh() {
  if (!state.groupId || !state.board || document.hidden || sheet.open || location.hash || Date.now() - touched > 5 * 60e3) return;
  const { year, groupId } = state;
  const board = await api("GET", inGroup(`/board/${year}`)).catch(() => null);
  if (board && !sheet.open && state.year === year && state.groupId === groupId && JSON.stringify(board) !== JSON.stringify(state.board)) setBoard(board);
}
setInterval(refresh, 120000);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  touched = Date.now();
  refresh();
});
// The same card in another tab
addEventListener("storage", async (e) => {
  if (e.key !== "cards" || state.player || sheet.open || !state.board) return;
  if (!hasSaved()) return load();
  const open = await savedElsewhere().catch(() => null);
  if (open && !sheet.open && !state.player) open(); // otherwise the next change finds out, see send()
});

const NOBODY = { player: null, groups: [], groupId: null };
async function start() {
  const link = new URLSearchParams(location.hash.slice(1));
  try {
    if (hasSaved()) {
      const me = await api("GET", "/me");
      if (me.player) connect(me);
      else Object.assign(state, NOBODY);
    } else Object.assign(state, NOBODY);
    if (link.get("join")) return await arriveByInvite(link.get("join"));
    if (link.get("me")) return await arriveByPrivateLink(link.get("me"));
    await load();
  } catch (e) {
    root.replaceChildren(door(h("h1", {}, "Happy New Square"), h("p", {}, e.message),
      h("button", { class: "big", onclick: () => location.reload() }, "Try again"),
      link.size > 0 && h("button", { class: "text", onclick: act(goHome) }, "Go to my card")));
  }
}
addEventListener("hashchange", () => { sheet.close(); start(); });
await start();
