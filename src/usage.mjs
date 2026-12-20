// What the agents' model calls used: tokens always; a cost where the subscription has one,
// in its own unit (docs/plans-workspace-design.md, Usage):
//   credits  Copilot (token-based billing, 1 credit = $0.01): exact from Copilot's response,
//            else estimated from the tokens at GitHub's list prices (src/copilot-prices.mjs)
//   usd      pay as you go (an API key): what the harness reports a call cost
//   (none)   a flat subscription (ChatGPT/Codex, Claude): tokens only
// Units are never added to each other.
//
// Two layers:
//   1. Each call: the harness adapters (pi, opencode, Copilot) call recordUsage() from inside
//      the agent (ATF_DIR, ATF_PLAN, ATF_ACTOR): a line in <plan>/usage/<actor>.jsonl, local
//      to this machine, one writer per file.
//   2. In the plan's log, for everyone (a shared plan syncs it): a plan.usage event with what
//      an agent used since its last one, per model, added to a transaction (src/store.mjs,
//      usageDrafts) when a worker's step or task status changes, whenever a coordinator
//      writes to the plan (tagged with the task that write is about), and as a fallback when
//      an agent's session ends or it has not written for an hour (flushUsage). What was put
//      in the log: up to <actor>.at (a byte offset) of its file.
import fs from 'node:fs';
import path from 'node:path';
import { KINDS, loadPrices, priceCall, priceOf } from './copilot-prices.mjs';

export const NANO = 1e9; // nano-AIU in one AI credit
export const UNITS = ['credits', 'usd'];
const TOKENS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'];
const safeName = (s) => String(s).replace(/[^\w.@-]+/g, '_');

export const usageDir = (root, planId) => path.join(root, 'plans', planId, 'usage');
const callsPath = (root, planId, actor) => path.join(usageDir(root, planId), `${safeName(actor)}.jsonl`);
const markPath = (root, planId, actor) => path.join(usageDir(root, planId), `${safeName(actor)}.at`);

/** A provider (or a harness's own) that bills in Copilot credits. */
export const isCopilot = (provider) => /copilot/i.test(String(provider ?? ''));

/**
 * How a provider bills: 'credits' (Copilot), 'usd' (pay as you go), or null (a flat
 * subscription: tokens only). [usage.providers] in the config says it per provider id;
 * else Copilot's are credits, a call the harness priced is usd. Pure (tested).
 */
// providers that are a flat subscription whatever their harness prices a call at (pi prices
// every model it knows): ChatGPT's (Codex)
const SUBSCRIPTIONS = /^(openai-codex|chatgpt|codex)$/i;
export function billingOf(provider, { usd = null, providers = {} } = {}) {
  const set = providers?.[provider];
  if (set === 'credits' || set === 'usd') return set;
  if (set === 'subscription' || set === 'tokens') return null;
  if (isCopilot(provider)) return 'credits';
  if (SUBSCRIPTIONS.test(String(provider ?? ''))) return null;
  return usd > 0 ? 'usd' : null;
}

/** One model call as a record: tokens (missing: 0), credits exact or null, usd as reported, ms how long it took (if known). Pure (tested). */
export function usageRecord(o) {
  const tok = Object.fromEntries(TOKENS.map((k) => [k, Math.max(0, Math.round(Number(o.tokens?.[k]) || 0))]));
  const credits = Number.isFinite(o.nanoAiu) ? o.nanoAiu / NANO : Number.isFinite(o.credits) ? o.credits : null;
  return {
    ts: o.ts ?? new Date().toISOString(),
    harness: o.harness ?? null,
    provider: o.provider ?? null,
    model: o.model ?? null,
    ...tok,
    credits,
    ...(Number.isFinite(o.usd) && o.usd > 0 ? { usd: o.usd } : {}),
    ...(Number.isFinite(o.premium) ? { premium: o.premium } : {}),
    ...(Number.isFinite(o.ms) && o.ms >= 0 ? { ms: Math.round(o.ms) } : {}), // model time: the call's, start to end
  };
}

