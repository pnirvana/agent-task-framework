// Inviting someone to a shared plan (docs/team-plans.md, Inviting someone): asked by email,
// recorded in the plan's log (`plan.invited` {email, note}), pushed as anything else. The
// people on the plan see who was invited and whether they joined; the invited person's
// atf-web and `atf invites` find it on the team's server (the remote's listInvites: the
// invites to their email, not taken up, not withdrawn). Joining records it taken up
// (`plan.invited` {email, joined: true}); withdrawing: {email, withdrawn: true}. Nothing is
// sent: you tell them, ATF shows it.
//
//   invite        someone asked to join plan `id`
//   withdrawInvite  an invite not taken up, taken back
//   invitesFor    the invites to an email on a remote: [{plan, title, by, at, note}]
import { loadPlan, transact } from './store.mjs';
import { isShared } from './sync.mjs';

export const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Who is on plan state `st`: the people who wrote to it, less those who left (lowercase emails). */
export function peopleOn(st) {
  return Object.keys(st.names ?? {})
    .map((e) => e.toLowerCase())
    .filter((e) => e.includes('@') && !st.left?.[e]);
}

/** Open invites of plan state `st`: [{email, by, ts, note}] (not taken up, not withdrawn). */
export const openInvites = (st) => Object.entries(st.invites ?? {}).filter(([, x]) => !x.joined).map(([email, x]) => ({ email, ...x }));

/**
 * Invite `email` to shared plan `id` (as `me`, the person inviting); `note`: a line for them.
 * Refused for a plan not shared, for yourself, for someone on it already. Invited before:
 * asked again (the note, the time renewed). Returns {plan, email, again}.
 */
export function invite(root, id, { email, note = null, actor, me = null }) {
  if (!isShared(root, id)) throw new Error(`${id} is not shared: share it first (atf plan share), then invite`);
  const who = String(email ?? '').trim().toLowerCase();
  if (!EMAIL.test(who)) throw new Error(`${email || '(nothing)'}: an email address, as the person's ATF knows them (their git user.email)`);
  if (me && who === me.toLowerCase()) throw new Error('you are on it already');
  const st = loadPlan(root, id);
  if (peopleOn(st).includes(who)) throw new Error(`${who} is on ${id} already`);
  const again = !!st.invites?.[who] && !st.invites[who].joined;
  const text = typeof note === 'string' && note.trim() ? note.trim().slice(0, 500) : null;
  transact(root, id, actor, () => [{ type: 'plan.invited', data: { email: who, ...(text ? { note: text } : {}), message: `${who} invited to the plan` } }]);
  return { plan: id, email: who, again };
}

/** Take back the invite of `email` to plan `id` (not taken up yet). */
export function withdrawInvite(root, id, { email, actor }) {
  const who = String(email ?? '').trim().toLowerCase();
  const st = loadPlan(root, id);
  const x = st.invites?.[who];
  if (!x) throw new Error(`${who} is not invited to ${id}`);
  if (x.joined) throw new Error(`${who} joined ${id} already: they can leave it (atf plan leave)`);
  transact(root, id, actor, () => [{ type: 'plan.invited', data: { email: who, withdrawn: true, message: `the invite of ${who} withdrawn` } }]);
  return { plan: id, email: who, withdrawn: true };
}

/** Joined (src/share.mjs joinPlan): an invite to `email` taken up, said in the log. */
export function inviteTakenUp(root, id, { email, actor }) {
  const who = String(email ?? '').toLowerCase();
  const x = who && loadPlan(root, id).invites?.[who];
  if (!x || x.joined) return false;
  transact(root, id, actor, () => [{ type: 'plan.invited', data: { email: who, joined: true, message: `${who} joined the plan` } }]);
  return true;
}

/**
 * The open invites in events `evs` ([{plan, ev, title}], plan.invited ones, in log order, of
 * one email): per plan the last one said, open ones only. [{plan, title, by, at, note}]
 */
export function foldInvites(evs) {
  const last = new Map();
  for (const x of evs) last.set(x.plan, x);
  return [...last.values()]
    .filter((x) => !x.ev.data?.withdrawn && !x.ev.data?.joined)
    .map((x) => ({ plan: x.plan, title: x.title ?? x.plan, by: x.ev.actor?.person ?? null, at: x.ev.ts ?? null, note: x.ev.data?.note ?? null }))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)));
}

/** The invites to `email` on `remote` not taken up: [{plan, title, by, at, note}]. */
export async function invitesFor(remote, email) {
  if (!email) return [];
  if (!remote.listInvites) return [];
  return foldInvites(await remote.listInvites(String(email).toLowerCase()));
}
