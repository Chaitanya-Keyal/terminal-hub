// The terminal hub page. Wide screens: a session list on the left and up to four terminals side
// by side. Phones: a home screen with the list, then one terminal with a top bar and key bar.
// Every terminal is its own connection to ttyd (term.js); the last few hidden ones stay
// connected, so switching back is instant. The list comes from /assets/sessions.json.
import { icon, hasIcon, PLACE_ICONS } from './icons.js';
import { TermView, MAC, runHub } from './term.js';
import { keyBar } from './keys.js';

const WIDE = matchMedia('(min-width: 900px)');
const TOUCH = matchMedia('(pointer: coarse)');
const POLL_MS = 30000;  // a safety net: the list arrives by the event stream (/assets/events)
const MAX_PANES = 4;
const KEEP_HIDDEN = { wide: 4, narrow: 1 };  // hidden terminals that stay connected
const NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,31}$/;  // as terminal-hub's: no leading - (a tmux option)
const APP = document.title;
const STATUS = { working: 'Working', waiting: 'Needs you', done: 'Done' };
// The status page's target. It isn't a session of the list (no place): terminal-hub --status shows
// its commands, set by statusForm, and they stop once no page has it open.
const STATUS_PAGE = ':Status';

/** @typedef {{name: string, windows: number, attached: number, status: '' | 'working' | 'waiting' | 'done', statusAt: number, prefix?: string, category?: string, path?: string, cwd?: string, was?: string[], agent?: string, id?: string, starting?: boolean}} Session */
/** @typedef {{key: string, label: string, colour: string, icon?: string, state: 'ok' | 'locked' | 'unreachable' | 'pending', sessions: Session[]}} Place */
/** @typedef {{key: string, label: string, icon?: string, editable?: boolean}} Category */
/** @typedef {{p: Place, s: Session}} Item */
/** @typedef {{id: string, key: string, label: string, category: Category | null, place: Place | null, items: Item[]}} Group */

const store = {
  get(key, fallback) {
    try { const v = localStorage.getItem('hub.' + key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
  },
  set(key, value) { try { localStorage.setItem('hub.' + key, JSON.stringify(value)); } catch {} },
};

const S = {
  places: /** @type {Place[] | null} */ (null),
  categories: /** @type {Category[]} */ ([]),
  /** @type {Record<string, string[]>} each group's session order ("KEY:NAME"s), as you dragged it */
  orders: {},
  /** @type {string[]} the status page's commands (none: there's no such page) */
  status: [],
  /** @type {Set<string>} collapsed groups: "c:KEY" (a category) or "p:KEY" (a place) */
  collapsed: new Set(store.get('collapsed', [])),
  /** @type {string[]} targets ("KEY:NAME") in the panes, on wide screens */
  panes: store.get('panes', []).filter(t => typeof t === 'string' && t.includes(':')).slice(0, MAX_PANES),
  focus: store.get('focus', 0),
  current: /** @type {string | null} */ (null),  // phones: the open session, or null for the home screen
  sidebar: store.get('sidebar', true),
  fontSize: store.get('fontSize', 15),
  /** notifications on (and allowed by the browser) */
  notify: store.get('notify', false) && typeof Notification === 'function' && Notification.permission === 'granted',
  /** @type {string[]} most recent first */
  recent: store.get('recent', []),
  /** @type {Record<string, number>} target → when you last had it on screen (for "done" dots) */
  seen: store.get('seen', {}),
  creating: /** @type {string | null} */ (null),  // the group (p:KEY or c:KEY) whose new-session field is open
  filter: '',
  ctrl: false,
  compose: false,               // phones: the typing box above the key bar is open
  ready: false,                 // the first list has arrived
  /** @type {Set<string>} targets you opened yourself: safe to connect before the list */
  trusted: new Set(),
};
/** @type {Map<string, TermView>} the live terminals */
const views = new Map();
/** @type {Map<string, string>} target → a command to type into it as it's created ("! command") */
const runs = new Map();
/** @type {HTMLFormElement | null} */ let createEl = null;
// A new session's folder and category, from a category's "+" (terminal-hub --in, --into): kept
// until its terminal first connects (starts), and until the list has it (startCats).
/** @type {Map<string, {dir: string, category: string}>} */ const starts = new Map();
/** @type {Map<string, string>} */ const startCats = new Map();
/** @type {{close(): void} | null} */ let modal = null;
/** @type {HTMLElement | null} */ let sheet = null, help = null, menu = null;
/** @type {Element | {x: number, y: number} | null} */ let menuAnchor = null;  // what opened the menu
/** @type {string | null} */ let pendingArg = null;

const wide = () => WIDE.matches;
const keyOf = t => t.slice(0, t.indexOf(':'));
const nameOf = t => t.slice(t.indexOf(':') + 1);
const placeOf = t => S.places?.find(p => p.key === keyOf(t));
const sessionOf = t => placeOf(t)?.sessions.find(s => s.name === nameOf(t));
const exists = t => (t === STATUS_PAGE ? S.status.length > 0 : !!sessionOf(t));
// The hub only attaches to names it can pass safely through every shell on the way; tmux allows
// others (spaces, say), and those sessions are listed but not opened.
const openable = t => NAME_RE.test(nameOf(t));
const visible = () => (wide() ? S.panes : S.current ? [S.current] : []);
const focused = () => (wide() ? S.panes[S.focus] ?? null : S.current);
const focusedView = () => { const f = focused(); return f ? views.get(f) : undefined; };
const allTargets = () => [STATUS_PAGE, ...groups().flatMap(g => g.items.map(({ p, s }) => `${p.key}:${s.name}`))].filter(t => exists(t) && openable(t));
const lastTarget = () => S.recent.find(t => t !== focused() && exists(t));
const colourOf = t => placeOf(t)?.colour ?? (t === STATUS_PAGE ? 'var(--accent)' : 'var(--muted)');
const labelOf = t => placeOf(t)?.label ?? keyOf(t);
const now = () => Math.floor(Date.now() / 1000);

// h('div', {class, onclick, …}, ...children): a tiny element builder.
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.includes('-') || !(k in el)) el.setAttribute(k, v);
    else el[k] = v;
  }
  el.append(...kids.flat(Infinity).filter(c => c != null && c !== false && c !== ''));
  return el;
}
const iconBtn = (name, title, onclick, cls = '') =>
  h('button', { type: 'button', class: `icon-btn ${cls}`, title, 'aria-label': title, onclick }, icon(name));
const kbd = (...k) => h('kbd', {}, ...k);
const brand = () => h('div', { class: 'brand' }, icon('square-terminal'), h('span', {}, APP));

// ---- skeleton ----------------------------------------------------------------------------
const ui = {
  bell: h('button', { type: 'button', class: 'icon-btn', onclick: () => setNotify(!S.notify) }),
  side: h('aside', { id: 'sidebar' }), rail: h('aside', { id: 'rail' }),
  top: h('header', { id: 'topbar' }), home: h('section', { id: 'home' }),
  empty: h('section', { id: 'empty' }), panes: h('div', { id: 'panes' }),
  keys: h('nav', { id: 'keybar', 'aria-label': 'Keys' }), park: h('div', { id: 'parking' }),
  compose: h('form', { id: 'compose', autocomplete: 'off' }),
  toast: h('div', { id: 'toast', role: 'status' }),
  sideList: h('div', { class: 'list', role: 'list' }), homeList: h('div', { class: 'list', role: 'list' }),
  cont: h('div', { class: 'cont-slot' }),
  addStatus: iconBtn('chart-line', 'Add a status page', e => statusForm(e.currentTarget)),
};
ui.main = h('main', { id: 'main' }, ui.top, ui.home, ui.empty, ui.panes, ui.compose, ui.keys);
document.body.append(h('div', { id: 'app' }, ui.side, ui.rail, ui.main, ui.park), ui.toast);

function searchBox() {
  const input = h('input', {
    type: 'search', placeholder: 'Filter sessions', autocomplete: 'off', spellcheck: false,
    'aria-label': 'Filter sessions', enterKeyHint: 'go',
    oninput: () => { S.filter = input.value; renderLists(); },
    onkeydown: e => {
      if (e.key === 'Escape') { input.value = S.filter = ''; renderLists(); input.blur(); focusTerm(); }
      if (e.key === 'Enter') {
        /** @type {HTMLElement | null} */ (document.querySelector(`#${wide() ? 'sidebar' : 'home'} .row-main`))?.click();
      }
    },
  });
  return { el: h('label', { class: 'search' }, icon('search'), input), input };
}
const sideSearch = searchBox(), homeSearch = searchBox();

ui.side.append(
  h('div', { class: 'side-head' }, brand(), iconBtn('panel-left', 'Hide the list', () => setSidebar(false))),
  sideSearch.el, ui.sideList,
  h('div', { class: 'side-foot' },
    iconBtn('a-arrow-down', 'Smaller text', () => setFont(S.fontSize - 1)),
    iconBtn('a-arrow-up', 'Larger text', () => setFont(S.fontSize + 1)),
    h('span', { class: 'grow' }),
    ui.addStatus,
    ui.bell,
    iconBtn('keyboard', 'Keyboard shortcuts', toggleHelp, 'help-toggle')),
);
ui.rail.append(iconBtn('panel-left', 'Show the list', () => setSidebar(true)));
ui.home.append(
  h('div', { class: 'home-head' }, brand(), iconBtn('settings', 'Settings', openSettings)),
  homeSearch.el, ui.cont, ui.homeList,
);

const bar = keyBar(ui.keys, {
  view: focusedView,
  ctrl: { get: () => S.ctrl, set: on => { S.ctrl = on; bar.setCtrl(on); } },
  compose: () => setCompose(!S.compose),
});