/** Record one model call of this agent (from its environment). Never throws: usage is worth less than the agent's work. */
export function recordUsage(o, env = process.env) {
  try {
    const root = o.root ?? env.ATF_DIR;
    const planId = o.plan ?? env.ATF_PLAN;
    const actor = o.actor ?? env.ATF_ACTOR;
    if (!root || !planId || !actor) return null;
    const rec = usageRecord({ ...o, harness: o.harness ?? env.ATF_AGENT_KIND ?? null });
    if (!TOKENS.some((k) => rec[k]) && rec.credits == null) return null; // failed before it used anything
    fs.mkdirSync(usageDir(root, planId), { recursive: true });
    fs.appendFileSync(callsPath(root, planId, actor), JSON.stringify(rec) + '\n');
    return rec;
  } catch {
    return null;
  }
}

/** An actor's calls not in the plan's log yet: {calls, end} (end: the offset to mark), complete lines only. */
export function pendingCalls(root, planId, actor) {
  let from = 0;
  try {
    from = Number(fs.readFileSync(markPath(root, planId, actor), 'utf8')) || 0;
  } catch {}
  let buf;
  try {
    const fd = fs.openSync(callsPath(root, planId, actor), 'r');
    try {
      const size = fs.fstatSync(fd).size;
      if (size <= from) return { calls: [], end: from };
      buf = Buffer.alloc(size - from);
      fs.readSync(fd, buf, 0, buf.length, from);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { calls: [], end: from };
  }
  const last = buf.lastIndexOf(10); // "\n": a line still being written waits for the next time
  if (last < 0) return { calls: [], end: from };
  const calls = [];
  for (const l of buf.subarray(0, last).toString('utf8').split('\n'))
    if (l.trim())
      try {
        const c = JSON.parse(l);
        if (c && typeof c === 'object' && !Array.isArray(c)) calls.push(c); // a call's record, nothing else
      } catch {}
  return { calls, end: from + last + 1 };
}
const markCalls = (root, planId, actor, end) => {
  try {
    fs.writeFileSync(markPath(root, planId, actor), String(end));
  } catch {}
};
/** Actors with a calls file here. */
const localActors = (root, planId) => {
  try {
    return fs.readdirSync(usageDir(root, planId)).filter((f) => f.endsWith('.jsonl')).map((f) => f.slice(0, -6));
  } catch {
    return [];
  }
};

/**
 * A call's cost in its unit: {unit, amount, estimated} or null (tokens only: a flat
 * subscription, or Copilot credits of a model not on GitHub's price list here). Credits Copilot
 * counted win; else estimated at GitHub's list prices (`prices`, src/copilot-prices.mjs). Pure (tested).
 */
export function costOf(rec, { prices = null, providers = {} } = {}) {
  const unit = billingOf(rec.provider, { usd: rec.usd, providers });
  if (unit === 'usd') return rec.usd > 0 ? { unit, amount: rec.usd, estimated: false } : null;
  if (unit !== 'credits') return null;
  const at = priceCall(priceOf(prices, rec.model), rec); // at the list: the estimate, or beside Copilot's count
  if (Number.isFinite(rec.credits)) return { unit, amount: rec.credits, estimated: false, ...(at ? { at } : {}) };
  return at ? { unit, amount: at.total, estimated: true, at } : null;
}
/** What costOf prices with: the list as last read here, the config's providers. */
const pricing = (config = {}) => ({ prices: loadPrices(), providers: config.usage?.providers ?? {} });

// ---------- the plan's log: plan.usage events ----------

/**
 * Calls added up per model, as a plan.usage event carries them: {model: {provider, harness,
 * calls, input, output, cacheRead, cacheWrite, reasoning, credits, creditsEst, usd, unpriced, ms,
 * timed, listed}}. credits: exact; creditsEst: estimated here, when written, at GitHub's list
 * prices of the day `listed`; unpriced: calls of a credits/usd provider without a price; ms: model time of the `timed` calls (those
 * that know theirs). Pure (tested).
 */
export function perModel(calls, opts = {}) {
  const out = {};
  let before = opts.prev ? Date.parse(opts.prev) : NaN; // the actor's call before these (its last entry's end)
  for (const c of calls) {
    const m = (out[c.model || '?'] ??= { provider: c.provider ?? null, harness: c.harness ?? null, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 });
    m.calls++;
    for (const k of TOKENS) m[k] += c[k] || 0;
    if (Number.isFinite(c.ms)) (m.ms = (m.ms ?? 0) + c.ms), (m.timed = (m.timed ?? 0) + 1);
    const cost = costOf(c, opts);
    // after a pause: PAUSE_MS or more since the actor's previous call ended (its cache, likely
    // gone: written again). Its cache writes apart, in tokens and at the list's prices
    const end = Date.parse(c.ts);
    const gap = end - (c.ms || 0) - before;
    if (gap >= PAUSE_MS) {
      const q = (m.paused ??= { calls: 0, cacheWrite: 0, credits: 0, longest: 0 });
      q.calls++;
      q.cacheWrite += c.cacheWrite || 0;
      q.credits += cost?.at?.credits?.cacheWrite || 0;
      q.longest = Math.max(q.longest, gap);
    }
    if (Number.isFinite(end)) before = end;
    if (cost) {
      const k = cost.unit === 'credits' && cost.estimated ? 'creditsEst' : cost.unit;
      m[k] = (m[k] ?? 0) + cost.amount;
      if (k === 'creditsEst' && opts.prices?.fetched) m.listed = opts.prices.fetched.slice(0, 10);
      if (cost.at) addPriced(m, [pricedOf(c, cost, opts.prices?.fetched?.slice(0, 10) ?? null)]);
    } else if (billingOf(c.provider, { usd: c.usd, providers: opts.providers })) m.unpriced = (m.unpriced ?? 0) + 1;
  }
  return out;
}

/** A pause after which a call likely finds its cache gone (Anthropic's lasts about 5 minutes unused). */
export const PAUSE_MS = 5 * 60e3;

/** Calls after a pause added into a sum's (`paused`: {calls, cacheWrite, credits, longest}). Pure. */
export function addPaused(sum, q) {
  if (!q?.calls) return sum;
  const x = (sum.paused ??= { calls: 0, cacheWrite: 0, credits: 0, longest: 0 });
  x.calls += q.calls;
  x.cacheWrite += q.cacheWrite || 0;
  x.credits += q.credits || 0;
  x.longest = Math.max(x.longest, q.longest || 0);
  return sum;
}

// ---------- the breakdown: how its credits were worked out ----------

/**
 * A call's line of the breakdown: at which list's prices (`listed` its day), which tier, its
 * tokens and credits per kind; `exact`: GitHub counted it (its response said) (`reported`: its count; the
 * credits: what the list would give). Lines of the same list, tier and prices add up.
 */
function pricedOf(c, cost, listed) {
  const tok = Object.fromEntries(KINDS.map(([k]) => [k, c[k] || 0]));
  return { exact: !cost.estimated, listed, tier: cost.at.tier, prices: cost.at.prices, calls: 1, tokens: tok, credits: { ...cost.at.credits }, ...(cost.estimated ? {} : { reported: cost.amount }) };
}
const pricedKey = (x) => JSON.stringify([x.exact, x.listed, x.tier, x.prices]);
/** Lines of a breakdown added into a sum's (`priced`), each to its like. Pure. */
export function addPriced(sum, lines) {
  if (!lines?.length) return sum;
  const into = (sum.priced ??= []);
  for (const x of lines) {
    const y = into.find((q) => pricedKey(q) === pricedKey(x));
    if (!y) {
      into.push({ ...x, tokens: { ...x.tokens }, credits: { ...x.credits } });
      continue;
    }
    y.calls += x.calls;
    for (const [k] of KINDS) (y.tokens[k] += x.tokens[k] || 0), (y.credits[k] += x.credits[k] || 0);
    if (x.reported != null) y.reported = (y.reported ?? 0) + x.reported;
  }
  return sum;
}

/**
 * The step of task `t` going on at `ts`, as its history says by then: one started and not
 * finished (the latest), else the first not done yet (agents mostly check a step off without
 * starting it: `atf step T3 2`, the skill's way); null before its steps were declared, or after
 * the last is done. Pure (tested).
 */
export function stepAt(t, ts) {
  let declared = false;
  let started = null;
  const finished = new Set();
  for (const h of t?.history ?? []) {
    if (String(h.ts) > String(ts)) break;
    if (h.type === 'steps') declared = true;
    if (h.type !== 'step') continue;
    declared = true;
    if (h.status === 'in_progress') (started = h.step), finished.delete(h.step);
    else if (h.status === 'done' || h.status === 'skipped') {
      finished.add(h.step);
      if (started === h.step) started = null;
    } else finished.delete(h.step); // open again
  }
  if (started != null) return started;
  if (!declared) return null;
  return (t.steps ?? []).find((x) => !finished.has(x.n))?.n ?? null;
}

/**
 * Steps checked off together: consecutive "done" (or skipped) ticks of a task with no call of
 * its agents in between (no usage entry of it ending between them) cannot be told apart, the
 * work of all of them went to the first. {step number: its group's key "1..3"}, only steps in a
 * group of two or more. `entries`: the task's usage entries (plan.usage data). Pure (tested).
 */
export function stepGroups(t, entries) {
  const ticks = (t?.history ?? []).filter((h) => h.type === 'step' && (h.status === 'done' || h.status === 'skipped')).sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const ends = (entries ?? []).filter((e) => e.role !== 'coordinator').map((e) => String(e.to ?? e.from));
  const out = {};
  let group = [];
  const close = () => {
    if (group.length > 1) {
      const key = `${Math.min(...group)}..${Math.max(...group)}`;
      for (const n of group) out[n] = key;
    }
  };
  for (let i = 0; i < ticks.length; i++) {
    const prev = ticks[i - 1];
    const between = prev && ends.some((x) => x > String(prev.ts) && x < String(ticks[i].ts));
    if (!prev || between || group.includes(ticks[i].step)) close(), (group = []);
    group.push(ticks[i].step);
  }
  close();
  return out;
}

/** The leaf task an actor works on: the one it has in progress (the latest started), else the one it last started (in review, sent back), or null. */
const taskOf = (st, actor) => {
  const mine = Object.values(st.tasks).filter((t) => (t.assignee === actor || t.owner === actor) && !t.children?.length && t.started_at);
  const latest = (xs) => xs.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0]?.id ?? null;
  return latest(mine.filter((t) => t.status === 'in_progress')) ?? latest(mine);
};

