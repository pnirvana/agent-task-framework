// The person ATF works for here (docs/team-plans.md): every event carries their email, the
// trace of who did what. Their own writes (as `human`), their coordinator's and their
// agents' alike. A person is their email; names are resolved from it when the plan is shown.
//
// Who you are: git's user.email / user.name (in the project, so a repository's own wins),
// else [person] in your ATF config (~/.config/atf/config.toml). Neither: ATF does not
// write, and says how to set it.
//
// Your name, as others see it: [person] name in your config (Settings › You › Your name),
// else the first word of git's user.name. It goes with your events (actor.name), so everyone
// sees it; the plan keeps the latest each person wrote (plan.names).
//
// Short names for other people (`--for greg`): [people] in your config, greg = "greg@…": on
// your screen they win over the name a person chose.
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { readConfigFile } from './toml.mjs';
import { userConfigDir } from './config.mjs';
import { HUMAN } from './core.mjs';

const git = (cwd, key) => {
  try {
    return execFileSync('git', ['config', '--get', key], { cwd, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString().trim() || null;
  } catch {
    return null;
  }
};
const userConfig = () => {
  try {
    return readConfigFile(userConfigDir()).data ?? {};
  } catch {
    return {};
  }
};

const cache = new Map();
/**
 * You, as seen from project root `root` (its .atf directory or the project): {email, name,
 * source} or null. Cached per directory for the process.
 */
export function currentPerson(root = process.cwd()) {
  const dir = path.basename(root) === '.atf' ? path.dirname(root) : root;
  if (cache.has(dir)) return cache.get(dir);
  let p = null;
  const c = userConfig().person ?? {};
  const email = git(dir, 'user.email');
  if (email) p = { email: email.toLowerCase(), name: git(dir, 'user.name') ?? null, source: 'git' };
  else if (typeof c.email === 'string' && c.email.includes('@')) p = { email: c.email.trim().toLowerCase(), name: null, source: 'config' };
  // the name you chose is yours: when [person] names no email, or yours
  const mine = typeof c.email !== 'string' || !c.email.trim() || c.email.trim().toLowerCase() === p?.email;
  if (p) p.shown = shownName(mine ? c.name : null, p.name);
  cache.set(dir, p);
  return p;
}

/**
 * The name others see for you: the one you chose (Settings › You › Your name), as written, else
 * the first word of your full name (git's user.name), lowercase like an email's (tom/w1). Short
 * (32), one line; null: none (your email's part before the @ is shown).
 */
export function shownName(chosen, full = null) {
  const clean = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, 32) : '');
  return clean(chosen) || clean(full).split(' ')[0].toLowerCase() || null;
}

/** Your settings changed (atf-web's Settings): who you are, read again. */
export const forgetPerson = () => cache.clear();

export const NO_PERSON =
  'ATF records who did what, and does not know who you are: set your email for git (git config --global user.email "you@…"; user.name too), or in ~/.config/atf/config.toml:\n  [person]\n  email = "you@…"\n  name = "Tom"  # the name others see';

/** Short names you gave others: {greg: 'greg@…'} ([people] in your config). */
export function knownPeople() {
  const p = userConfig().people ?? {};
  return Object.fromEntries(Object.entries(p).filter(([, v]) => typeof v === 'string' && v.includes('@')).map(([k, v]) => [k.toLowerCase(), v.trim().toLowerCase()]));
}

/**
 * A person named on the command line (`--for greg`, `--for greg@…`, `--assign greg`): their
 * email when it is one or a short name you gave; anything else as given (an agent's name,
 * `human`, `coordinator`).
 */
export function resolvePerson(x, people = knownPeople()) {
  if (x == null || x === HUMAN) return x;
  const s = String(x).trim();
  if (s.includes('@')) return s.toLowerCase();
  return people[s.toLowerCase()] ?? s;
}

/** Is `x` (an assignee, a question's `for`) a person rather than an agent? */
export const isPerson = (x) => x === HUMAN || (typeof x === 'string' && x.includes('@'));

/** Is `x` for you: `human` (whoever runs this ATF), or your email. */
export const forMe = (x, me) => x === HUMAN || (!!me?.email && x === me.email);
/**
 * An inbox item for you: for `human` (whose: its `person`, the writer's person, when the
 * plan records it: docs/team-plans.md) or for your email.
 */
export const itemForMe = (it, me) => forMe(it.for, me) && !(it.for === HUMAN && it.person && me?.email && it.person !== me.email);

/**
 * How to show a person: the short name you gave them, else (you) your git name's first
 * word, else the email's local part. Lowercase, as agent names are.
 */
export function personName(email, me = null, people = knownPeople(), chosen = {}) {
  if (!email) return null;
  // your short name for them ([people]), the name they chose (the plan's), yours, the email
  const short = Object.entries(people).find(([, v]) => v === email)?.[0];
  if (short) return short;
  if (me?.email === email && me.shown) return me.shown;
  if (chosen[email]) return chosen[email];
  return String(email).split('@')[0].toLowerCase();
}

/**
 * Names for a plan's people ({email: name}, personName): two the same (two Toms) both get
 * their email's part before the @ (tom (tom.b)).
 */
export function personNames(emails, me = null, chosen = {}, people = knownPeople()) {
  const out = Object.fromEntries([...emails].map((e) => [e, personName(e, me, people, chosen)]));
  const count = {};
  for (const n of Object.values(out)) count[n.toLowerCase()] = (count[n.toLowerCase()] ?? 0) + 1;
  for (const [e, n] of Object.entries(out)) {
    const local = String(e).split('@')[0].toLowerCase();
    if (count[n.toLowerCase()] > 1 && n.toLowerCase() !== local) out[e] = `${n} (${local})`;
  }
  return out;
}

/**
 * Should agents carry their person when shown (`pascal/w1`)? When the plan has another
 * person than you in it, or none of its recorded people is you (someone else's plan).
 */
export function showPersons(plan, me) {
  const people = new Set(Object.values(plan?.actors ?? {}).map((a) => a.person).filter(Boolean));
  if (!people.size) return false;
  return people.size > 1 || !people.has(me?.email);
}