// The typing box (phones): a plain text field, so the keyboard's autocorrect and suggestions work
// as in any app. Typing straight into the terminal can't take them: a picked suggestion arrives
// as edits that come out as stray characters. Its text goes in where the cursor is, as if typed
// (the keyboard's Enter does that); the buttons beside it add a new line (Alt+Enter, which Claude
// Code reads as one) or press Enter, after typing what's in the box.
const composeInput = h('input', {
  type: 'text', placeholder: 'Type here, then Enter to put it in', enterKeyHint: 'done', autocapitalize: 'off',
  'aria-label': 'Text to type into the session',
});
/** @param {string} [key] */
const typeIn = key => {
  focusedView()?.typeText(composeInput.value, key);
  composeInput.value = '';
  composeInput.focus();
};
/** @param {string} name @param {string} title @param {string} key */
const composeKey = (name, title, key) => {
  const b = h('button', { type: 'button', title, 'aria-label': title, onclick: () => typeIn(key) }, icon(name));
  b.addEventListener('mousedown', e => e.preventDefault());  // keep the keyboard up
  return b;
};
ui.compose.append(composeInput,
  composeKey('wrap-text', 'New line (Alt+Enter)', '\x1b\r'),
  composeKey('corner-down-left', 'Enter', '\r'));
ui.compose.addEventListener('submit', e => { e.preventDefault(); typeIn(); });
/** @param {boolean} on */
function setCompose(on) {
  S.compose = on;
  document.body.classList.toggle('composing', on);
  bar.setCompose(on);
  if (on) composeInput.focus(); else focusTerm();
}

// ---- the session list ----------------------------------------------------------------------
// The list's groups, in order: the categories that have sessions, then every place with its
// sessions that aren't in one.
/** @returns {Group[]} */
function groups() {
  const places = S.places ?? [];
  /** @type {Map<string, Item[]>} */
  const byCategory = new Map(S.categories.map(c => [c.key, []]));
  /** @type {Map<string, Item[]>} */
  const byPlace = new Map(places.map(p => [p.key, []]));
  for (const p of places) {
    for (const s of p.sessions) ((s.category && byCategory.get(s.category)) || byPlace.get(p.key))?.push({ p, s });
  }
  const items = (map, key) => map.get(key) ?? [];
  return [
    ...S.categories.filter(c => items(byCategory, c.key).length)
      .map(c => ({ id: `c:${c.key}`, key: c.key, label: c.label, category: c, place: null, items: inOrder(`c:${c.key}`, items(byCategory, c.key)) })),
    ...places.map(p => ({ id: `p:${p.key}`, key: p.key, label: p.label, category: null, place: p, items: inOrder(`p:${p.key}`, items(byPlace, p.key)) })),
  ];
}

// A group's items in the order you dragged them into; ones not in it (new sessions) come after,
// in tmux's order (by name).
/** @param {string} id @param {Item[]} items */
function inOrder(id, items) {
  const order = S.orders[id];
  if (!order?.length) return items;
  const at = new Map(order.map((t, i) => [t, i]));
  return items.map((it, i) => ({ it, rank: at.get(`${it.p.key}:${it.s.name}`) ?? order.length + i }))
    .sort((a, b) => a.rank - b.rank).map(x => x.it);
}

function placeItems() {
  if (!S.places) return [h('div', { class: 'note' }, 'Loading…')];
  if (!S.places.length) return [h('div', { class: 'note' }, 'No places in the config.')];
  const q = S.filter.trim().toLowerCase();
  const out = [];
  if (S.status.length && 'status'.includes(q)) out.push(statusRow());
  for (const g of groups()) {
    const hit = !q || g.label.toLowerCase().includes(q) || g.key.toLowerCase().includes(q);
    const items = hit ? g.items : g.items.filter(({ s }) => s.name.toLowerCase().includes(q));
    if (!hit && !items.length) continue;
    const shut = !q && S.collapsed.has(g.id);
    const p = g.place;
    if (!p) {
      const c = /** @type {Category} */ (g.category);
      out.push(h('section', {
        class: 'group category',
        oncontextmenu: e => {  // on the header; a row has its own menu
          if (!wide() || !c.editable || !/** @type {Element} */ (e.target).closest('.group-head')) return;
          e.preventDefault();
          categoryMenu(c, { x: e.clientX, y: e.clientY });
        },
      },
        groupHead(g, items, h('span', { class: 'cat-mark' }, mark(c.icon) ?? icon('tag')), [
          c.editable ? iconBtn('ellipsis', `More for ${c.label}`, e => categoryMenu(c, e.currentTarget), 'group-more') : null,
          categoryAdd(c, g.items)]),
        !shut && S.creating === g.id && createEl,
        !shut && items.map(({ p, s }) => sessionRow(p, s, true))));
      continue;
    }
    out.push(h('section', { class: 'group place', style: `--c:${p.colour}` },
      groupHead(g, items, placeMark(p), placeTail(p)),
      !shut && S.creating === g.id && createEl,
      !shut && items.map(({ s }) => sessionRow(p, s, false)),
      !shut && p.state === 'ok' && !p.sessions.length && S.creating !== g.id && h('div', { class: 'note small' }, 'No sessions')));
  }
  if (!out.length) out.push(h('div', { class: 'note' }, `Nothing matches “${S.filter.trim()}”`));
  return out;
}

// A group's header: a button that collapses it (showing its count, and the most urgent status in
// it), then TAIL (a place's + or state).
function groupHead(g, items, markEl, tail) {
  const shut = !S.filter.trim() && S.collapsed.has(g.id);
  const urgent = shut && ['waiting', 'working', 'done'].find(st => items.some(({ p, s }) => statusOf(`${p.key}:${s.name}`, s) === st));
  return h('div', { class: 'group-head' },
    h('button', {
      type: 'button', class: 'group-toggle', 'aria-expanded': String(!shut), 'data-k': g.id,
      title: `${shut ? 'Show' : 'Hide'} ${g.label}`, onclick: () => toggleGroup(g.id),
    }, icon('chevron-right'), markEl, h('span', { class: 'group-name' }, g.label),
    shut && items.length > 0 && h('span', { class: 'group-count' }, String(items.length)),
    urgent && h('span', { class: `st st-${urgent}`, 'aria-label': STATUS[urgent] })),
    tail);
}

function placeTail(p) {
  if (p.state === 'locked') return h('button', { type: 'button', class: 'chip', onclick: () => unlock(p) }, icon('lock'), 'Unlock');
  if (p.state === 'unreachable') {
    return h('button', { type: 'button', class: 'chip quiet', title: 'Try again', onclick: () => load(p.key) }, icon('rotate-cw'), 'Unreachable');
  }
  if (p.state === 'pending') return h('span', { class: 'chip quiet', title: 'Listing its sessions' }, spinner(), 'Checking');
  return iconBtn('plus', `New session on ${p.label}`, () => startCreate(p.key), 'add');
}

// A category's "+": when all its sessions are on one place (the usual case), a new session there,
// in the category, starting in the deepest folder their shells are all in now.
/** @param {Category} c @param {Item[]} items */
function categoryAdd(c, items) {
  const p = items[0]?.p;
  if (!p || p.state !== 'ok' || items.some(it => it.p !== p)) return null;
  return iconBtn('plus', `New session in ${c.label}, on ${p.label}`, () => startCreate(p.key, c, sharedFolder(items.map(it => it.s.cwd || it.s.path))), 'add');
}

// The deepest folder all PATHS are in, or '' when that's only / (the new session starts at home).
/** @param {(string | undefined)[]} paths */
function sharedFolder(paths) {
  const parts = paths.filter(x => x?.startsWith('/')).map(x => /** @type {string} */ (x).split('/').filter(Boolean));
  if (!parts.length) return '';
  let n = 0;
  while (n < parts[0].length && parts.every(q => q[n] === parts[0][n])) n++;
  return n ? '/' + parts[0].slice(0, n).join('/') : '';
}

function toggleGroup(id) {
  if (!S.collapsed.delete(id)) S.collapsed.add(id);
  store.set('collapsed', [...S.collapsed]);
  renderLists();
}

// An icon from the config: a Lucide name (icons.js), or anything else (an emoji) as text.
function mark(name) {
  if (!name) return null;
  return hasIcon(name) ? icon(name) : h('span', { class: 'emoji', 'aria-hidden': 'true' }, name);
}
// A target's mark: its place's.
const markOf = t => (t === STATUS_PAGE ? h('span', { class: 'pmark', style: `--c:${colourOf(t)}` }, icon('chart-line')) : placeMark(placeOf(t)));
// A place's mark: its icon in its colour, else a dot.
function placeMark(p) {
  return h('span', { class: 'pmark', style: p ? `--c:${p.colour}` : null }, (p && mark(p.icon)) ?? h('span', { class: 'dot' }));
}
const spinner = () => { const i = icon('loader-circle'); i.classList.add('spin'); return i; };

function statusOf(t, s) {
  if (s.status === 'done') return s.statusAt > (S.seen[t] ?? 0) && !visible().includes(t) ? 'done' : '';
  return s.status;
}

function sessionRow(p, s, showPlace) {
  const t = `${p.key}:${s.name}`;
  const st = statusOf(t, s);
  const open = visible().includes(t);
  const ok = openable(t);
  const main = h('button', {
    type: 'button', class: 'row-main', 'data-k': t,
    title: !ok ? 'Rename this session to open it here' : s.starting ? 'Starting…' : st ? STATUS[st] : null,
    onclick: e => (wide() && (e.shiftKey || e.metaKey || e.ctrlKey) ? openBeside(t) : openSession(t)),
  },
  s.starting ? h('span', { class: 'st st-starting', 'aria-label': 'Starting' }, icon('loader-circle'))
    : h('span', { class: `st${st ? ' st-' + st : ''}`, 'aria-label': st ? STATUS[st] : null }),
  h('span', { class: 'row-name' }, s.name),
  showPlace ? h('span', { class: 'row-meta row-place', title: p.label }, placeMark(p), p.label)
    : !wide() && open ? h('span', { class: 'row-meta' }, 'open')
      : s.windows > 1 && h('span', { class: 'row-meta' }, `${s.windows} windows`));
  return h('div', {
    class: `row${open ? ' open' : ''}${t === focused() ? ' focused' : ''}${ok ? '' : ' off'}`, role: 'listitem',
    style: `--c:${p.colour}`,  // the open marker's colour, also in a category
    oncontextmenu: e => {
      if (drag) return e.preventDefault();  // a long press on a phone picks the row up instead
      if (!wide() || s.starting) return;
      e.preventDefault();
      sessionMenu(t, { x: e.clientX, y: e.clientY });
    },
  },
  main,
  wide() && ok && iconBtn('columns-2', 'Open beside', () => openBeside(t), 'row-split'),
  !s.starting && iconBtn('ellipsis', `More for ${s.name}`, e => sessionMenu(t, e.currentTarget), 'row-more'));
}