/** The event for an actor's pending calls: on its task (a worker: with the step going on), or about a task (a coordinator). */
function eventFor(st, actor, role, calls, task, opts) {
  const t = task ? st.tasks[task] : null;
  const step = role !== 'coordinator' && t ? stepAt(t, calls.at(-1).ts) : null;
  // its previous call: where its last entry ended (a pause before the first of these, too)
  const prev = (st.usage ?? []).reduce((a, e) => (e.actor === actor && e.to && (!a || e.to > a) && e.to <= calls[0].ts ? e.to : a), null);
  return {
    type: 'plan.usage',
    data: { actor, role, ...(task ? { task } : {}), ...(step != null ? { step } : {}), from: calls[0].ts, to: calls.at(-1).ts, models: perModel(calls, { ...opts, prev }) },
  };
}

const isCoordinator = (st, id, role) => role === 'coordinator' || st.coordinator === id || st.actors?.[id]?.role === 'coordinator';

/**
 * The plan.usage drafts a transaction writes with its own (src/store.mjs transactLocal), and
 * what to mark once it is written. A worker's: when its step or its task's status changes
 * (by it, or by whoever moves its task); a coordinator's: whenever it writes, about the task
 * its first event is about. `actor` the writer {id, role}.
 */
export function usageDrafts({ root, planId, state, actor, drafts, config = {} }) {
  const out = [];
  const marks = [];
  if (!drafts.length || drafts.every((d) => d.type === 'plan.usage')) return { drafts: out, commit: () => {} };
  const opts = pricing(config);
  const take = (id, role, task) => {
    if (!id || marks.some((m) => m.id === id)) return;
    const { calls, end } = pendingCalls(root, planId, id);
    if (!calls.length) return;
    out.push(eventFor(state, id, role, calls, task, opts));
    marks.push({ id, end });
  };
  const coord = isCoordinator(state, actor.id, actor.role);
  if (coord) take(actor.id, 'coordinator', drafts.find((d) => d.task)?.task ?? null);
  for (const d of drafts) {
    if (d.type !== 'task.status' && d.type !== 'task.step') continue;
    const t = state.tasks[d.task];
    if (!t) continue;
    if (!coord) take(actor.id, actor.role ?? 'agent', d.task);
    for (const who of new Set([t.owner, t.assignee])) if (who && who !== actor.id) take(who, 'agent', d.task);
  }
  return { drafts: out, commit: () => marks.forEach((m) => markCalls(root, planId, m.id, m.end)) };
}

