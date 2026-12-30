'use strict';

/* localStorage is shared across the whole github.io origin, so these keys must
   be prefixed with the app's folder name to avoid colliding with sibling apps. */
const KEY_ACCESS = 'money.access.v1';
const KEY_DATA = 'money.data.v1';
const KEY_PREFS = 'money.prefs.v1';

/* SimpleFIN disables keys that ask much more than 24 times a day, so automatic
   refreshes are spaced out and the button has a short cooldown. */
const AUTO_REFRESH_MS = 6 * 3600000;
const MANUAL_REFRESH_MS = 15 * 60000;
const WIDGET_ROWS = 5;

const $ = (id) => document.getElementById(id);

let access = localStorage.getItem(KEY_ACCESS) || '';
/** @type {{fetchedAt: number, triedAt: number, accounts: Account[], problems: string[]}} */
let data = loadData();
/** @type {Record<string, {name?: string, group?: string, hidden?: boolean}>} */
let prefs = readJson(KEY_PREFS) || {};
let refreshing = false;
let message = '';

/* ---------- storage ---------- */

function readJson(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key));
    return v && typeof v === 'object' ? v : null;
  } catch (err) {
    console.warn(`Could not read ${key}.`, err);
    return null;
  }
}

function writeJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (err) {
    console.warn(`Could not save ${key}.`, err);
    return false;
  }
}

function loadData() {
  const d = readJson(KEY_DATA);
  const usable = d && Array.isArray(d.accounts)
    && d.accounts.every((a) => a && a.id && Array.isArray(a.transactions) && Array.isArray(a.holdings));
  return usable
    ? { fetchedAt: d.fetchedAt || 0, triedAt: d.triedAt || 0, accounts: d.accounts, problems: list(d.problems) }
    : { fetchedAt: 0, triedAt: 0, accounts: [], problems: [] };
}

/* ---------- view model ---------- */

/** Accounts as shown: sample ones until connected, with this device's renames. */
function allAccounts() {
  return (access ? data.accounts : sampleAccounts()).map((a) => {
    const p = prefs[a.id] || {};
    return { ...a, given: a.name, name: p.name || a.name, group: p.group || guessGroup(a), hidden: !!p.hidden };
  });
}

/** Visible accounts in list order: by group, largest balance first. */
function shownAccounts() {
  return allAccounts().filter((a) => !a.hidden).sort((a, b) =>
    GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || (b.balance ?? -Infinity) - (a.balance ?? -Infinity) || 0);
}

const countable = (a) => a.balance !== null && a.currency === 'USD' && !a.custom;
const sum = (accounts) => accounts.filter(countable).reduce((s, a) => s + a.balance, 0);

/* ---------- formatting ---------- */

function money(cents, a = { currency: 'USD' }, whole = false) {
  const digits = whole ? 0 : 2;
  try {
    return new Intl.NumberFormat('en-US', a.custom
      ? { minimumFractionDigits: digits, maximumFractionDigits: digits }
      : { style: 'currency', currency: a.currency, minimumFractionDigits: digits, maximumFractionDigits: digits },
    ).format(cents / 100);
  } catch (err) {
    return (cents / 100).toFixed(digits);
  }
}

function signed(cents, a) {
  return (cents > 0 ? '+' : cents < 0 ? '−' : '') + money(Math.abs(cents), a);
}

function percent(part, whole) {
  const p = (part / whole) * 100;
  if (p > 0 && p < 0.1) return '<0.1%';
  return `${p < 1 ? p.toFixed(1) : Math.round(p)}%`;
}

function day(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const opts = { month: 'short', day: 'numeric' };
  if (d.getFullYear() !== new Date().getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString('en-US', opts);
}

function moment(ts) {
  return new Date(ts).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/* ---------- small nodes ---------- */

/** Bank text only ever goes in through textContent. */
function el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined) n.textContent = text;
  return n;
}