// The status page's row, above the groups.
function statusRow() {
  const t = STATUS_PAGE;
  return h('div', {
    class: `row status-row${visible().includes(t) ? ' open' : ''}${t === focused() ? ' focused' : ''}`, role: 'listitem',
    style: `--c:${colourOf(t)}`,
  },
  h('button', {
    type: 'button', class: 'row-main', 'data-k': t, title: S.status.join('\n'),
    onclick: e => (wide() && (e.shiftKey || e.metaKey || e.ctrlKey) ? openBeside(t) : openSession(t)),
  }, markOf(t), h('span', { class: 'row-name' }, nameOf(t))),
  wide() && iconBtn('columns-2', 'Open beside', () => openBeside(t), 'row-split'),
  iconBtn('pencil', 'Edit the status page', e => statusForm(e.currentTarget), 'row-more'));
}

// The first of BASE, BASE-2, BASE-3... that place P doesn't have yet.
function suggest(p, base = 'shell') {
  const taken = new Set(p.sessions.map(s => s.name));
  let name = base, i = 2;
  while (taken.has(name)) name = `${base}-${i++}`;
  return name;
}
// A name for a session that runs COMMAND: its program's, made fit for a name ("npx vite" → npx).
const programOf = command => (command.split(/\s+/)[0].split('/').pop() ?? '')
  .replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^[-_]+|-+$/g, '').slice(0, 26) || 'shell';

// The new-session field, in place KEY's group, or in category CAT's (the session goes in it,
// starting in folder DIR).
/** @param {string} key @param {Category | null} [cat] @param {string} [dir] */
function startCreate(key, cat = null, dir = '') {
  const p = S.places?.find(x => x.key === key);
  if (!p) return;
  if (wide() && !S.sidebar) setSidebar(true);
  const id = cat ? `c:${cat.key}` : `p:${key}`;
  if (S.collapsed.delete(id)) store.set('collapsed', [...S.collapsed]);
  S.creating = id;
  const fallback = suggest(p);
  const input = h('input', {
    class: 'create-input', placeholder: 'name, or ! command', maxLength: 500, autocomplete: 'off',
    autocapitalize: 'off', spellcheck: false, enterKeyHint: 'go',
    'aria-label': `Name for the new session on ${p.label} (blank: ${fallback}), and ! then a command to run in it`,
    onkeydown: e => { if (e.key === 'Escape') { e.preventDefault(); cancelCreate(); } },
    oninput: () => { err.textContent = ''; },
  });
  const err = h('div', { class: 'create-error', role: 'alert' });
  const fail = text => { err.textContent = text; input.focus(); };
  createEl = h('form', {
    class: 'create',
    // "NAME", "! COMMAND" or "NAME ! COMMAND": the command is typed into the new session's shell.
    onsubmit: e => {
      e.preventDefault();
      const text = input.value.trim(), bang = text.indexOf('!');
      const run = bang < 0 ? '' : text.slice(bang + 1).trim();
      const typed = (bang < 0 ? text : text.slice(0, bang)).trim().replace(/\s+/g, '-');
      if (bang >= 0 && !run) return fail('Type the command to run after the !.');
      const name = typed || (run ? suggest(p, programOf(run)) : fallback);
      if (!NAME_RE.test(name)) return fail('Use letters, digits, - and _ (up to 32).');
      const t = `${p.key}:${name}`;
      if (run && exists(t)) return fail(`There's a session called ${name} already.`);
      if (run) runs.set(t, run);
      if (cat) {
        if (!exists(t)) { starts.set(t, { dir, category: cat.key }); startCats.set(t, cat.key); }
      }
      openSession(t);
    },
  }, h('div', { class: 'create-row' }, input,
    h('button', { type: 'submit', class: 'btn primary' }, 'Create'),
    iconBtn('x', 'Cancel', cancelCreate)),
  cat && h('div', { class: 'create-where' }, `On ${p.label}, in ${dir ? shortPath(dir) : 'your home folder'}`),
  err);
  renderLists();
  input.focus();
}

function cancelCreate() {
  S.creating = createEl = null;
  renderLists();
  focusTerm();
}

function continueCard(t) {
  return h('button', { type: 'button', class: 'continue', onclick: () => openSession(t) },
    icon('history'),
    h('span', { class: 'continue-text' }, h('small', {}, 'Continue'), h('b', {}, nameOf(t)), h('span', { class: 'continue-place' }, labelOf(t))));
}

// Rebuild the visible list, keeping focus (and the cursor) in the new-session field. Not while a
// row is being dragged: that happens once it's dropped.
function renderLists() {
  if (drag) { drag.stale = true; return; }
  const list = wide() ? ui.sideList : ui.homeList;
  ui.addStatus.hidden = !S.places || S.status.length > 0;  // its row has the button then
  const active = /** @type {HTMLInputElement | null} */ (document.activeElement);
  const keep = active && list.contains(active) ? { el: active, k: active.dataset.k, from: active.selectionStart, to: active.selectionEnd } : null;
  list.replaceChildren(...placeItems());
  if (keep?.el.isConnected) { keep.el.focus(); try { keep.el.setSelectionRange(keep.from, keep.to); } catch {} }
  else if (keep?.k) /** @type {HTMLElement | null} */ (list.querySelector(`[data-k="${CSS.escape(keep.k)}"]`))?.focus();
  const t = lastTarget();
  ui.cont.replaceChildren(...(!wide() && t && !S.filter ? [continueCard(t)] : []));
  for (const s of [sideSearch, homeSearch]) if (document.activeElement !== s.input) s.input.value = S.filter;
}

// ---- dragging sessions: reorder a group, or move a session to another category -----------------
// With a mouse, press and move; on a touch screen, hold it a moment first (a quick swipe still
// scrolls). The row follows the pointer through the list, which scrolls when you hold it near an
// edge. It can go into any category (empty ones show while you drag) or back to its own place, out
// of its category; not to another place, as tmux sessions don't move between machines. Dropping it
// saves its group's order on the hub (terminal-hub --order, and --category when the group changed),
// so every device shows it. Not while the list is filtered, which shows only part of each group.
/** @type {{row: HTMLElement, t: string, from: HTMLElement, group: HTMLElement, y: number, moved: boolean, stale?: boolean, before?: string, home?: Element | null, box?: HTMLElement | null, frame?: number} | null} */
let drag = null;
const rowsOf = group => /** @type {HTMLElement[]} */ ([...group.querySelectorAll(':scope > .row')]);
const keyOfRow = row => /** @type {HTMLElement} */ (row.querySelector('.row-main')).dataset.k ?? '';
const groupOf = el => /** @type {HTMLElement} */ (el.querySelector('.group-toggle'))?.dataset.k ?? '';
// Whether session T may go into the list's group ID: any category, or its own place.
const mayGo = (t, id) => id.startsWith('c:') || id === `p:${keyOf(t)}`;

// The row a press on TARGET would pick up, as a drag that hasn't moved yet, or null.
/** @param {EventTarget | null} target @param {number} y */
function pickUp(target, y) {
  const el = /** @type {Element} */ (target);
  const row = /** @type {HTMLElement | null} */ (el.closest?.('.row'));
  const group = /** @type {HTMLElement | null} */ (row?.closest('.group') ?? null);
  if (!row || !group || !groupOf(group) || el.closest('.row-more, .row-split') || S.filter.trim()) return null;
  return { row, t: keyOfRow(row), from: group, group, y, moved: false };
}

function dragStart() {
  if (!drag) return;
  drag.moved = true;
  drag.before = rowsOf(drag.group).map(keyOfRow).join('\n');
  drag.home = drag.row.nextElementSibling;  // where it goes back to over a group it can't join
  drag.row.classList.add('dragging');
  document.body.classList.add('reordering');
  closeMenu();
  // Categories with no sessions aren't listed; while dragging, they show at the end (where they
  // don't move what's under the pointer), to drop into.
  const list = /** @type {HTMLElement} */ (drag.row.closest('.list'));
  const shown = new Set([...list.querySelectorAll('.group.category')].map(groupOf));
  for (const c of S.categories.filter(c => !shown.has(`c:${c.key}`))) {
    const g = { id: `c:${c.key}`, key: c.key, label: c.label, category: c, place: null, items: [] };
    list.append(h('section', { class: 'group category empty' }, groupHead(g, [], h('span', { class: 'cat-mark' }, mark(c.icon) ?? icon('tag')), null)));
  }
  let box = drag.row.parentElement;  // what scrolls: the sidebar's list, or the phone's home screen
  while (box && !(/auto|scroll/.test(getComputedStyle(box).overflowY) && box.scrollHeight > box.clientHeight)) box = box.parentElement;
  drag.box = box;
  const tick = () => {
    if (!drag?.moved) return;
    const r = drag.box?.getBoundingClientRect();
    if (drag.box && r) {
      const step = drag.y < r.top + 48 ? -8 : drag.y > r.bottom - 48 ? 8 : 0;
      if (step) { drag.box.scrollTop += step; dragTo(drag.y); }
    }
    drag.frame = requestAnimationFrame(tick);
  };
  drag.frame = requestAnimationFrame(tick);
}

// Put the dragged row where the pointer (at Y) is: in the group under it, before the first row
// whose middle is below the pointer. Over a group it can't join, it goes back where it started,
// so letting go there changes nothing.
/** @param {number} y */
function dragTo(y) {
  if (!drag) return;
  drag.y = y;
  const groups = /** @type {HTMLElement[]} */ ([...(drag.row.closest('.list')?.querySelectorAll(':scope > .group') ?? [])]);
  const target = groups.filter(g => g.getBoundingClientRect().top <= y).pop() ?? groups[0];
  if (!target) return;
  if (!mayGo(drag.t, groupOf(target))) {
    if (drag.row.nextElementSibling !== drag.home || drag.row.parentElement !== drag.from) drag.from.insertBefore(drag.row, drag.home ?? null);
    drag.group = drag.from;
    return;
  }
  const mid = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
  const rows = rowsOf(target).filter(r => r !== drag?.row);
  const next = rows.find(r => y < mid(r));
  if (next) { if (drag.row.nextElementSibling !== next) next.before(drag.row); }
  else {
    const last = rows[rows.length - 1] ?? target.querySelector(':scope > .group-head');
    if (last && last.nextElementSibling !== drag.row) last.after(drag.row);
  }
  drag.group = target;
}