/**
 * Put an actor's pending calls in the plan's log now (its session ends; an hour without a
 * write): through `transact` (src/store.mjs), as `writer`. Never throws.
 */
export function flushUsage(transact, root, planId, actorId, writer, config = {}) {
  try {
    const { calls, end } = pendingCalls(root, planId, actorId);
    if (!calls.length) return false;
    const opts = pricing(config);
    transact(root, planId, writer, (st) => {
      const role = isCoordinator(st, actorId, writer.role) ? 'coordinator' : 'agent';
      return [eventFor(st, actorId, role, calls, role === 'coordinator' ? (writer.focus ?? null) : taskOf(st, actorId), opts)];
    });
    markCalls(root, planId, actorId, end);
    return true;
  } catch {
    return false;
  }
}

/** How long since an actor last put its usage in the log (its mark file's time), in ms; Infinity: never. */
export function sinceFlushed(root, planId, actor) {
  try {
    return Date.now() - fs.statSync(markPath(root, planId, actor)).mtimeMs;
  } catch {
    return Infinity;
  }
}

// ---------- adding up ----------

const blank = () => ({ calls: 0, tokens: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, credits: 0, creditsEst: 0, usd: 0, unpriced: 0, ms: 0, timed: 0 });
const FIELDS = Object.keys(blank());
function add(sum, m) {
  for (const k of FIELDS) if (k !== 'tokens') sum[k] += m[k] || 0;
  if (m.listed && !(sum.listed >= m.listed)) sum.listed = m.listed; // the latest list prices an estimate is at
  addPriced(sum, m.priced);
  addPaused(sum, m.paused);
  sum.tokens += (m.input || 0) + (m.output || 0) + (m.cacheRead || 0) + (m.cacheWrite || 0);
  return sum;
}
const into = (map, key, m) => add((map[key] ??= blank()), m);