function badge(a) {
  const n = el('span', 'badge', (a.org || a.name).replace(/[^a-z0-9]/gi, '').charAt(0).toUpperCase() || '?');
  let h = 0;
  for (const c of a.org.split(' · ')[0]) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  n.dataset.tone = String(h % 6);
  n.setAttribute('aria-hidden', 'true');
  return n;
}

function label(title, sub) {
  const n = el('span', 'label');
  n.append(el('span', 'label-title', title), el('span', 'label-sub', sub));
  return n;
}

function balanceNode(a) {
  if (a.balance !== null) return el('span', 'amount', money(a.balance, a));
  return el('span', 'amount none', 'No balance');
}

const subtitle = (a) => [a.org, a.stale ? 'not updated' : ''].filter(Boolean).join(' · ');
const accountHref = (a) => `#/a/${encodeURIComponent(a.id)}`;

function txnNode(t, a) {
  const li = el('li', 'row');
  li.append(
    label(t.text, [day(t.at), t.pending ? 'Pending' : ''].filter(Boolean).join(' · ')),
    el('span', t.amount > 0 ? 'amount in' : 'amount', signed(t.amount, a)),
  );
  return li;
}

/* ---------- dashboard ---------- */

function renderHome() {
  const accounts = shownAccounts();
  $('sample-notice').hidden = !!access;
  $('refresh').hidden = !access;
  $('refresh').disabled = refreshing;
  $('updated').textContent = refreshing ? 'Updating…'
    : !access ? 'Sample data'
      : data.fetchedAt ? `Updated ${moment(data.fetchedAt)}` : 'Not updated yet';

  const problems = access ? [message, ...data.problems].filter(Boolean) : [];
  $('problems').hidden = problems.length === 0;
  $('problems').replaceChildren(...problems.map((p) => el('p', '', p)));

  renderInvestments(accounts.filter((a) => INVESTED.has(a.group)));
  renderGroups(accounts);
  $('widgets').replaceChildren(...accounts.map(widget));
  if (accounts.length === 0) $('widgets').append(el('p', 'muted', 'No accounts to show yet.'));
}

function renderInvestments(accounts) {
  const usd = accounts.filter(countable);
  $('investments').hidden = usd.length === 0;
  const total = sum(usd);
  $('inv-total').textContent = money(total, undefined, true);

  const parts = { Funds: 0, Stocks: 0, Other: 0 };
  for (const a of usd) {
    let left = a.balance;
    for (const h of a.holdings) {
      parts[holdingKind(h)] += h.value;
      left -= h.value;
    }
    parts.Other += left; // cash, or anything the bank did not itemise
  }

  // A share of the whole only makes sense when nothing is negative.
  const drawable = total > 0 && Object.values(parts).every((v) => v >= 0);
  const shown = Object.entries(parts).filter(([, v]) => v !== 0);
  $('inv-bar').hidden = !drawable;
  $('inv-bar').setAttribute('aria-label', shown.map(([k, v]) => `${k} ${percent(v, total)}`).join(', '));
  $('inv-bar').replaceChildren(...shown.map(([k, v]) => {
    const seg = el('span');
    seg.dataset.kind = k;
    seg.style.flexGrow = String(v);
    return seg;
  }));
  $('inv-legend').replaceChildren(...shown.map(([k, v]) => {
    const li = el('li');
    const dot = el('span', 'dot');
    dot.dataset.kind = k;
    const name = el('span', 'legend-name', k);
    if (drawable) name.append(' ', el('span', 'muted', percent(v, total)));
    li.append(dot, name, el('span', 'amount plain', money(v)));
    return li;
  }));
}