/** @param {boolean} save */
function dragEnd(save) {
  const d = drag;
  if (!d) return;
  drag = null;
  cancelAnimationFrame(d.frame ?? 0);
  document.body.classList.remove('reordering');
  d.row.classList.remove('dragging');
  const id = groupOf(d.group), moved = d.group !== d.from;
  // A collapsed group shows no rows: the session joins the end of it.
  const order = S.collapsed.has(id)
    ? [...(groups().find(g => g.id === id)?.items ?? []).map(({ p, s }) => `${p.key}:${s.name}`).filter(x => x !== d.t), d.t]
    : rowsOf(d.group).map(keyOfRow);
  if (d.moved && save && (moved || order.join('\n') !== d.before)) {
    const category = id.startsWith('c:') ? id.slice(2) : '-';  // "-": none, so it shows in its place
    S.orders = { ...S.orders, [id]: order };
    const s = sessionOf(d.t);
    if (moved && s) s.category = category === '-' ? '' : category;
    (async () => {
      const r = moved ? await runHub(['--category', d.t, category]) : { ok: true, message: '' };
      const saved = r.ok ? await runHub(['--order', id, ...order]) : r;
      if (moved) load(keyOf(d.t));
      if (saved.ok) return;
      toast(saved.message || (moved ? "Couldn't move it" : "Couldn't save the order"), 4500);
      lastList = '';  // take the hub's list again
      load();
    })();
  }
  if (d.moved || d.stale) renderLists();
}

for (const list of [ui.sideList, ui.homeList]) {
  // A mouse (or pen): a press that moves is a drag, and the click it ends with doesn't open the row.
  list.addEventListener('pointerdown', e => {
    if (e.pointerType === 'touch' || e.button !== 0 || drag) return;
    drag = pickUp(e.target, e.clientY);
    if (!drag) return;
    const d = drag, y0 = e.clientY;
    const move = ev => {
      if (drag !== d) return done();
      if (!d.moved && Math.abs(ev.clientY - y0) < 6) return;
      if (!d.moved) dragStart();
      dragTo(ev.clientY);
    };
    const swallow = ev => { ev.stopPropagation(); ev.preventDefault(); };
    /** @param {Event | null} [ev] */
    const done = (ev = null) => {
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', done);
      removeEventListener('pointercancel', done);
      if (drag !== d) return;
      if (d.moved) { addEventListener('click', swallow, true); setTimeout(() => removeEventListener('click', swallow, true)); }
      dragEnd(ev?.type === 'pointerup');
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', done);
    addEventListener('pointercancel', done);
  });
  // A finger: hold still for a moment to pick the row up; moving sooner scrolls as usual.
  list.addEventListener('touchstart', e => {
    if (e.touches.length !== 1 || drag) return;
    const { clientX: x0, clientY: y0 } = e.touches[0];
    drag = pickUp(e.target, y0);
    if (!drag) return;
    const d = drag;
    const hold = setTimeout(() => {
      if (drag !== d || !d.row.isConnected) return;
      dragStart();
      navigator.vibrate?.(15);
    }, 400);
    const move = ev => {
      const t = ev.touches[0];
      if (drag === d && d.moved) { ev.preventDefault(); dragTo(t.clientY); }
      else if (Math.hypot(t.clientX - x0, t.clientY - y0) > 8) done(null);
    };
    /** @param {TouchEvent | null} ev */
    const done = ev => {
      clearTimeout(hold);
      list.removeEventListener('touchmove', move);
      list.removeEventListener('touchend', done);
      list.removeEventListener('touchcancel', done);
      if (drag !== d) return;
      if (d.moved && ev?.cancelable) ev.preventDefault();  // no click on the row after a drag
      dragEnd(ev?.type === 'touchend');
    };
    list.addEventListener('touchmove', move, { passive: false });
    list.addEventListener('touchend', done);
    list.addEventListener('touchcancel', done);
  }, { passive: true });
}

// ---- opening and closing -----------------------------------------------------------------
function openSession(t) {
  if (!t) return;
  if (!openable(t)) return cantOpen(t);
  S.creating = createEl = null;
  S.trusted.add(t);
  markStarting(t);
  if (wide()) {
    const i = S.panes.indexOf(t);
    if (i >= 0) S.focus = i;
    else if (!S.panes.length) { S.panes = [t]; S.focus = 0; }
    else S.panes[S.focus] = t;
  } else {
    const fromHome = !S.current;
    S.current = t;
    history[fromHome ? 'pushState' : 'replaceState']({ hub: 'session', target: t }, '', urlFor(t));
  }
  remember(t);
  render();
  focusTerm();
}

function openBeside(t) {
  if (!openable(t)) return cantOpen(t);
  S.trusted.add(t);
  markStarting(t);
  const i = S.panes.indexOf(t);
  if (i >= 0) S.focus = i;
  else if (S.panes.length < MAX_PANES) { S.panes.push(t); S.focus = S.panes.length - 1; }
  else S.panes[S.focus] = t;
  remember(t);
  render();
  focusTerm();
}

function cantOpen(t) {
  toast(`To open “${nameOf(t)}” here, rename it to letters, digits, - and _ (up to 32)`, 4500);
}

function closePane(i) {
  const [t] = S.panes.splice(i, 1);
  S.focus = Math.max(0, Math.min(S.focus, S.panes.length - 1));
  render();
  focusTerm();
  return t;
}

// The session is gone (it ended) or you closed it: take it off the screen.
function closeTarget(t) {
  S.trusted.delete(t);  // nothing may create it again without you asking
  if (wide()) { const i = S.panes.indexOf(t); if (i >= 0) closePane(i); }
  else if (S.current === t) goHome();
  views.get(t)?.dispose();
  views.delete(t);
  render();
}

// Leave the session on a phone. The list shows at once: history.back() lands later, and a render
// in between must not find the session still open (it would connect to it again).
function goHome() {
  const fromSession = history.state?.hub === 'session';
  S.current = null;
  if (fromSession) history.back();
  else history.replaceState({ hub: 'home' }, '', urlFor(null));
  render();
}

function last() { const t = lastTarget(); if (t) openSession(t); }

function remember(t) {
  S.recent = [t, ...S.recent.filter(x => x !== t)].slice(0, 20);
  store.set('recent', S.recent);
  markSeen(t);
}
function markSeen(t) { S.seen[t] = now(); store.set('seen', S.seen); }

function urlFor(t) {
  const u = new URL(location.href);
  u.search = t ? `?arg=${t}` : '';
  return u;
}

function focusTerm() {
  if (TOUCH.matches) return;  // don't pop a phone keyboard up uninvited
  requestAnimationFrame(() => focusedView()?.focus());
}

// ---- terminals and panes -----------------------------------------------------------------
function viewFor(t) {
  let v = views.get(t);
  if (!v) {
    // Only a session you opened yourself may be created; reconnecting never recreates one (nor
    // runs its command again).
    const run = runs.get(t), start = starts.get(t);
    runs.delete(t);
    starts.delete(t);
    const where = start ? [...(start.dir ? ['--in', start.dir] : []), '--into', start.category] : [];
    const again = t === STATUS_PAGE ? ['--status'] : ['--existing', t];
    v = new TermView(t !== STATUS_PAGE && S.trusted.has(t) ? [...where, t, ...(run ? [run] : [])] : again, {
      fontSize: S.fontSize, renderer: store.get('renderer', 'webgl'),
      ctrl: () => S.ctrl, ctrlUsed: () => { S.ctrl = false; bar.setCtrl(false); },
      copied: () => toast('Copied'),
      status: view => {
        if (view.status !== 'ended') return;
        const t = view.target;
        toast(`${nameOf(t)} ended`);
        const p = placeOf(t);
        if (p) p.sessions = p.sessions.filter(s => s.name !== nameOf(t));
        starting.delete(t);
        setTimeout(() => closeTarget(t));
        load(keyOf(t));
      },
      attached: view => load(keyOf(view.target)),
      files: t === STATUS_PAGE ? undefined : (view, files) => sendFiles(view.target, files),
      actions: view => view.status === 'detached' || view.status === 'refused'
        ? [[view.status === 'detached' ? 'Reattach' : 'Try again', () => view.connect(), true], ['Close', () => closeTarget(view.target)]] : null,
    }, again);
    v.target = t;
    views.set(t, v);
  }
  v.lastUsed = Date.now();
  return v;
}

// A slot is one place in the grid. Its header is built once and updated in place: a click on a
// pane that isn't focused focuses it first (a render), and must still reach the button it began on.
/** @type {{el: HTMLElement, body: HTMLElement, name: HTMLElement, place: HTMLElement, mk: HTMLElement, close: HTMLElement, target: string}[]} */
const slots = [];
function slot(i) {
  if (!slots[i]) {
    const name = h('span', { class: 'pane-name' }), place = h('span', { class: 'pane-place' }), mk = h('span');
    const close = iconBtn('x', 'Close', () => closePane(S.panes.indexOf(slots[i].target)));
    const head = h('div', { class: 'pane-head' }, mk, name, place, h('span', { class: 'grow' }), close);
    const body = h('div', { class: 'pane-body' });
    const el = h('div', { class: 'pane' }, head, body);
    el.addEventListener('pointerdown', () => {
      if (wide() && i !== S.focus && i < S.panes.length) { S.focus = i; render(); }
    }, true);
    slots[i] = { el, body, name, place, mk, close, target: '' };
  }
  return slots[i];
}

function renderPanes() {
  const vis = visible();
  const want = vis.map((_, i) => slot(i).el);
  if (want.length !== ui.panes.children.length || want.some((el, i) => ui.panes.children[i] !== el)) ui.panes.replaceChildren(...want);
  vis.forEach((t, i) => {
    const s = slot(i);
    s.el.style.setProperty('--c', colourOf(t));
    s.el.classList.toggle('focused', !wide() || i === S.focus);
    if (s.target !== t || !s.mk.firstChild) s.mk.replaceChildren(markOf(t));
    s.target = t;
    s.name.textContent = nameOf(t);
    s.place.textContent = labelOf(t);
    s.close.title = `Close ${nameOf(t)}`;
    s.close.setAttribute('aria-label', s.close.title);
    if (S.ready || S.trusted.has(t)) viewFor(t).mount(s.body);
    else if (!s.body.querySelector('.term')) s.body.replaceChildren(h('div', { class: 'pane-wait' }, icon('loader-circle')));
  });
  for (const [t, v] of views) if (!vis.includes(t) && v.el.parentNode !== ui.park) ui.park.append(v.el);
  for (const s of slots.slice(vis.length)) s.body.querySelector('.pane-wait')?.remove();
}

function prune() {
  const vis = new Set(visible());
  const hidden = [...views].filter(([t]) => !vis.has(t)).sort((a, b) => b[1].lastUsed - a[1].lastUsed);
  for (const [t, v] of hidden.slice(KEEP_HIDDEN[wide() ? 'wide' : 'narrow'])) { v.dispose(); views.delete(t); }
}

function renderTop() {
  const t = S.current;
  if (wide() || !t) return ui.top.replaceChildren();
  const lt = lastTarget();
  ui.top.style.setProperty('--c', colourOf(t));
  ui.top.replaceChildren(
    iconBtn('chevron-left', 'All sessions', goHome, 'back'),
    h('div', { class: 'top-title' }, markOf(t), h('b', {}, nameOf(t)), h('small', {}, labelOf(t))),
    ...(lt ? [h('button', { type: 'button', class: 'last-btn', title: `Switch to ${nameOf(lt)}`, onclick: last },
      icon('arrow-left-right'), h('span', {}, nameOf(lt)))] : []),
    iconBtn('text-select', 'Select text', () => selectText(t), 'select'),
    t === STATUS_PAGE ? iconBtn('pencil', 'Edit the status page', e => statusForm(e.currentTarget), 'more')
      : iconBtn('ellipsis', `More for ${nameOf(t)}`, e => sessionMenu(t, e.currentTarget), 'more'));
}

function renderEmpty() {
  if (!wide() || S.panes.length) return ui.empty.replaceChildren();
  const t = S.recent.find(exists);
  ui.empty.replaceChildren(h('div', { class: 'empty-box' },
    h('div', { class: 'empty-icon' }, icon('square-terminal')),
    h('h2', {}, 'No session open'),
    t && continueCard(t),
    h('p', {}, 'Pick one on the left, or press', kbd('Alt'), h('kbd', { 'aria-label': 'Down arrow' }, icon('arrow-down')))));
}

function render() {
  const w = wide();
  const vis = visible();
  if (S.compose && !vis.length) { S.compose = false; bar.setCompose(false); }  // left the session
  document.body.className = [
    w ? 'wide' : 'narrow', TOUCH.matches && 'touch', w && !S.sidebar && 'side-hidden',
    vis.length ? 'in-session' : 'no-session', `panes-${vis.length || 0}`, S.compose && 'composing',
  ].filter(Boolean).join(' ');
  renderPanes();
  renderTop();
  renderLists();
  renderEmpty();
  for (const t of vis) if ((S.seen[t] ?? 0) < now() - 2) markSeen(t);
  const f = focused();
  if (f && S.recent[0] !== f) remember(f);  // "last" follows what's actually on screen
  const waiting = (S.places ?? []).flatMap(p => p.sessions).filter(s => s.status === 'waiting').length;
  document.title = `${waiting ? `(${waiting}) ` : ''}${f ? `${nameOf(f)} · ` : ''}${APP}`;
  if (navigator.setAppBadge) (waiting ? navigator.setAppBadge(waiting) : navigator.clearAppBadge()).catch(() => {});
  if (w) {
    store.set('panes', S.panes);
    store.set('focus', S.focus);
    if (S.ready) history.replaceState(history.state, '', urlFor(f));
  }
  prune();
}

// ---- the list from the server --------------------------------------------------------------
// load(): the list as the server last had it (it lists places again in the background).
// load(true) or load(KEY) wait for a new list of every place, or of place KEY, after a change.
// A request made while another is on the way follows it. An unchanged list isn't drawn again.
let loading = null, lastList = '';
const pendingFresh = new Set();
/** @param {boolean | string} [fresh] */
function load(fresh = false) {
  if (loading) { if (fresh) pendingFresh.add(fresh === true ? '' : fresh); return loading; }
  const query = fresh === true ? '?fresh' : fresh ? `?fresh=${encodeURIComponent(fresh)}` : '';
  return (loading = (async () => {
    let changed = false;
    try {
      const r = await fetch(`/assets/sessions.json${query}`, { cache: 'no-store' });
      changed = applyList(r.ok ? await r.text() : '');
    } catch { /* keep the last list */ }
    loading = null;
    if (!S.ready && S.places) firstList();
    if (changed) render();
    if (pendingFresh.size) {
      const next = pendingFresh.has('') ? true : [...pendingFresh].join(',');
      pendingFresh.clear();
      load(next);
    }
  })());
}

// A list from the server (JSON text), unless it's the one we have. True if it changed.
function applyList(text) {
  if (!text || (text === lastList && !starting.size)) return false;
  const list = JSON.parse(text);
  lastList = text;
  S.categories = list.categories ?? [];
  S.orders = list.orders ?? {};
  S.status = list.status ?? [];
  followRenames(list.places);
  S.places = withStarting(list.places);
  notifyChanges();
  return true;
}

// The event stream: server.py sends the list whenever it changes. A hidden tab keeps it only
// with notifications on.
let events = null;
function listen() {
  if (events || typeof EventSource !== 'function') return;
  events = new EventSource('/assets/events');
  events.onmessage = e => {
    try { if (!applyList(e.data)) return; } catch { return; }
    if (!S.ready) firstList();
    render();
  };
}
function quiet() { events?.close(); events = null; }

// ---- notifications --------------------------------------------------------------------------
// With them on, a session that starts waiting for you, or finishes, raises one (unless it's on
// screen in a focused window). A click opens the session.
/** @type {Map<string, string> | null} target → "status statusAt", from the previous list */
let lastStates = null;
function notifyChanges() {
  const before = lastStates;
  lastStates = new Map();
  for (const p of S.places ?? []) {
    for (const s of p.sessions) {
      const t = `${p.key}:${s.name}`, state = `${s.status} ${s.statusAt}`;
      lastStates.set(t, state);
      if (!before || !S.notify || s.starting || !before.has(t) || before.get(t) === state) continue;
      if (document.visibilityState === 'visible' && document.hasFocus() && visible().includes(t)) continue;
      if (s.status === 'waiting' && !before.get(t)?.startsWith('waiting')) show(t, `${s.name} needs you`, p.label);
      else if (s.status === 'done') show(t, `${s.name} is done`, p.label);
    }
  }
}

// One notification per session (its tag), which alerts again each time (renotify).
async function show(t, title, body) {
  const options = { body, tag: t, renotify: true, icon: '/assets/app-192.png', data: { target: t, url: `/?arg=${t}` } };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();  // phones show them only this way
    if (reg?.active) return await reg.showNotification(title, options);
    const n = new Notification(title, options);
    n.onclick = () => { window.focus(); openFromNotification(t); n.close(); };
  } catch { /* not allowed after all */ }
}

