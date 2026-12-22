// The top bar's meters: how much of a subscription's allowance is used (docs/webui-design.md,
// Usage). One source so far, Copilot: GitHub's own answer to its editors
// (api.github.com/copilot_internal/user, undocumented: what VS Code reads), asked with the
// Copilot login a harness on this machine saved (pi's, else opencode's; only its
// github-copilot entry is read). Asked at most every 5 minutes; the token never leaves the
// server except to GitHub; the page gets the numbers only. [web] quota = false: not asked.
// Others (Codex's, Claude's 5-hour and weekly windows) can join as more sources.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchError } from '../../src/copilot-prices.mjs';

const EVERY = 5 * 60e3;
const URL_ = 'https://api.github.com/copilot_internal/user'; // ATF_COPILOT_QUOTA_URL: another (tests)

/** Where a harness keeps its Copilot login: pi's, then opencode's. */
function loginFiles(env = process.env) {
  const data = env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share');
  return [path.join(env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi/agent'), 'auth.json'), path.join(data, 'opencode/auth.json')];
}
function copilotToken(env) {
  for (const f of loginFiles(env)) {
    try {
      const e = JSON.parse(fs.readFileSync(f, 'utf8'))?.['github-copilot'];
      const t = e?.refresh || e?.access; // the GitHub token (not the short-lived Copilot one)
      if (typeof t === 'string' && /^gh[uop]_/.test(t)) return t;
    } catch {}
  }
  return null;
}

/**
 * GitHub's answer as a meter (pure, tested): the allowance that counts: premium (credits) if
 * the plan has one, else chat. {source, plan, used, limit, unlimited, percentLeft, reset,
 * overage, exhausted, unit} or null.
 */
export function copilotMeter(j) {
  const q = j?.quota_snapshots;
  if (!q) return null;
  const has = (s) => s && (s.unlimited || s.entitlement > 0);
  const s = has(q.premium_interactions) ? q.premium_interactions : has(q.chat) ? q.chat : null;
  if (!s) return null;
  const tokens = !!(s.token_based_billing ?? j.token_based_billing);
  const used = Number.isFinite(s.credits_used) ? s.credits_used : s.unlimited ? null : Math.max(0, (s.entitlement ?? 0) - (s.quota_remaining ?? s.remaining ?? 0));
  return {
    source: 'copilot',
    label: 'Copilot',
    plan: j.access_type_sku ?? j.copilot_plan ?? null,
    quota: s.quota_id ?? null,
    unit: tokens ? 'credits' : 'requests',
    used,
    limit: s.unlimited ? null : (s.entitlement ?? null),
    unlimited: !!s.unlimited,
    percentLeft: Number.isFinite(s.percent_remaining) ? s.percent_remaining : null,
    reset: j.quota_reset_date_utc ?? j.quota_reset_date ?? null,
    overage: !!s.overage_permitted,
    exhausted: s.has_quota === false && !s.unlimited,
    at: s.timestamp_utc ?? null,
  };
}

/**
 * The meters, asked again after 5 minutes (or `force`); an error is kept as such. `view()`: how
 * the page shows them ([web] quota_view: 'bar' or 'pie'), said with each answer, so a change
 * applies without asking GitHub.
 */
export function quotaSource({ env = process.env, fetchFn = globalThis.fetch, enabled = () => true, view = () => 'bar' } = {}) {
  let last = null; // {at, meters, error}
  let asking = null;
  async function ask() {
    const token = copilotToken(env);
    if (!token) return { at: Date.now(), meters: [], none: 'no Copilot login of pi or opencode on this machine' };
    try {
      const r = await fetchFn(env.ATF_COPILOT_QUOTA_URL || URL_, { headers: { Authorization: `token ${token}`, 'X-GitHub-Api-Version': '2025-04-01', Accept: 'application/json', 'User-Agent': 'atf-web' }, signal: AbortSignal.timeout(10e3) });
      if (!r.ok) return { at: Date.now(), meters: [], error: `GitHub answered ${r.status}` };
      const m = copilotMeter(await r.json());
      return { at: Date.now(), meters: m ? [m] : [], ...(m ? {} : { none: 'GitHub says no allowance for this login' }) };
    } catch (e) {
      return { at: Date.now(), meters: [], error: e.name === 'TimeoutError' ? 'GitHub did not answer' : fetchError(e, env) };
    }
  }
  return async function get({ force = false } = {}) {
    if (!enabled()) return { off: true, meters: [] };
    const shown = () => ({ ...last, view: view() === 'pie' ? 'pie' : 'bar' });
    if (!force && last && Date.now() - last.at < EVERY) return shown();
    asking ??= ask().finally(() => (asking = null));
    last = await asking;
    return shown();
  };
}