function renderGroups(accounts) {
  $('groups').replaceChildren(...GROUPS.flatMap((g) => {
    const mine = accounts.filter((a) => a.group === g);
    if (!mine.length) return [];
    const ul = el('ul', 'rows');
    ul.append(...mine.map((a) => {
      const li = el('li');
      const link = el('a', 'row');
      link.href = accountHref(a);
      link.append(badge(a), label(a.name, subtitle(a)), balanceNode(a));
      li.append(link);
      return li;
    }));
    return [el('h3', '', g), ul];
  }));
  $('total').textContent = money(sum(accounts));

  const foreign = accounts.some((a) => a.balance !== null && !countable(a));
  $('total-note').hidden = !foreign;
  $('total-note').textContent = 'Accounts that are not in US dollars are left out of the totals.';
}

function widget(a) {
  const card = el('section', 'panel widget');
  const head = el('a', 'row widget-head');
  head.href = accountHref(a);
  head.append(badge(a), label(a.name, subtitle(a)), balanceNode(a));

  const body = a.transactions.length ? el('ul', 'rows') : el('p', 'muted small', 'No recent transactions.');
  const recent = sortTxns(a.transactions).slice(0, WIDGET_ROWS);
  if (recent.length) body.append(...recent.map((t) => txnNode(t, a)));
  card.append(head, body);

  if (a.transactions.length > WIDGET_ROWS) {
    const more = el('a', 'link small', `See all ${a.transactions.length}`);
    more.href = accountHref(a);
    more.setAttribute('aria-label', `See all ${a.transactions.length} transactions for ${a.name}`);
    card.append(more);
  }
  return card;
}

/* ---------- one account ---------- */

function renderAccount(a) {
  $('a-title').replaceChildren(badge(a), label(a.name, subtitle(a)));
  $('a-balance').textContent = a.balance === null ? 'No balance' : money(a.balance, a);
  $('a-meta').textContent = a.asOf ? `As of ${moment(a.asOf)}` : '';

  $('a-holdings-panel').hidden = a.holdings.length === 0;
  $('a-holdings').replaceChildren(...[...a.holdings].sort((x, y) => y.value - x.value).map((h) => {
    const li = el('li', 'row');
    li.append(
      label(h.name || h.symbol || 'Holding', [h.symbol, h.shares && `${h.shares} shares`].filter(Boolean).join(' · ')),
      el('span', 'amount', money(h.value, a)),
    );
    return li;
  }));

  const txns = sortTxns(a.transactions);
  $('a-transactions').replaceChildren(...(txns.length
    ? txns.map((t) => txnNode(t, a))
    : [el('li', 'muted small', 'No recent transactions.')]));
}

/* ---------- edit ---------- */

function renderEdit() {
  $('edit-list').replaceChildren(...allAccounts().map((a) => {
    const box = el('fieldset', 'panel');
    box.append(el('legend', 'sr-only', a.given), label(a.given, a.org));

    const name = el('input');
    name.type = 'text';
    name.maxLength = 60;
    name.value = (prefs[a.id] || {}).name || '';
    name.placeholder = a.given;
    name.addEventListener('change', () => setPref(a.id, 'name', name.value.trim()));

    const group = el('select');
    group.append(...GROUPS.map((g) => new Option(g, g, false, g === a.group)));
    group.addEventListener('change', () => setPref(a.id, 'group', group.value));

    const hidden = el('input');
    hidden.type = 'checkbox';
    hidden.checked = a.hidden;
    hidden.addEventListener('change', () => setPref(a.id, 'hidden', hidden.checked));

    const field = (text, input, cls = 'field') => {
      const l = el('label', cls);
      l.append(el('span', '', text), input);
      return l;
    };
    box.append(field('Name', name), field('Group', group), field('Hide from dashboard and totals', hidden, 'check'));
    return box;
  }));
}

function setPref(id, key, value) {
  prefs[id] = { ...prefs[id], [key]: value };
  if (!value) delete prefs[id][key];
  writeJson(KEY_PREFS, prefs);
}

/* ---------- refresh and connection ---------- */