function openFromNotification(t) {
  if (exists(t)) openSession(t); else toast(`${nameOf(t)} has ended`);
}

async function setNotify(on) {
  if (on) {
    if (typeof Notification !== 'function') return toast("This browser can't show notifications (on an iPhone, add the hub to the home screen first)", 4500);
    const answer = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    if (answer !== 'granted') return toast("Notifications are blocked: allow them in this site's settings", 4500);
  }
  S.notify = on;
  store.set('notify', on);
  paintBell();
  toast(on ? 'Notifications on' : 'Notifications off');
  if (document.hidden && !on) quiet();
}

function paintBell() {
  ui.bell.replaceChildren(icon(S.notify ? 'bell' : 'bell-off'));
  ui.bell.title = S.notify ? 'Notifications on: turn off' : 'Notifications off: turn on';
  ui.bell.setAttribute('aria-label', ui.bell.title);
  ui.bell.setAttribute('aria-pressed', String(S.notify));
}

// Sessions you just created show up at once, with a spinner, until the list has them: the place
// takes a moment (an ssh hop) to create one. After 20 s without it, creating must have failed.
const starting = new Map();  // target → when
function markStarting(t) {
  if (!S.ready || exists(t) || placeOf(t)?.state !== 'ok') return;
  starting.set(t, Date.now());
  S.places = withStarting(S.places);
}
/** @param {Place[] | null} places */
function withStarting(places) {
  for (const [t, at] of starting) {
    const p = places?.find(x => x.key === keyOf(t)), name = nameOf(t);
    const listed = p?.sessions.find(s => s.name === name);
    if (!p || p.state !== 'ok' || (listed && !listed.starting) || Date.now() - at > 20000) { starting.delete(t); startCats.delete(t); continue; }
    if (!listed) {
      const i = p.sessions.findIndex(s => s.name > name);  // tmux lists sessions by name
      p.sessions.splice(i < 0 ? p.sessions.length : i, 0,
        { name, windows: 1, attached: 1, status: '', statusAt: 0, starting: true, category: startCats.get(t) ?? '' });
    }
  }
  return places;
}

// After the first list: drop restored panes whose sessions are gone (connecting to them would
// recreate them as empty shells), and open what the address asked for.
function firstList() {
  S.ready = true;
  for (const t of S.trusted) markStarting(t);  // a link that creates a session
  const keep = t => S.trusted.has(t) || exists(t) || (t !== STATUS_PAGE && placeOf(t)?.state !== 'ok');
  S.panes = S.panes.filter(keep);
  S.focus = Math.max(0, Math.min(S.focus, S.panes.length - 1));
  if (S.current && !keep(S.current)) {
    toast(`${nameOf(S.current)} has ended`);
    goHome();
  }
  if (pendingArg) {
    const a = pendingArg;
    pendingArg = null;
    if (a === STATUS_PAGE) return exists(a) ? openSession(a) : undefined;
    const p = a.includes(':') ? S.places?.find(x => x.key === keyOf(a)) : S.places?.[0];
    const name = a.includes(':') ? nameOf(a) : a;
    if (p) openSession(`${p.key}:${name === 'new' ? suggest(p) : name}`);
  }
}

