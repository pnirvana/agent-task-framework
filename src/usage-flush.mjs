// The fallbacks that put an agent's usage in the plan's log (src/usage.mjs) when no step or
// status change does: its session ends, or an hour went by since it last did. For the
// harness adapters, from inside the agent (ATF_DIR, ATF_PLAN, ATF_ACTOR).
import { readConfig, resolveActor, transact } from './store.mjs';
import { refreshPrices } from './copilot-prices.mjs';
import { flushUsage, pendingCalls, sinceFlushed } from './usage.mjs';

const HOUR = 3600e3;
const whoOf = (o, env) => ({ root: o.root ?? env.ATF_DIR, plan: o.plan ?? env.ATF_PLAN, actor: o.actor ?? env.ATF_ACTOR, role: o.role ?? env.ATF_ROLE ?? null });

/** Its usage in the log now (its session ends). Never throws. */
export function usageEnd(o = {}, env = process.env) {
  const w = whoOf(o, env);
  if (!w.root || !w.plan || !w.actor) return false;
  try {
    const writer = resolveActor({ id: w.actor, ...(w.role ? { role: w.role } : {}) });
    if (env.ATF_FOCUS) writer.focus = env.ATF_FOCUS;
    return flushUsage(transact, w.root, w.plan, w.actor, writer, readConfig(w.root));
  } catch {
    return false;
  }
}

/** After a call: its usage in the log if an hour went by since it last was (or since its first call); the price list read again if a day old. */
export function usageTick(o = {}, env = process.env) {
  const w = whoOf(o, env);
  if (!w.root || !w.plan || !w.actor) return false;
  refreshPrices({ env }).catch(() => {}); // GitHub's list prices read again once a day, in the background (src/copilot-prices.mjs)
  if (sinceFlushed(w.root, w.plan, w.actor) < HOUR) return false;
  const { calls } = pendingCalls(w.root, w.plan, w.actor);
  if (!calls.length || Date.now() - Date.parse(calls[0].ts) < HOUR) return false;
  return usageEnd(o, env);
}
