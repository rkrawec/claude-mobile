'use strict';

/* Everything that knows where the numbers come from. The rest of the app only
   sees the shape below, so changing data provider means changing this file.

   Money is whole cents. Times are milliseconds. */

/** @typedef {{id: string, at: number, amount: number, text: string, pending: boolean}} Txn */
/** @typedef {{symbol: string, name: string, shares: string, value: number}} Holding */
/** @typedef {{id: string, name: string, org: string, currency: string,
 *             balance: number|null, asOf: number, stale: boolean,
 *             holdings: Holding[], transactions: Txn[]}} Account */

const DAY = 86400000;
const MAX_TXNS = 500; // per account, so storage cannot grow without limit

/** "1234.50" to 123450. Null when there is no usable number. */
function toCents(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.round(n * 100) : null;
}

const str = (v) => (typeof v === 'string' ? v : '');
const list = (v) => (Array.isArray(v) ? v : []);
const ms = (epoch) => (Number(epoch) > 0 ? Number(epoch) * 1000 : 0);

/* ---------- SimpleFIN ---------- */

class ConnectError extends Error {}

function isSimplefin(url) {
  return url.protocol === 'https:' && url.hostname.endsWith('.simplefin.org');
}

/** Trade a one-time setup token for the long-lived read-only access URL. */
async function claimToken(raw) {
  let url;
  try {
    url = new URL(atob(raw.replace(/\s/g, '')));
  } catch (err) {
    throw new ConnectError('That is not a setup token. Copy the whole token from SimpleFIN and try again.');
  }
  if (!isSimplefin(url)) throw new ConnectError('That token does not point to SimpleFIN, so it was not used.');

  let res;
  try {
    res = await fetch(url, { method: 'POST' });
  } catch (err) {
    throw new ConnectError('Could not get an answer from SimpleFIN. The token may already be used up, so create a new one before trying again.');
  }
  if (res.status === 403) {
    throw new ConnectError('SimpleFIN says this token was already used. If that was not you, disable it there, then create a new one.');
  }
  if (!res.ok) throw new ConnectError(`SimpleFIN refused the token (error ${res.status}). Try again later.`);

  const access = (await res.text()).trim();
  let parsed;
  try { parsed = new URL(access); } catch (err) { parsed = null; }
  if (!parsed || !isSimplefin(parsed) || !parsed.username) {
    throw new ConnectError('SimpleFIN sent back something unexpected. Create a new token and try again.');
  }
  return access;
}