// ---- settings, help, unlock, toast ---------------------------------------------------------
function setFont(px) {
  S.fontSize = Math.max(10, Math.min(24, px));
  store.set('fontSize', S.fontSize);
  for (const v of views.values()) v.setFontSize(S.fontSize);
  toast(`Text size ${S.fontSize}`);
}

function setSidebar(on) {
  S.sidebar = on;
  store.set('sidebar', on);
  closeHelp();
  render();
}

// A tmux key name (C-b, M-a, C-Space) as the keys to press.
const tmuxKeys = name => {
  const parts = name.split('-');
  const key = parts.pop() || '-';
  return [...parts.map(m => ({ C: 'Ctrl', M: 'Alt', S: 'Shift' })[m] ?? m), key];
};

function toggleHelp() {
  if (help) return closeHelp();
  const line = (what, ...keys) => h('div', { class: 'help-line' }, h('span', {}, what), h('span', { class: 'help-keys' }, ...keys));
  const arrow = (dir, label) => h('kbd', { 'aria-label': label }, icon(`arrow-${dir}`));
  const plus = what => h('span', { class: 'muted' }, what);
  const prefix = sessionOf(focused() ?? '')?.prefix || S.places?.flatMap(p => p.sessions).find(s => s.prefix)?.prefix || 'C-b';
  const box = h('div', { class: 'popover', role: 'dialog', 'aria-label': 'Keyboard shortcuts' },
    h('b', {}, 'Shortcuts'),
    line('Switch session', kbd('Alt'), arrow('up', 'Up arrow'), arrow('down', 'Down arrow')),
    line('Last session', kbd('Alt'), kbd('`')),
    line('Open in a new pane', kbd('Shift'), plus('+ click')),
    // tmux's mouse mode takes plain drags and right-clicks; this key gives them to the page.
    line('Select text to copy', kbd(MAC ? '⌥' : 'Shift'), plus('+ drag')),
    line('Browser menu', kbd(MAC ? '⌥' : 'Shift'), plus('+ right-click')),
    h('b', { class: 'help-head' }, 'tmux'),
    h('div', { class: 'help-sub' }, 'Press', ...tmuxKeys(prefix).map(k => kbd(k)), 'then:'),
    line('Detach', kbd('d')),
    line('New window', kbd('c')),
    line('Next, previous window', kbd('n'), kbd('p')),
    line('Window by number', kbd('0'), plus('…'), kbd('9')),
    line('Split side by side', kbd('%')),
    line('Split stacked', kbd('"')),
    line('Switch pane', arrow('left', 'Left arrow'), arrow('right', 'Right arrow'), arrow('up', 'Up arrow'), arrow('down', 'Down arrow')),
    line('Zoom a pane in or out', kbd('z')),
    line('Close a pane', kbd('x')),
    line('Scroll back (q stops)', kbd('[')),
    line('Rename window', kbd(',')),
    line('Rename session', kbd('$')),
    line('Every tmux key', kbd('?')),
    h('div', { class: 'help-note' }, 'With mouse mode on, you can also click a pane, scroll, drag pane borders, and right-click for a menu.'));
  help = box;
  ui.side.append(box);
  // A press anywhere else closes it (the click that opened it is over by now). The button is left
  // to toggle it: closing here would let its click open it again.
  document.addEventListener('pointerdown', function off(e) {
    const t = /** @type {Element} */ (e.target);
    if (help && !help.contains(t) && !t.closest?.('.help-toggle')) closeHelp();
    if (!help) document.removeEventListener('pointerdown', off, true);
  }, true);
}

function closeHelp() { help?.remove(); help = null; }

function openSettings() {
  const value = h('span', { class: 'value' }, String(S.fontSize));
  const step = d => { setFont(S.fontSize + d); value.textContent = S.fontSize; };
  const toggle = h('button', {
    type: 'button', class: 'switch', role: 'switch', 'aria-label': 'Notifications', 'aria-checked': String(S.notify),
    onclick: async () => { await setNotify(!S.notify); toggle.setAttribute('aria-checked', String(S.notify)); },
  });
  const wrap = h('div', { class: 'sheet-wrap', onclick: e => { if (e.target === wrap) closeSheet(); } },
    h('div', { class: 'sheet', role: 'dialog', 'aria-label': 'Settings' },
      h('div', { class: 'sheet-grip' }),
      h('div', { class: 'setting' }, h('span', {}, 'Text size'),
        h('div', { class: 'stepper' }, iconBtn('a-arrow-down', 'Smaller text', () => step(-1)), value,
          iconBtn('a-arrow-up', 'Larger text', () => step(1)))),
      h('div', { class: 'setting' },
        h('span', {}, 'Notifications', h('small', {}, 'When a session needs you or finishes, while the hub is open')),
        toggle),
      h('div', { class: 'setting' },
        h('span', {}, 'Status page', h('small', {}, 'Commands to keep an eye on, in one terminal')),
        h('button', { type: 'button', class: 'btn', onclick: e => { closeSheet(); statusForm(e.currentTarget); } }, S.status.length ? 'Edit' : 'Add'))));
  sheet = wrap;
  document.body.append(wrap);
}
function closeSheet() { sheet?.remove(); sheet = null; }

// ---- menus: a session's (send a file, rename, move, kill), a page-made category's (edit, delete)
// A popover by the ⋯ button (or the pointer, for a right-click) on a desktop; a sheet on a phone.
/** @typedef {{fill: (...kids: any[]) => void, item: (ic: string | Element, label: string, onclick: () => void, cls?: string) => HTMLElement, error: () => HTMLElement, focus: () => void, confirm: (title: any, question: any[], label: string, run: () => Promise<string>) => void}} MenuKit */
/** @param {Element | {x: number, y: number}} at @param {string} label @param {(kit: MenuKit) => void} build */
function openMenu(at, label, build) {
  if (menu && menuAnchor === at) return closeMenu();  // its button again: a toggle
  closeMenu();
  closeHelp();
  menuAnchor = at;
  const body = h('div', { class: 'menu-body' });
  /** @type {MenuKit} */
  const kit = {
    fill: (...kids) => body.replaceChildren(...kids.flat().filter(Boolean)),  // replaceChildren would print false
    item: (ic, text, onclick, cls = '') => h('button', { type: 'button', class: `menu-item ${cls}`, role: 'menuitem', onclick },
      typeof ic === 'string' ? icon(ic) : ic, h('span', {}, text)),
    error: () => h('div', { class: 'create-error', role: 'alert' }),
    focus: () => requestAnimationFrame(() => /** @type {HTMLElement | null} */ (body.querySelector('input, textarea, button'))?.focus()),
    // A question with Cancel and a red LABEL button; run() does it and returns what went wrong, or ''.
    confirm: (title, question, label, run) => {
      const err = kit.error();
      const go = h('button', {
        type: 'button', class: 'btn danger',
        onclick: async () => {
          go.disabled = true;
          err.textContent = await run();
          go.disabled = false;
        },
      }, label);
      kit.fill(title, h('p', { class: 'menu-text' }, ...question),
        h('div', { class: 'menu-actions' }, h('button', { type: 'button', class: 'btn', onclick: closeMenu }, 'Cancel'), go), err);
      go.focus();
    },
  };
  build(kit);
  kit.focus();
  if (wide()) {
    menu = h('div', { class: 'menu', role: 'menu', 'aria-label': label }, body);
    document.body.append(menu);
    const r = at instanceof Element ? at.getBoundingClientRect() : { left: at.x, right: at.x, top: at.y, bottom: at.y };
    const place = () => {
      if (!menu) return;
      menu.style.left = `${Math.max(8, Math.min(r.left, innerWidth - menu.offsetWidth - 8))}px`;
      menu.style.top = `${Math.max(8, Math.min(r.bottom + 4, innerHeight - menu.offsetHeight - 8))}px`;
    };
    place();
    new ResizeObserver(place).observe(menu);  // its steps (a form, a question) change its size
    // A press anywhere else closes it (the press that opened it is over by now).
    document.addEventListener('pointerdown', function off(e) {
      const target = /** @type {Node} */ (e.target);
      if (menu && !menu.contains(target) && !(menuAnchor instanceof Element && menuAnchor.contains(target))) closeMenu();
      if (!menu) document.removeEventListener('pointerdown', off, true);
    }, true);
  } else {
    menu = h('div', { class: 'sheet-wrap', onclick: e => { if (e.target === menu) closeMenu(); } },
      h('div', { class: 'sheet menu-sheet', role: 'dialog', 'aria-label': label }, h('div', { class: 'sheet-grip' }), body));
    document.body.append(menu);
  }
}

