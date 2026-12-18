// A shared plan's remote in PostgreSQL (docs/team-plans.md, Storage; the schema:
// src/remotes/postgres.sql). Used by the sync process (src/syncd.mjs) and `atf plan sync`.
//
// Where: the plan's remote.json {kind: 'postgres', host, port, database, ssl}, then [team] in
// your config (~/.config/atf/config.toml): host, port, database, user, ssl, token_command.
// The password is what `token_command` prints, run again for every connection: at work an
// Entra access token (az account get-access-token --resource-type oss-rdbms …), which
// expires; an open connection outlives it, a new one needs a new token.
import { exec } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { userConfigDir } from '../config.mjs';
import { readConfigFile } from '../toml.mjs';
import { connect } from '../pg/client.mjs';

const SCHEMA = path.join(path.dirname(fileURLToPath(import.meta.url)), 'postgres.sql');
export const schemaSql = () => fs.readFileSync(SCHEMA, 'utf8');

/** [team] in your config. */
export function teamConfig() {
  try {
    return readConfigFile(userConfigDir()).data?.team ?? {};
  } catch {
    return {};
  }
}

/** The connection settings for a remote: remote.json's, then [team]'s. */
export function pgSettings(cfg = {}) {
  const team = teamConfig();
  const s = { ...team, ...Object.fromEntries(Object.entries(cfg).filter(([, v]) => v !== undefined && v !== null && v !== '')) };
  delete s.kind;
  if (!s.host) throw new Error('postgres: no host (remote.json, or [team] host in your config)');
  if (!s.user) throw new Error('postgres: no user ([team] user in your config: at work your email)');
  return s;
}

/** What `token_command` prints (trimmed), or $ATF_PG_PASSWORD. */
export function fetchToken(s, timeoutMs = 60_000) {
  if (!s.token_command) {
    if (process.env.ATF_PG_PASSWORD) return Promise.resolve(process.env.ATF_PG_PASSWORD);
    return Promise.reject(new Error('postgres: no token_command ([team] in your config)'));
  }
  return new Promise((resolve, reject) =>
    exec(s.token_command, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`token_command failed: ${String(stderr || err.message).trim().split('\n').at(-1)}`));
      const t = String(stdout).trim();
      if (!t) return reject(new Error('token_command printed nothing'));
      resolve(t);
    }),
  );
}

/** A connection with a fresh token: the client's, with these settings. */
export async function pgConnect(s, handlers = {}) {
  const password = await fetchToken(s);
  return connect({ host: s.host, port: Number(s.port ?? 5432), user: s.user, database: s.database ?? 'postgres', password, ssl: s.ssl, ...(s.ca ? { ca: fs.readFileSync(s.ca) } : {}), ...handlers });
}

/**
 * The remote over a connection getter (`conn()` resolves to an open connection: the sync
 * process shares one per server; `atf plan sync` opens its own).
 */
export function postgresRemote(cfg, conn) {
  const s = pgSettings(cfg);
  let noStrict = false; // the server has no atf_push_strict yet
  return {
    kind: 'postgres',
    where: `${s.user}@${s.host}/${s.database ?? 'postgres'}`,
    settings: s,
    async pull(plan, after = 0) {
      const c = await conn();
      return (await c.query('select ev from atf_events where plan = $1 and seq > $2 order by seq', [plan, after])).rows.map((r) => r.ev);
    },
    async push(plan, events, basedOn, { strict = false } = {}) {
      const c = await conn();
      if (strict && !noStrict) {
        // only when nobody pushed since basedOn: null otherwise (src/sync.mjs fetches and renumbers first)
        try {
          return (await c.query('select atf_push_strict($1, $2, $3::jsonb) as stored', [plan, basedOn, JSON.stringify(events)])).rows[0].stored;
        } catch (e) {
          if (e.code !== '42883') throw e; // a server without it (atf team setup not run again): as before
          noStrict = true;
        }
      }
      return (await c.query('select atf_push($1, $2, $3::jsonb) as stored', [plan, basedOn, JSON.stringify(events)])).rows[0].stored;
    },
    /** The shared plans: [{plan, title, by, at, events}] (Join plan offers them). */
    async listPlans() {
      const c = await conn();
      return (
        await c.query(
          `select e.plan, f.ev->'data'->>'title' as title, f.person as by, f.at::text as at, max(e.seq) as events
             from atf_events e join atf_events f on f.plan = e.plan and f.seq = 1
            group by e.plan, f.ev, f.person, f.at order by f.at desc`,
        )
      ).rows.map((r) => ({ plan: r.plan, title: r.title ?? r.plan, by: r.by, at: r.at, events: Number(r.events) }));
    },
    /**
     * The team's people, to invite (src/invite.mjs): atf_people, and everyone who wrote to a
     * shared plan (a login that is an email is not in atf_people), the latest name they gave.
     * [{email, name}]
     */
    async listPeople() {
      const c = await conn();
      const listed = (await c.query('select lower(email) as email, name from atf_people')).rows;
      const wrote = (
        await c.query(
          `select distinct on (lower(ev->'actor'->>'person')) lower(ev->'actor'->>'person') as email, ev->'actor'->>'name' as name
             from atf_events where ev->'actor'->>'person' like '%@%'
            order by lower(ev->'actor'->>'person'), at desc`,
        )
      ).rows;
      return mergePeople(listed, wrote);
    },
    /**
     * The plan's copy here removed (atf plan share --again): yours only, nobody else wrote
     * to it (atf_unshare says who did). Returns how many events went.
     */
    async dropPlan(plan) {
      const c = await conn();
      try {
        return Number((await c.query('select atf_unshare($1) as n', [plan])).rows[0].n);
      } catch (e) {
        if (e.code === '42883') throw new Error('the team\'s server does not have atf_unshare yet: run atf team setup\'s output there again');
        throw e;
      }
    },
    /** The plan.invited events to `email` (src/invite.mjs folds them): [{plan, title, ev}]. */
    async listInvites(email) {
      const c = await conn();
      return (
        await c.query(
          `select e.plan, e.ev, f.ev->'data'->>'title' as title
             from atf_events e left join atf_events f on f.plan = e.plan and f.seq = 1
            where e.ev->>'type' = 'plan.invited' and lower(e.ev->'data'->>'email') = $1
            order by e.plan, e.seq`,
          [email],
        )
      ).rows.map((r) => ({ plan: r.plan, title: r.title ?? r.plan, ev: r.ev }));
    },
    /** Content by its sha256: stored once (a document version, a recorded file). */
    async putBlob(sha, buf) {
      const c = await conn();
      await c.query('insert into atf_blobs (sha, data, size) values ($1, $2::bytea, $3) on conflict (sha) do nothing', [sha, buf, buf.length]);
    },
    async getBlob(sha) {
      const c = await conn();
      return (await c.query('select data from atf_blobs where sha = $1', [sha])).rows[0]?.data ?? null;
    },
  };
}

/** People from several lists, one each by email: the first name given wins, then any. */
export function mergePeople(...lists) {
  const m = new Map();
  for (const l of lists)
    for (const x of l) {
      const e = String(x.email ?? '').toLowerCase();
      if (!e.includes('@')) continue;
      const had = m.get(e);
      m.set(e, { email: e, name: had?.name || x.name || null });
    }
  return [...m.values()].sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email));
}

/** For a one-off sync (`atf plan sync`): the remote and close(). */
export function postgresOnce(cfg) {
  let c = null;
  const s = pgSettings(cfg);
  const remote = postgresRemote(cfg, async () => (c ??= await pgConnect(s)));
  return { remote, close: () => c?.close() };
}