/**
 * A plan's usage added up (pure, tested), from its plan.usage events (st.usage) and this
 * machine's calls not in the log yet (`pending`: [{actor, role, task, step, models}]): the
 * total; per task (its agents' work: steps, models, agents; and the coordination about it,
 * apart); the coordination about no task (plan); agents' calls on no task (loose); per model;
 * per agent (its harness, models, tasks, person); points: each entry's span of time and what it
 * used (coordination or not), for the view over time. Credits counted twice nowhere: credits exact, creditsEst estimated.
 */
export function summarizeUsage(entries, st = null) {
  const out = { total: blank(), tasks: {}, coordination: {}, plan: blank(), loose: blank(), models: {}, agents: {}, first: null, last: null, points: [] };
  // per task: its steps checked off together (one row: their work cannot be told apart)
  const groups = {};
  const groupOf = (id) => (groups[id] ??= st?.tasks?.[id] ? stepGroups(st.tasks[id], entries.filter((x) => x.task === id)) : {});
  for (const e of entries) {
    if (e.from && (!out.first || e.from < out.first)) out.first = e.from;
    if (e.to && (!out.last || e.to > out.last)) out.last = e.to;
    const coord = e.role === 'coordinator';
    // its span of time, for the view over time: [from, to] and what it used
    const pt = { from: e.from ?? e.to ?? null, to: e.to ?? e.from ?? null, coord, task: e.task ?? null, ...blank() };
    if (pt.to) out.points.push(pt);
    for (const [model, m] of Object.entries(e.models ?? {})) {
      add(out.total, m);
      add(pt, m);
      into(out.models, model, m).provider ??= m.provider ?? null;
      const a = into(out.agents, e.actor || '?', m);
      a.role ??= e.role ?? null;
      a.harness ??= m.harness ?? null;
      if (e.person) a.person ??= e.person;
      into((a.models ??= {}), model, m);
      if (e.task) (a.tasks ??= new Set()).add(e.task);
      // coordination and agents on no task: with their models and agents too (the view opens them)
      const apart = (x) => {
        add(x, m);
        into((x.models ??= {}), model, m);
        into((x.agents ??= {}), e.actor || '?', m).harness ??= m.harness ?? null;
      };
      if (coord) {
        apart(e.task ? (out.coordination[e.task] ??= blank()) : out.plan);
        continue;
      }
      if (!e.task) {
        apart(out.loose); // an agent's on no task (none started): not coordination
        continue;
      }
      const t = into(out.tasks, e.task, m);
      into((t.models ??= {}), model, m);
      into((t.agents ??= {}), e.actor || '?', m).harness ??= m.harness ?? null;
      // its steps: each with its models and agents; '-' outside its steps (before the first, none)
      // an entry without a step: worked out again from the task's history (written before a step
      // checked off without a start counted: all of it was "outside its steps")
      const n = e.step ?? (st?.tasks?.[e.task] ? stepAt(st.tasks[e.task], e.to ?? e.from) : null);
      const sp = into((t.steps ??= {}), n == null ? '-' : (groupOf(e.task)[n] ?? String(n)), m);
      into((sp.models ??= {}), model, m);
      into((sp.agents ??= {}), e.actor || '?', m);
    }
  }
  for (const a of Object.values(out.agents)) a.tasks = [...(a.tasks ?? [])];
  if (st) rollup(out, st);
  return out;
}