async function refresh() {
  if (!access || refreshing) return;
  const key = access;
  refreshing = true;
  message = '';
  route(false);

  const now = Date.now();
  // SimpleFIN allows 90 days at most. Later fetches only need recent weeks.
  const since = now - (data.fetchedAt ? 45 : 89) * DAY;
  // A long gap would leave a hole in the history, so fall back to the full window.
  const from = data.fetchedAt && now - data.fetchedAt > 30 * DAY ? now - 89 * DAY : since;
  data.triedAt = now;

  try {
    const { accounts, problems } = await fetchAccounts(key, from);
    if (access !== key) return; // disconnected while waiting
    data = {
      fetchedAt: now, triedAt: now, problems,
      accounts: mergeAccounts(data.accounts, accounts, from, problems.length > 0),
    };
  } catch (err) {
    if (access !== key) return;
    message = err instanceof ConnectError ? err.message : 'Something went wrong while updating. Showing the last saved numbers.';
    if (!(err instanceof ConnectError)) console.warn('Refresh failed.', err);
  } finally {
    refreshing = false;
    if (access === key && !writeJson(KEY_DATA, data)) message = 'This device is out of storage, so these numbers were not saved.';
    route(false);
  }
}

$('refresh').addEventListener('click', () => {
  const wait = MANUAL_REFRESH_MS - (Date.now() - data.triedAt);
  if (wait > 0 && !message) {
    message = `SimpleFIN limits how often this can update. Try again in ${Math.ceil(wait / 60000)} min.`;
    renderHome();
    message = '';
    return;
  }
  refresh();
});

function autoRefresh() {
  if (access && Date.now() - data.triedAt > AUTO_REFRESH_MS) refresh();
}

$('connect-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const error = $('connect-error');
  const submit = $('connect-submit');
  if (submit.disabled) return;
  error.hidden = true;
  submit.disabled = true;
  submit.textContent = 'Connecting…';
  try {
    const url = await claimToken($('token').value);
    localStorage.setItem(KEY_ACCESS, url);
    access = url;
    data = { fetchedAt: 0, triedAt: 0, accounts: [], problems: [] };
    $('token').value = '';
    location.hash = '#/';
    refresh();
  } catch (err) {
    error.textContent = err instanceof ConnectError ? err.message
      : 'The key could not be saved on this device. Create a new token and try again.';
    error.hidden = false;
  } finally {
    submit.disabled = false;
    submit.textContent = 'Connect';
  }
});

$('disconnect').addEventListener('click', () => {
  if (!confirm('Erase the key, balances and transactions from this device?')) return;
  for (const k of [KEY_ACCESS, KEY_DATA, KEY_PREFS]) localStorage.removeItem(k);
  access = '';
  message = '';
  prefs = {};
  data = { fetchedAt: 0, triedAt: 0, accounts: [], problems: [] };
  location.hash = '#/';
});

/* ---------- router ---------- */

function route(moved = true) {
  const hash = location.hash || '#/';
  let view = 'home';
  const m = hash.match(/^#\/a\/(.+)$/);
  if (m) {
    let id = '';
    try { id = decodeURIComponent(m[1]); } catch (err) { /* mangled link */ }
    const a = allAccounts().find((x) => x.id === id);
    if (!a) return void location.replace('#/');
    renderAccount(a);
    view = 'account';
  } else if (hash === '#/edit') {
    if (moved) renderEdit(); // a background refresh must not wipe what is being typed
    view = 'edit';
  } else if (hash === '#/connect') {
    $('connect-off').hidden = !!access;
    $('connect-on').hidden = !access;
    view = 'connect';
  } else {
    renderHome();
  }
  for (const v of ['home', 'account', 'edit', 'connect']) $(`view-${v}`).hidden = v !== view;
  if (moved) window.scrollTo(0, 0);
}

window.addEventListener('hashchange', () => route());
document.addEventListener('visibilitychange', () => { if (!document.hidden) autoRefresh(); });
route();
autoRefresh();

/* ---------- offline support ---------- */

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch((err) => {
      console.warn('Service worker registration failed; app still works online.', err);
    });
  });
}
