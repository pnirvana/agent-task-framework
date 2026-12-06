// A throwaway PostgreSQL server for the tests (test/atf.test.mjs): its own data directory
// and port, TLS with a self-signed certificate, nothing left running. Found through
// $ATF_TEST_PG_BIN or Homebrew's postgresql@16; without one, the Postgres tests are skipped.
//
// Logins as at work and here: `lea` with SCRAM; `greg` with a password in plain text over
// TLS only (Azure's way for an Entra user: the token is the password); `admin` creates the
// schema (the setup a team runs once).
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const CANDIDATES = [process.env.ATF_TEST_PG_BIN, '/opt/homebrew/opt/postgresql@16/bin', '/usr/local/opt/postgresql@16/bin', '/usr/lib/postgresql/16/bin'].filter(Boolean);
export const pgBin = () => CANDIDATES.find((d) => fs.existsSync(path.join(d, 'postgres')));

const freePort = () =>
  new Promise((res) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });

/**
 * Start one: {port, dir, stop(), restart()}; null without a Postgres to run. `keep`: a
 * folder of its own that outlives it (scripts/devpods.mjs), made once, with its port.
 */
export async function startPg({ keep = null, port: wantPort = null } = {}) {
  const bin = pgBin();
  if (!bin) return null;
  const dir = keep ? (fs.mkdirSync(keep, { recursive: true }), keep) : fs.mkdtempSync(path.join(os.tmpdir(), 'atf-pg-'));
  const data = path.join(dir, 'data');
  const fresh = !fs.existsSync(path.join(data, 'PG_VERSION'));
  if (fresh) {
    fs.writeFileSync(path.join(dir, 'pw'), 'admin-secret');
    execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'admin', '--pwfile', path.join(dir, 'pw'), '-A', 'scram-sha-256', '--no-sync'], { stdio: 'ignore', env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', keep ? '3650' : '1', '-subj', '/CN=localhost', '-keyout', path.join(data, 'server.key'), '-out', path.join(data, 'server.crt')], { stdio: 'ignore' });
    fs.chmodSync(path.join(data, 'server.key'), 0o600);
    fs.writeFileSync(
      path.join(data, 'pg_hba.conf'),
      ['local all all scram-sha-256', 'hostssl all greg 127.0.0.1/32 password', 'host all greg 127.0.0.1/32 reject', 'host all all 127.0.0.1/32 scram-sha-256', 'hostssl all all 127.0.0.1/32 scram-sha-256'].join('\n') + '\n',
    );
  }
  const port = wantPort ?? await freePort();
  let proc = null;
  const start = () =>
    new Promise((res, rej) => {
      proc = spawn(path.join(bin, 'postgres'), ['-D', data, '-p', String(port), '-k', dir, '-c', 'ssl=on', '-c', 'listen_addresses=127.0.0.1', '-c', 'fsync=off'], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, LC_ALL: 'en_US.UTF-8' } });
      let log = '';
      const t = setTimeout(() => rej(new Error('postgres did not start: ' + log)), 20_000);
      proc.stderr.on('data', (d) => {
        log += d;
        if (/ready to accept connections/.test(log)) {
          clearTimeout(t);
          res();
        }
      });
      proc.once('exit', (c) => (clearTimeout(t), rej(new Error(`postgres exited (${c}): ${log}`))));
    });
  const stopNow = () =>
    new Promise((res) => {
      if (!proc || proc.exitCode !== null) return res();
      proc.removeAllListeners('exit');
      proc.once('exit', () => res());
      proc.kill('SIGINT'); // fast shutdown
    });
  await start();
  const psql = (sql, user = 'admin', password = 'admin-secret') => execFileSync(path.join(bin, 'psql'), ['-h', '127.0.0.1', '-p', String(port), '-U', user, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt', '-c', sql], { env: { ...process.env, PGPASSWORD: password, PGSSLMODE: 'prefer' } }).toString();
  return {
    port,
    dir,
    psql,
    fresh,
    stop: async () => {
      await stopNow();
      if (!keep) fs.rmSync(dir, { recursive: true, force: true });
    },
    pause: stopNow, // an outage
    resume: start,
  };
}