/** @param {string} t @param {Element | {x: number, y: number}} at */
function sessionMenu(t, at) {
  openMenu(at, nameOf(t), kit => {
    const { fill, item, error, focus } = kit;
    const title = !wide() && h('div', { class: 'menu-title', style: `--c:${colourOf(t)}` },
      placeMark(placeOf(t)), h('b', {}, nameOf(t)), h('small', {}, labelOf(t)));

    const choose = () => fill(title,
      wide() && openable(t) && !visible().includes(t) && item('columns-2', 'Open in a new pane', () => { closeMenu(); openBeside(t); }),
      views.get(t)?.status === 'open' && item('paperclip', 'Send a file…', () => { closeMenu(); pickFiles(files => sendFiles(t, files)); }),
      item('text-select', 'Select text…', () => { closeMenu(); selectText(t); }),
      item('pencil', 'Rename', rename),
      agent && !namedAfter(nameOf(t), agent) &&
        item('sparkles', `Name after “${agent.length > 30 ? `${agent.slice(0, 29)}…` : agent}”`, nameAfter),
      item('tag', 'Move to category', pickCategory),
      item('trash-2', 'Kill session', () => kit.confirm(title, ['Kill ', h('b', {}, nameOf(t)), '? Everything running in it stops.'], 'Kill', async () => {
        const r = await runHub(['--kill', t]);
        if (!r.ok) return r.message || "Couldn't kill it.";
        closeMenu();
        killed(t);
        return '';
      }), 'danger'));

    // Named after the Claude Code, OpenCode or Codex conversation in it, now and as that changes.
    const agent = sessionOf(t)?.agent ?? '';
    const nameAfter = async () => {
      closeMenu();
      const r = await runHub(['--name', t]);
      if (!r.ok) return toast(r.message || "Couldn't name it.", 4500);
      if (r.message && r.message !== nameOf(t)) renamed(t, `${keyOf(t)}:${r.message}`);
    };

    const moveTo = async key => {
      const r = await runHub(['--category', t, key || '-']);
      if (!r.ok) return r.message || "Couldn't move it.";
      closeMenu();
      const s = sessionOf(t);
      if (s) s.category = key;
      render();
      load(keyOf(t));
      return '';
    };

    const pickCategory = () => {
      const err = error();
      const current = sessionOf(t)?.category ?? '';
      const choice = (markEl, label, key) => h('button', {
        type: 'button', class: `menu-item${key === current ? ' current' : ''}`, role: 'menuitemradio',
        'aria-checked': String(key === current), onclick: async () => { err.textContent = await moveTo(key); },
      }, markEl ?? icon('tag'), h('span', {}, label), key === current && icon('check'));
      fill(title,
        S.categories.map(c => choice(mark(c.icon), c.label, c.key)),
        S.categories.length > 0 && choice(icon('x'), 'No category', ''),
        item('plus', 'New category…', newCategory),
        err);
      focus();
    };

    const newCategory = () => {
      const s = sessionOf(t);
      // A rule for the session's folder, ticked unless it's one that catches nearly everything.
      const broad = /^\/(?:(?:home|Users)\/[^/]+|root|tmp)?\/?$/.test(s?.path ?? '');
      const box = s?.path ? h('input', { type: 'checkbox', checked: !broad }) : null;
      fill(title, categoryForm(kit, {
        submitLabel: 'Create',
        extra: box && h('label', { class: 'menu-check' }, box, h('span', {}, 'Also sessions started in ', h('b', {}, shortPath(s?.path ?? '')))),
        submit: async (label, ic) => {
          const folder = box?.checked && s?.path ? [glob(s.path), `${glob(s.path)}/*`] : [];
          const made = await runHub(['--new-category', label, ic, ...folder]);
          if (!made.ok) return made.message || "Couldn't make it.";
          S.categories = [...S.categories, { key: made.message, label, icon: ic, editable: true }];
          return moveTo(made.message);
        },
      }));
      focus();
    };

    const rename = () => {
      const err = error();
      const input = h('input', {
        class: 'create-input', value: openable(t) ? nameOf(t) : nameOf(t).replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 32),
        maxLength: 32, autocomplete: 'off', autocapitalize: 'off', spellcheck: false, enterKeyHint: 'done',
        'aria-label': `New name for ${nameOf(t)}`, oninput: () => { err.textContent = ''; },
      });
      const save = h('button', { type: 'submit', class: 'btn primary' }, 'Rename');
      fill(title, h('form', {
        class: 'menu-form',
        onsubmit: async e => {
          e.preventDefault();
          const name = input.value.trim().replace(/\s+/g, '-');
          if (name === nameOf(t)) return closeMenu();
          if (!NAME_RE.test(name)) { err.textContent = 'Use letters, digits, - and _ (up to 32).'; return input.focus(); }
          if (placeOf(t)?.sessions.some(s => s.name === name)) { err.textContent = `There's already a ${name}.`; return input.focus(); }
          save.disabled = true;
          const r = await runHub(['--rename', t, name]);
          if (!r.ok) { save.disabled = false; err.textContent = r.message || "Couldn't rename it."; return; }
          closeMenu();
          renamed(t, `${keyOf(t)}:${name}`);
        },
      }, h('div', { class: 'create-row' }, input, save), err));
      input.focus();
      input.select();
    };

    choose();
  });
}

/** A category made on the page: rename it, change its icon, or delete it. @param {Category} c @param {Element | {x: number, y: number}} at */
function categoryMenu(c, at) {
  openMenu(at, c.label, kit => {
    const title = !wide() && h('div', { class: 'menu-title' }, h('span', { class: 'cat-mark' }, mark(c.icon) ?? icon('tag')), h('b', {}, c.label));
    const edit = () => {
      kit.fill(title, categoryForm(kit, {
        label: c.label, icon: c.icon || 'tag', submitLabel: 'Save',
        submit: async (label, ic) => {
          const r = await runHub(['--edit-category', c.key, label, ic]);
          if (!r.ok) return r.message || "Couldn't save it.";
          closeMenu();
          Object.assign(c, { label, icon: ic });
          render();
          load(true);
          return '';
        },
      }));
      kit.focus();
    };
    const confirmDelete = () => kit.confirm(title, ['Delete ', h('b', {}, c.label), '? Its sessions go back to their places.'], 'Delete', async () => {
      const r = await runHub(['--delete-category', c.key]);
      if (!r.ok) return r.message || "Couldn't delete it.";
      closeMenu();
      S.categories = S.categories.filter(x => x !== c);
      for (const p of S.places ?? []) for (const s of p.sessions) if (s.category === c.key) s.category = '';
      render();
      load(true);
      return '';
    });
    kit.fill(title, kit.item('pencil', 'Rename, or change its icon', edit), kit.item('trash-2', 'Delete category', confirmDelete, 'danger'));
  });
}

/** The status page's commands: set them (none removes the page), then show it. @param {Element} at */
function statusForm(at) {
  openMenu(at, 'Status page', kit => {
    const err = kit.error();
    const area = h('textarea', {
      class: 'create-input menu-area', value: S.status.join('\n'), rows: 4, placeholder: 'htop\ndf -h', wrap: 'off',
      autocapitalize: 'off', spellcheck: false, 'aria-label': 'Commands, one per line', oninput: () => { err.textContent = ''; },
    });
    const save = h('button', { type: 'submit', class: 'btn primary' }, 'Save');
    kit.fill(h('form', {
      class: 'menu-form',
      onsubmit: async e => {
        e.preventDefault();
        const commands = area.value.split('\n').map(x => x.trim()).filter(Boolean);
        save.disabled = true;
        const r = await runHub(['--set-status', ...commands]);
        save.disabled = false;
        if (!r.ok) { err.textContent = r.message || "Couldn't save it."; return; }
        closeMenu();
        S.status = commands;
        views.get(STATUS_PAGE)?.dispose();  // the hub ended the one with the old commands
        views.delete(STATUS_PAGE);
        if (commands.length) openSession(STATUS_PAGE); else closeTarget(STATUS_PAGE);
        load(true);
      },
    }, h('b', {}, 'Status page'), area,
    h('div', { class: 'menu-hint' }, `One command per line, on ${S.places?.[0]?.label ?? 'the first place'}. They run only while the page is open. Clear them all to remove it.`),
    h('div', { class: 'menu-actions' }, h('button', { type: 'button', class: 'btn', onclick: closeMenu }, 'Cancel'), save), err));
  });
}

// A category's name and icon. submit(label, icon) saves, and returns what went wrong, or ''.
/** @param {MenuKit} kit @param {{label?: string, icon?: string, submitLabel: string, extra?: any, submit: (label: string, icon: string) => Promise<string>}} o */
function categoryForm(kit, o) {
  const err = kit.error();
  let chosen = o.icon ?? 'folder';
  const input = h('input', {
    class: 'create-input', value: o.label ?? '', maxLength: 40, placeholder: 'Name, say Website', autocomplete: 'off',
    spellcheck: false, enterKeyHint: 'done', 'aria-label': 'Category name', oninput: () => { err.textContent = ''; },
  });
  const grid = h('div', { class: 'icon-grid', role: 'radiogroup', 'aria-label': 'Icon' },
    PLACE_ICONS.map(name => h('button', {
      type: 'button', class: `icon-pick${name === chosen ? ' on' : ''}`, role: 'radio', 'aria-checked': String(name === chosen),
      title: name, 'aria-label': name,
      onclick: e => {
        chosen = name;
        for (const b of grid.children) {
          b.classList.toggle('on', b === e.currentTarget);
          b.setAttribute('aria-checked', String(b === e.currentTarget));
        }
      },
    }, icon(name))));
  const save = h('button', { type: 'submit', class: 'btn primary' }, o.submitLabel);
  return h('form', {
    class: 'menu-form',
    onsubmit: async e => {
      e.preventDefault();
      const label = input.value.trim();
      if (!label) { err.textContent = 'Give it a name.'; return input.focus(); }
      save.disabled = true;
      err.textContent = await o.submit(label, chosen);
      save.disabled = false;
    },
  }, input, grid, o.extra,
  h('div', { class: 'menu-actions' }, h('button', { type: 'button', class: 'btn', onclick: closeMenu }, 'Cancel'), save), err);
}

const glob = path => path.replace(/[*?[\]\\]/g, '\\$&');  // a folder, as a pattern that matches only it
const shortPath = path => path.replace(/^\/(home|Users)\/[^/]+/, '~');

function closeMenu() {
  if (!menu) return;
  const back = menuAnchor instanceof HTMLElement && menuAnchor.isConnected ? menuAnchor : null;
  menu.remove();
  menu = menuAnchor = null;
  back?.focus();
}

// Sessions named after their agent's conversation (hub-state) were renamed outside the page: what
// knew one by an earlier name (in its @hub-was) follows it. Several can have had the same name (each
// new "shell" renamed in turn), so it's the one with the id tmux gave it (in the list before this
// one), or with no id known, the only one that had that name.
/** @param {Place[] | null} places */
function followRenames(places) {
  const known = new Set([...views.keys(), ...S.panes, ...S.recent, ...starting.keys(), ...S.trusted, ...Object.keys(S.seen)]);
  if (S.current) known.add(S.current);
  for (const t of known) {
    const p = places?.find(x => x.key === keyOf(t)), name = nameOf(t);
    if (!p || p.state !== 'ok' || p.sessions.some(s => s.name === name)) continue;
    const id = sessionOf(t)?.id, had = p.sessions.filter(x => x.was?.includes(name));
    const s = id ? had.find(x => x.id === id) : had.length === 1 ? had[0] : undefined;
    if (s) renamed(t, `${p.key}:${s.name}`, true);
  }
}