/** Fetch every account. Returns { accounts, problems }. */
async function fetchAccounts(access, since) {
  const url = new URL(access);
  // Browsers refuse to fetch a URL with a password in it, so send it as a header.
  const auth = btoa(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`);
  url.username = '';
  url.password = '';
  url.pathname = `${url.pathname.replace(/\/$/, '')}/accounts`;
  url.search = new URLSearchParams({
    version: '2', pending: '1', 'start-date': String(Math.floor(since / 1000)),
  });

  let res;
  try {
    res = await fetch(url, { headers: { Authorization: `Basic ${auth}` }, cache: 'no-store' });
  } catch (err) {
    throw new ConnectError('Could not reach SimpleFIN. Showing the last saved numbers.');
  }
  if (res.status === 403) throw new ConnectError('SimpleFIN no longer accepts this key. Disconnect, then connect with a new token.');
  if (res.status === 402) throw new ConnectError('SimpleFIN says a payment is due. Check your account there.');
  if (!res.ok) throw new ConnectError(`SimpleFIN had a problem (error ${res.status}). Showing the last saved numbers.`);

  let body;
  try { body = await res.json(); } catch (err) { body = null; }
  if (!body || !Array.isArray(body.accounts)) {
    throw new ConnectError('SimpleFIN sent back something unexpected. Showing the last saved numbers.');
  }
  return parseAccountSet(body);
}

function parseAccountSet(body) {
  const conns = new Map(list(body.connections).filter(Boolean).map((c) => [c.conn_id, c]));
  const accounts = list(body.accounts).filter((a) => a && a.id).map((a) => {
    const conn = conns.get(a.conn_id) || {};
    const org = a.org || {}; // protocol v1 put the bank here
    return {
      id: `${a.conn_id || org.id || org.domain || ''}|${a.id}`,
      name: str(a.name) || 'Account',
      org: str(conn.org_name) || str(conn.name) || str(org.name) || str(org.domain),
      currency: /^[A-Z]{3}$/.test(a.currency) ? a.currency : 'USD',
      // An unrecognised currency is a custom one, so it must not be summed as dollars.
      custom: typeof a.currency === 'string' && !/^[A-Z]{3}$/.test(a.currency),
      balance: toCents(a.balance),
      asOf: ms(a['balance-date']),
      stale: false,
      holdings: list(a.holdings).filter(Boolean).map((h) => ({
        symbol: str(h.symbol),
        name: str(h.description),
        shares: String(h.shares ?? ''),
        value: toCents(h.market_value) ?? 0,
      })),
      transactions: list(a.transactions).filter((t) => t && t.id).map((t) => ({
        id: String(t.id),
        at: ms(t.transacted_at) || ms(t.posted),
        amount: toCents(t.amount) ?? 0,
        text: str(t.description) || str(t.payee) || 'Transaction',
        pending: t.pending === true || !ms(t.posted),
      })),
    };
  });

  const errs = list(body.errlist).length
    ? list(body.errlist).map((e) => str(e && e.msg))
    : list(body.errors).map((e) => str(e && e.msg ? e.msg : e));
  return { accounts, problems: [...new Set(errs.filter(Boolean))] };
}

/** Fold a fresh fetch into what is saved, keeping history older than the fetch
    window and any account a failing bank left out of the answer. */
function mergeAccounts(saved, fresh, since, hadProblems) {
  const old = new Map(saved.map((a) => [a.id, a]));
  const merged = fresh.map((a) => {
    const prev = old.get(a.id);
    old.delete(a.id);
    const seen = new Set(a.transactions.map((t) => t.id));
    const kept = prev
      ? prev.transactions.filter((t) => !t.pending && t.at < since && !seen.has(t.id))
      : [];
    return { ...a, transactions: sortTxns([...a.transactions, ...kept]).slice(0, MAX_TXNS) };
  });
  if (hadProblems) for (const a of old.values()) merged.push({ ...a, stale: true });
  return merged;
}

/** Newest first, with undated pending items on top. */
function sortTxns(txns) {
  return [...txns].sort((a, b) => (b.at || Infinity) - (a.at || Infinity) || 0);
}

/* ---------- classification ---------- */

const GROUPS = ['Brokerage', 'Retirement', 'Savings', 'Checking', 'Credit cards', 'Other'];
const INVESTED = new Set(['Brokerage', 'Retirement']);

/** Best guess from the name, since SimpleFIN does not say what kind of account
    it is. The edit screen overrides it. */
function guessGroup(a) {
  const n = a.name.toLowerCase();
  if (/\bira\b|401|403|457|retire|pension/.test(n)) return 'Retirement';
  if (/brokerage|stock|health savings|\bhsa\b|invest|\btod\b/.test(n)) return 'Brokerage';
  if (/checking|bill ?pay/.test(n)) return 'Checking';
  if (/saving|money market|\bcd\b/.test(n)) return 'Savings';
  if (/card|visa|mastercard|amex|venture|quicksilver|savor/.test(n)) return 'Credit cards';
  if (/fidelity|e\*?trade|schwab|vanguard|morgan stanley|robinhood/i.test(a.org)) {
    // A plan named after the employer rather than "401(k)" is common here.
    return /\b(plan|corp|corporation|inc|company)\b/.test(n) ? 'Retirement' : 'Brokerage';
  }
  if (a.holdings.length) return 'Brokerage';
  return 'Other';
}

/** Funds, Stocks or Other. Also a guess, from the ticker and description. */
function holdingKind(h) {
  const s = h.symbol.toUpperCase().replace(/\*+$/, '');
  const n = h.name.toLowerCase();
  if (/money market|\bcash\b|core position|treasury only|bank deposit/.test(n) || /^[A-Z]{3}XX$/.test(s)) return 'Other';
  if (/\bfunds?\b|\betf\b|index|\btrust\b|target|\b20[2-7]\d\b|ishares|vanguard|spdr/.test(n) || /^[A-Z]{4}X$/.test(s)) return 'Funds';
  if (/^[A-Z]{1,5}([.\/-][A-Z])?$/.test(s)) return 'Stocks';
  return 'Other';
}

/* ---------- sample ---------- */

/** Invented accounts at invented banks. This repo is public: never put real
    names, numbers or balances here. */
function sampleAccounts() {
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  const acct = (id, name, org, balance, txns, holdings = []) => ({
    id: `sample|${id}`, name, org, currency: 'USD', custom: false, balance,
    asOf: noon.getTime(), stale: false,
    holdings: holdings.map(([symbol, hname, shares, value]) => ({ symbol, name: hname, shares, value })),
    transactions: txns.map(([ago, text, amount, pending], i) => ({
      id: `${id}-${i}`, at: noon.getTime() - ago * DAY, amount, text, pending: !!pending,
    })),
  });

  return [
    acct('1', 'Individual', 'Northwind Invest · 1111', 6250000, [
      [2, 'Dividend: Total Market Index Fund', 14218], [2, 'Reinvestment: Total Market Index Fund', -14218],
      [9, 'Transfer from checking', 50000], [10, 'Bought Total Market Index Fund', -50000],
      [23, 'Transfer from checking', 50000], [24, 'Bought International Index Fund', -50000],
    ], [['TMIFX', 'Total Market Index Fund', '310.250', 5100000], ['INIFX', 'International Index Fund', '88.100', 1020000], ['CASXX', 'Money Market', '1300', 130000]]),
    acct('2', 'Stock Plan', 'Harbor Trade · 2222', 415000, [
      [6, 'Shares vested: EXMP', 62000], [6, 'Shares withheld for tax: EXMP', -21700], [41, 'Dividend: EXMP', 1840],
    ], [['EXMP', 'Example Company', '25', 415000]]),
    acct('3', 'Health Savings Account', 'Northwind Invest · 3333', 380000, [
      [4, 'Payroll contribution', 12500], [12, 'Pharmacy reimbursement', -2460], [18, 'Payroll contribution', 12500],
    ], [['TMIFX', 'Total Market Index Fund', '18.400', 302000], ['CASXX', 'Money Market', '780', 78000]]),
    acct('4', 'Workplace 401(k)', 'Northwind Invest · 4444', 4875000, [
      [4, 'Employee contribution', 45000], [4, 'Employer match', 22500], [18, 'Employee contribution', 45000],
      [18, 'Employer match', 22500], [30, 'Plan recordkeeping fee', -875],
    ], [['', 'Target Retirement 2060 Fund', '1420.118', 4875000]]),
    acct('5', 'Roth IRA', 'Northwind Invest · 5555', 1830000, [
      [15, 'Contribution', 30000], [16, 'Bought Total Market Index Fund', -30000],
    ], [['TMIFX', 'Total Market Index Fund', '111.300', 1830000]]),
    acct('6', 'Performance Savings', 'Juniper Bank · 6666', 720000, [
      [1, 'Transfer from checking', 25000], [29, 'Monthly interest', 2105], [31, 'Transfer from checking', 25000],
    ]),
    acct('7', 'Everyday Checking', 'Juniper Bank · 7777', 345000, [
      [0, 'Corner Market', -4312, true], [1, 'Transfer to savings', -25000], [2, 'Electric company', -8840],
      [4, 'Payroll deposit', 210000], [5, 'Coffee shop', -575], [6, 'Transit pass', -3300], [8, 'Neighborhood Pizza', -2895],
    ]),
    acct('8', 'BillPay Account', 'Maple Rewards · 8888', null, [
      [28, 'Rent payment', -150000], [59, 'Rent payment', -150000],
    ]),
  ];
}
