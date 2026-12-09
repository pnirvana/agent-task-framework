// The person ATF works for here (docs/team-plans.md): every event carries their email, the
// trace of who did what. Their own writes (as `human`), their coordinator's and their
// agents' alike. A person is their email; names are resolved from it when the plan is shown.
//
// Who you are: git's user.email / user.name (in the project, so a repository's own wins),
// else [person] in your ATF config (~/.config/atf/config.toml). Neither: ATF does not
// write, and says how to set it.
//
// Short names for other people (`--for greg`): [people] in your config, greg = "greg@…",
// until a shared store holds the team's.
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
  const email = git(dir, 'user.email');
  if (email) p = { email: email.toLowerCase(), name: git(dir, 'user.name') ?? null, source: 'git' };
  else {
    const c = userConfig().person ?? {};
    if (typeof c.email === 'string' && c.email.includes('@')) p = { email: c.email.trim().toLowerCase(), name: typeof c.name === 'string' ? c.name : null, source: 'config' };
  }
  cache.set(dir, p);
  return p;
}

export const NO_PERSON =
  'ATF records who did what, and does not know who you are: set your email for git (git config --global user.email "you@…"; user.name too), or in ~/.config/atf/config.toml:\n  [person]\n  email = "you@…"\n  name = "Your Name"';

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
export function personName(email, me = null, people = knownPeople()) {
  if (!email) return null;
  const short = Object.entries(people).find(([, v]) => v === email)?.[0];
  if (short) return short;
  if (me?.email === email && me.name) return me.name.split(/\s+/)[0].toLowerCase();
  return String(email).split('@')[0].toLowerCase();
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
