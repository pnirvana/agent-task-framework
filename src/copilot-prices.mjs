// GitHub's list prices of the models through Copilot, to estimate the AI credits of a call
// Copilot did not count (docs/plans-workspace-design.md, Usage). The source: GitHub's docs page
// "Models and pricing for GitHub Copilot" as markdown, one table per provider, in dollars per
// 1M tokens (input, cached input, cache write, output), a model with a long-context tier in
// two rows by its input size. Kept parsed on this machine ($XDG_STATE_HOME/atf/copilot-prices.json,
// with the day it was read), read again at most once a day; a read that fails keeps the copy
// there is. ATF_COPILOT_PRICES_URL another place to read it from (a mirror); empty: never read.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PRICES_URL = 'https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing.md';
const DAY = 24 * 3600e3;
const RETRY = 3600e3; // after a read that failed
const CREDITS_PER_USD = 100; // 1 AI credit = $0.01

const pricesPath = (env = process.env) => path.join(env.XDG_STATE_HOME || path.join(os.homedir(), '.local/state'), 'atf', 'copilot-prices.json');

/** A model's name or id as both are matched: "GPT-5.6 Luna", "gpt-5.6-luna", "copilot/gpt-5.6-luna" → "gpt-5-6-luna". Pure (tested). */
export function modelKey(s) {
  return String(s ?? '')
    .replace(/\[\^[^\]]*\]/g, '') // a footnote's marker
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1') // a link: its text
    .replace(/[*_`]/g, ' ')
    .replace(/^.*\//, '') // a provider's prefix
    .toLowerCase()
    .trim()
    .replace(/[\s.:/]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

const dollars = (s) => {
  const m = /^\$\s*([\d,]*\.?\d+)$/.exec(String(s ?? '').trim());
  return m ? Number(m[1].replace(/,/g, '')) : null;
};
const tokensIn = (s) => {
  const m = /^([\d,.]+)\s*([KM]?)$/i.exec(String(s).trim());
  return m ? Number(m[1].replace(/,/g, '')) * ({ k: 1e3, m: 1e6 }[m[2].toLowerCase()] ?? 1) : null;
};
/** A tier's threshold on the input tokens: "≤ 200K" → {max: 200000}, "> 200K" → {over: 200000}; "Not applicable": {}. */
const threshold = (s) => {
  const m = /^(≤|<=|<|>|≥|>=)\s*(.+)$/.exec(String(s ?? '').trim());
  const n = m ? tokensIn(m[2]) : null;
  if (n == null) return {};
  return m[1] === '>' || m[1] === '≥' || m[1] === '>=' ? { over: n } : { max: n };
};

/**
 * The page's price tables: {models: {key: {name, provider, tiers: [{max?, over?, input,
 * cachedInput, cacheWrite, output}]}}}, dollars per 1M tokens, null where it has none. A table
 * counts with Model, Input and Output columns (not the image models': text and image input).
 * Pure (tested).
 */
export function parsePriceList(md) {
  const models = {};
  let provider = null;
  let cols = null;
  const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
  for (const line of String(md ?? '').split('\n')) {
    const h = /^#{2,4}\s+(.+?)\s*$/.exec(line);
    if (h) (provider = h[1]), (cols = null);
    if (!line.trim().startsWith('|')) {
      cols = null; // a table ends
      continue;
    }
    const c = cells(line);
    const names = c.map((x) => x.toLowerCase());
    if (names[0] === 'model') {
      // its header: a table of prices per token has Input and Output (the image models': text and image input)
      const at = (n) => names.indexOf(n);
      cols = at('input') > 0 && at('output') > 0 ? { input: at('input'), cachedInput: at('cached input'), cacheWrite: at('cache write'), output: at('output'), threshold: names.findIndex((n) => n.startsWith('threshold')) } : null;
      continue;
    }
    if (!cols) continue;
    if (c.every((x) => !x || /^:?-+:?$/.test(x))) continue; // its rule, a spacer row
    const key = modelKey(c[0]);
    const tier = { ...threshold(c[cols.threshold]), input: dollars(c[cols.input]), cachedInput: dollars(c[cols.cachedInput]), cacheWrite: dollars(c[cols.cacheWrite]), output: dollars(c[cols.output]) };
    if (!key || tier.input == null || tier.output == null) continue;
    (models[key] ??= { name: c[0].replace(/\[\^[^\]]*\]/g, '').trim(), provider, tiers: [] }).tiers.push(tier);
  }
  return { models };
}

/** A model's entry in the list, by its id ("claude-sonnet-4.6", "copilot/gpt-6-luna-2026-05-01"), or null. Pure (tested). */
export function priceOf(list, model) {
  const ms = list?.models;
  if (!ms || !model) return null;
  const k = modelKey(model);
  return ms[k] ?? ms[k.replace(/-\d{4}-\d{2}-\d{2}$|-\d{8}$/, '')] ?? ms[k.replace(/-preview$/, '')] ?? null;
}

export const KINDS = [
  ['input', 'input'],
  ['cacheRead', 'cachedInput'],
  ['cacheWrite', 'cacheWrite'],
  ['output', 'output'],
]; // a record's token kind, its price's column

/**
 * A call at a model's list prices: its tier by its input tokens (all of it: cached and not),
 * cache writes at the input price where the model has none for them: {tier: {max?, over?},
 * prices: {input, cacheRead, cacheWrite, output} ($ per 1M tokens), credits: per kind, total},
 * or null (no entry). Pure (tested).
 */
export function priceCall(entry, rec) {
  if (!entry?.tiers?.length) return null;
  const size = (rec.input || 0) + (rec.cacheRead || 0) + (rec.cacheWrite || 0);
  const t = entry.tiers.find((x) => (x.max == null || size <= x.max) && (x.over == null || size > x.over)) ?? entry.tiers[0];
  const prices = Object.fromEntries(KINDS.map(([k, col]) => [k, t[col] ?? t.input]));
  const credits = Object.fromEntries(KINDS.map(([k]) => [k, (((rec[k] || 0) * prices[k]) / 1e6) * CREDITS_PER_USD]));
  return { tier: { ...(t.max != null ? { max: t.max } : {}), ...(t.over != null ? { over: t.over } : {}) }, prices, credits, total: KINDS.reduce((a, [k]) => a + credits[k], 0) };
}
/** A call's AI credits at a model's list prices, or null. Pure (tested). */
export const creditsAt = (entry, rec) => priceCall(entry, rec)?.total ?? null;

// Node's fetch uses the system's proxy when this process started with NODE_USE_ENV_PROXY=1
// (atf-web starts its server so, then takes it out of its environment: as it was at the start)
const PROXY_ON = process.env.NODE_USE_ENV_PROXY === '1';
const TLS = /CERT|SELF_SIGNED|UNABLE_TO|ERR_TLS|DEPTH_ZERO/;
const ROUTE = /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT/;
/**
 * Why a fetch failed, in words a person can act on: Node's own says "fetch failed", its cause
 * (a code: a certificate not trusted, a name not found, no route) is what tells. Pure (tested).
 */
export function fetchError(e, env = process.env) {
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'no answer in time';
  const c = e?.cause;
  const code = c?.code ?? e?.code ?? '';
  const what = [code, c?.message && c.message !== code ? c.message : ''].filter(Boolean).join(': ') || e?.message || String(e);
  const proxy = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'].find((k) => env[k]);
  const hint = TLS.test(code)
    ? 'a certificate Node does not trust (a proxy that inspects TLS? give Node its CA: NODE_EXTRA_CA_CERTS)'
    : ROUTE.test(code)
      ? !proxy
        ? 'no way to the host from here (DNS, a firewall, a proxy?)'
        : env.NODE_USE_ENV_PROXY === '1' || (env === process.env && PROXY_ON)
          ? `through the proxy (${proxy}), which did not let it through (its password? NO_PROXY?)`
          : Number(process.versions.node.split('.')[0]) < 24
            ? `no direct way out; ${proxy} is set, and Node ${process.version} cannot send fetch through it (Node 24+ can: atf-web then does)`
            : `no direct way out; ${proxy} is set, and this process was started without the proxy for Node's fetch (atf-web started by an older atf-web: atf-web stop, then atf-web)`
      : '';
  return hint ? `${what} — ${hint}` : what;
}

/** The list as last read on this machine: {url, fetched, tried, models}, or null. */
export function loadPrices(env = process.env) {
  try {
    return JSON.parse(fs.readFileSync(pricesPath(env), 'utf8'));
  } catch {
    return null;
  }
}
function save(data, env) {
  const p = pricesPath(env);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(`${p}.${process.pid}.tmp`, JSON.stringify(data));
  fs.renameSync(`${p}.${process.pid}.tmp`, p);
}

/**
 * Read the list again if the copy here is a day old (or there is none), and keep it. A read that
 * fails (or a page without a table) keeps the copy, and is tried again after an hour. Never
 * throws; resolves to 'fresh' (no read needed), 'read', 'failed' or 'off'.
 */
export async function refreshPrices({ env = process.env, fetchFn = globalThis.fetch, now = Date.now(), timeoutMs = 15e3 } = {}) {
  const url = env.ATF_COPILOT_PRICES_URL ?? PRICES_URL;
  if (!url) return 'off';
  const have = loadPrices(env);
  if (have?.url === url && now - Date.parse(have.fetched) < DAY) return 'fresh';
  if (have?.tried && now - Date.parse(have.tried) < RETRY) return 'failed';
  try {
    save({ ...(have ?? {}), tried: new Date(now).toISOString() }, env); // one read at a time, also from other processes
    const r = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'text/markdown, text/plain' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const { models } = parsePriceList(await r.text());
    if (Object.keys(models).length < 1) throw new Error('no price table on the page');
    save({ url, fetched: new Date(now).toISOString(), models }, env);
    return 'read';
  } catch (e) {
    try {
      save({ ...(loadPrices(env) ?? {}), tried: new Date(now).toISOString(), error: fetchError(e, env) }, env); // why, for whoever looks
    } catch {}
    return 'failed';
  }
}