/** A conversation's name as a session name, the way hub-state makes it. @param {string} s */
function slug(s) {
  s = s.replace(/[A-Z]/g, c => c.toLowerCase()).replace(/[^a-z0-9]+/g, '-').replace(/^-/, '');
  if (s.length > 28) {
    s = s.slice(0, 29);
    s = s.slice(0, 28).includes('-') ? s.slice(0, s.lastIndexOf('-')) : s.slice(0, 28);
  }
  return s.replace(/-$/, '');
}
/** Whether NAME already is the one "Name after" would give. @param {string} name @param {string} agent */
const namedAfter = (name, agent) => { const want = slug(agent); return !want || name === want || new RegExp(`^${want}-\\d+$`).test(name); };

// A session has a new name: everything that knew it by the old one follows. (FOLLOWED: the list
// already has it, so no toast and no new list.)
function renamed(old, t, followed = false) {
  const v = views.get(old);
  if (v) {
    views.delete(old);
    views.set(t, v);
    v.target = t;
    v.args = v.args[0] === '--existing' ? ['--existing', t] : [t];
    v.again = ['--existing', t];
  }
  if (starting.delete(old)) starting.set(t, Date.now());
  S.panes = S.panes.map(x => (x === old ? t : x));
  if (S.current === old) { S.current = t; history.replaceState({ hub: 'session', target: t }, '', urlFor(t)); }
  S.recent = S.recent.map(x => (x === old ? t : x));
  store.set('recent', S.recent);
  if (old in S.seen) { S.seen[t] = S.seen[old]; delete S.seen[old]; store.set('seen', S.seen); }
  if (S.trusted.delete(old)) S.trusted.add(t);
  for (const order of Object.values(S.orders)) { const i = order.indexOf(old); if (i >= 0) order[i] = t; }  // as the hub does
  if (followed) return;
  const s = sessionOf(old);
  if (s) s.name = nameOf(t);
  toast(`Renamed to ${nameOf(t)}`);
  render();
  load(keyOf(t));
}

function killed(t) {
  const p = placeOf(t);
  if (p) p.sessions = p.sessions.filter(s => s.name !== nameOf(t));
  starting.delete(t);
  if (views.has(t)) closeTarget(t);
  toast(`Killed ${nameOf(t)}`);
  render();
  load(keyOf(t));
}

function unlock(p) {
  modal?.close();
  const body = h('div', { class: 'modal-body' });
  const view = new TermView(['--unlock', p.key], {
    fontSize: S.fontSize, renderer: store.get('renderer', 'webgl'),
    ctrl: () => false, ctrlUsed() {}, copied() {},
    status: v => { if (v.status === 'unlocked') { close(); toast(`${p.label} unlocked`); load(p.key); } },
    actions: v => (v.status === 'failed' ? [['Try again', () => v.connect(), true], ['Close', () => close()]] : null),
  });
  const el = h('div', { class: 'modal', onclick: e => { if (e.target === el) close(); } },
    h('div', { class: 'modal-box', role: 'dialog', 'aria-label': `Unlock ${p.label}` },
      h('div', { class: 'modal-head' }, icon('lock'), h('span', {}, `Unlock ${p.label}`), h('span', { class: 'grow' }),
        iconBtn('x', 'Close', () => close())),
      body));
  const close = () => { view.dispose(); el.remove(); modal = null; };
  modal = { close };
  document.body.append(el);
  view.mount(body);
  view.focus();
}

// ---- sending files: the ⋯ menu's Send a file, a drop on a terminal, an image pasted into one ----
// Each goes to the session's machine (server.py's /send, then terminal-hub --receive), and its
// path is typed into the session, ready for a command or an agent (Claude Code reads a pasted
// image path as the image).
/** @param {string} t @param {File[]} files */
async function sendFiles(t, files) {
  const paths = [];
  let error = '';
  for (const f of files) {
    toast(`Sending ${f.name}…`, 300000);
    try {
      const r = await fetch(`/assets/send?place=${encodeURIComponent(keyOf(t))}&name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f });
      const answer = await r.json().catch(() => ({}));
      if (!r.ok || !answer.path) throw new Error(answer.error || `error ${r.status}`);
      paths.push(answer.path);
    } catch (e) {
      error = `Couldn't send ${f.name}: ${e instanceof Error ? e.message : e}`;
      break;
    }
  }
  if (paths.length) {
    if (!visible().includes(t)) openSession(t);
    views.get(t)?.paste(paths.join(' ') + ' ');
    focusTerm();
  }
  toast(error || (paths.length === 1 ? `Sent ${files[0].name}` : `Sent ${paths.length} files`), error ? 5000 : 1800);
}

/** @param {(files: File[]) => void} then */
function pickFiles(then) {
  const input = h('input', { type: 'file', multiple: true, hidden: true });
  input.addEventListener('change', () => { input.remove(); if (input.files?.length) then([...input.files]); });
  input.addEventListener('cancel', () => input.remove());
  document.body.append(input);
  input.click();
}

// ---- select text: a session's screen and recent history as plain text, where a phone's own
// selection (hold, drag the handles, Copy) works. server.py's /capture runs terminal-hub
// --capture on the session's machine; if that fails, xterm's own copy of the screen stands in.
/** @param {string} t */
async function selectText(t) {
  closeSheet();
  const area = h('textarea', { class: 'select-text', readOnly: true, wrap: 'off', spellcheck: false, 'aria-label': `Text of ${nameOf(t)}` });
  const note = h('small', {}, 'Reading…');
  const copy = h('button', {
    type: 'button', class: 'btn', disabled: true,
    onclick: () => navigator.clipboard?.writeText(area.value).then(() => toast('Copied'), () => toast("Couldn't copy")),
  }, icon('copy'), 'Copy all');
  const wrap = h('div', { class: 'sheet-wrap', onclick: e => { if (e.target === wrap) closeSheet(); } },
    h('div', { class: 'sheet select-sheet', role: 'dialog', 'aria-label': 'Select text' },
      h('div', { class: 'sheet-grip' }),
      h('div', { class: 'select-head' }, h('span', {}, h('b', {}, nameOf(t)), note), copy,
        iconBtn('x', 'Close', closeSheet)),
      area));
  sheet = wrap;
  document.body.append(wrap);
  let text = '', from = 'Hold to select, then drag';
  try {
    const r = await fetch(`/assets/capture?target=${encodeURIComponent(t)}`, { method: 'POST' });
    const answer = await r.json().catch(() => ({}));
    if (!r.ok || typeof answer.text !== 'string') throw new Error(answer.error || `error ${r.status}`);
    text = answer.text;
  } catch {
    text = views.get(t)?.screenText() ?? '';
    from = "Only the screen: its history couldn't be read";
  }
  if (sheet !== wrap) return;
  area.value = text.replace(/\s+$/, '');
  note.textContent = from;
  copy.disabled = !area.value;
  area.scrollTop = area.scrollHeight;
}

let toastTimer;
function toast(text, ms = 1800) {
  ui.toast.textContent = text;
  ui.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.toast.classList.remove('show'), ms);
}

// ---- keyboard, history, layout changes ---------------------------------------------------
addEventListener('keydown', e => {
  if (e.key === 'Escape' && drag?.moved) {
    e.preventDefault();
    e.stopPropagation();
    return dragEnd(false);
  }
  if (e.key === 'Escape' && (help || menu || sheet || modal)) {
    e.preventDefault();
    e.stopPropagation();
    closeMenu();
    closeHelp();
    closeSheet();
    return modal?.close();
  }
  if (!wide() || !e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    const list = allTargets();
    if (!list.length) return;
    e.preventDefault();
    e.stopPropagation();
    const f = focused(), i = f ? list.indexOf(f) : -1, d = e.key === 'ArrowDown' ? 1 : -1;
    openSession(list[i < 0 ? (d > 0 ? 0 : list.length - 1) : (i + d + list.length) % list.length]);
  } else if (e.code === 'Backquote') {
    e.preventDefault();
    e.stopPropagation();
    last();
  }
}, true);

addEventListener('popstate', e => {
  if (wide()) return;
  S.current = e.state?.hub === 'session' ? e.state.target : null;
  render();
});

WIDE.addEventListener('change', () => {
  if (wide() && S.current && !S.panes.includes(S.current)) { S.panes = [S.current, ...S.panes].slice(0, MAX_PANES); S.focus = 0; }
  if (!wide()) {
    S.current = S.panes[S.focus] ?? null;
    history.replaceState({ hub: 'home' }, '', urlFor(null));
    if (S.current) history.pushState({ hub: 'session', target: S.current }, '', urlFor(S.current));
  }
  render();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (!S.notify) quiet(); return; }
  listen();
  load();
  for (const v of views.values()) v.reconnectNow();
});

navigator.serviceWorker?.addEventListener('message', e => {
  if (e.data?.hub === 'open' && typeof e.data.target === 'string' && e.data.target.includes(':')) openFromNotification(e.data.target);
});

// Phones: size the app to the visible area, so the key bar sits right above the keyboard.
const vv = window.visualViewport;
if (vv) {
  const fit = () => document.documentElement.style.setProperty('--app-h', `${vv.height}px`);
  vv.addEventListener('resize', fit);
  fit();
}

// ---- start -----------------------------------------------------------------------------------
{
  const arg = new URLSearchParams(location.search).get('arg');
  if (arg && /^[A-Za-z0-9_-]+:[A-Za-z0-9_][A-Za-z0-9_-]{0,31}$/.test(arg) && !arg.endsWith(':new')) {
    // A link to a session never opened here opens it at once (creating it if needed). A known one
    // (a reload, a session you had open) waits for the list, so a session that ended meanwhile
    // isn't recreated as an empty shell.
    if (!S.recent.includes(arg) && !S.panes.includes(arg)) S.trusted.add(arg);
    if (wide()) { const i = S.panes.indexOf(arg); if (i >= 0) S.focus = i; else if (S.panes.length) S.panes[S.focus] = arg; else S.panes = [arg]; }
    else S.current = arg;
    remember(arg);
  } else if (arg) {
    pendingArg = arg;
  }
  history.replaceState({ hub: 'home' }, '', urlFor(wide() ? focused() : null));
  if (!wide() && S.current) history.pushState({ hub: 'session', target: S.current }, '', urlFor(S.current));
  paintBell();
  render();
  load();
  listen();
  setInterval(() => { if (!document.hidden) load(); }, POLL_MS);
  navigator.serviceWorker?.register('/assets/sw.js', { scope: '/' }).catch(() => {});
}