/** A parent's parts added up into it (its own agents' work: none), and their coordination into its. */
function rollup(sum, st) {
  for (const map of [sum.tasks, sum.coordination]) {
    const of = (id) => {
      const t = st.tasks[id];
      if (!t?.children?.length) return map[id] ?? null;
      const acc = blank();
      for (const k of t.children) {
        const s = of(k);
        if (s) add(acc, s);
      }
      if (map[id]) add(acc, map[id]); // its own (a coordinator's about it)
      return acc.calls ? (map[id] = { ...map[id], ...acc, parent: true }) : null;
    };
    for (const id of st.order ?? []) if (!st.tasks[id]?.parent) of(id);
  }
}

/**
 * The entries of a plan's usage: its plan.usage events, and this machine's calls not in the
 * log yet (each actor's on its task now, as the next event would put them).
 */
export function usageEntries(root, st, { config = {} } = {}) {
  const entries = [...(st.usage ?? [])];
  const opts = pricing(config);
  for (const id of localActors(root, st.id)) {
    const { calls } = pendingCalls(root, st.id, id);
    if (!calls.length) continue;
    const role = isCoordinator(st, id, null) ? 'coordinator' : 'agent';
    const e = eventFor(st, id, role, calls, role === 'coordinator' ? null : taskOf(st, id), opts).data;
    entries.push({ ...e, pending: true });
  }
  return entries;
}

/**
 * A task's timeline, for `atf usage <task>`: its step events (steps declared, a step started,
 * done, skipped, opened again) and the usage entries about it (`entries`: usageEntries), in
 * time order. An entry: whose, its span, its calls, tokens, model time and costs, the step it
 * went to (`step`: as written; `derived`: worked out from the history, it was written without
 * one), coordination or not, pending (on this machine, not in the log yet). Pure (tested).
 */
export function taskTimeline(st, entries, id) {
  const t = st?.tasks?.[id];
  if (!t) return [];
  const out = [];
  for (const h of t.history ?? []) {
    if (h.type === 'steps') out.push({ ts: h.ts, kind: 'steps', count: Number(/^(\d+) steps?/.exec(h.message ?? '')?.[1]) || null, actor: h.actor ?? null });
    else if (h.type === 'step') out.push({ ts: h.ts, kind: 'step', step: h.step, status: h.status, title: t.steps?.[h.step - 1]?.title ?? null, actor: h.actor ?? null });
  }
  const groups = stepGroups(t, (entries ?? []).filter((e) => e.task === id));
  for (const e of entries ?? []) {
    if (e.task !== id) continue;
    const sum = Object.values(e.models ?? {}).reduce((a, m) => add(a, m), blank());
    const coord = e.role === 'coordinator';
    const derived = !coord && e.step == null ? stepAt(t, e.to ?? e.from) : null;
    out.push({
      ts: e.to ?? e.from, kind: 'usage', from: e.from ?? null, to: e.to ?? null, actor: e.actor ?? null, coord,
      step: coord ? null : (e.step ?? derived), derived: derived != null, pending: !!e.pending, together: coord ? null : (groups[e.step ?? derived] ?? null),
      paused: sum.paused ?? null,
      calls: sum.calls, tokens: sum.tokens, ms: sum.timed ? sum.ms : null, credits: sum.credits, creditsEst: sum.creditsEst, usd: sum.usd, models: Object.keys(e.models ?? {}),
    });
  }
  // usage before a step event of the same moment: it was written with it, about what came before
  return out.sort((a, b) => String(a.ts).localeCompare(String(b.ts)) || (a.kind === 'usage' ? -1 : 0) - (b.kind === 'usage' ? -1 : 0));
}
