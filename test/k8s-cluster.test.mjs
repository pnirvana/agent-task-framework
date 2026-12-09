// The Kubernetes workspace on a real cluster (npm run test:k8s; not part of npm test: it needs
// a running cluster, and skips without one). Context: $K8S_TEST_CONTEXT, default
// rancher-desktop (minikube, kind-…: the same). It works only in a namespace of its own,
// made here and deleted after, and never changes the kubeconfig.
//
// What the fake kubectl cannot show: real watches (rows changed in place as a deployment is
// scaled, a pod deleted, a rollout restarted), drilling down by selector, logs, `auth can-i`
// with a role that may only read; and signing in: a kubeconfig of the test's own whose user
// is an exec plugin (as kubelogin) that prints a device code, waits until the test "signs
// in", then hands kubectl a real token (a service account's).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WS = path.join(HERE, '..', 'adapters', 'web', 'workspaces', 'k8s');
const { createKube } = await import(path.join(WS, 'kube.mjs'));
const { createWatches } = await import(path.join(WS, 'watches.mjs'));
const { resolveKind } = await import(path.join(WS, 'kinds.mjs'));
const routesOf = (await import(path.join(WS, 'server.mjs'))).default;

const CTX = process.env.K8S_TEST_CONTEXT || 'rancher-desktop';
const NS = `atf-k8s-test-${Math.random().toString(36).slice(2, 7)}`;
const k = (...a) => execFileSync('kubectl', [`--context=${CTX}`, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 60_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(200)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`timed out: ${what}`);
};
let up = false;
try {
  k('get', '--raw', '/readyz', '--request-timeout=5s');
  up = true;
} catch {}
const skip = up ? false : `no cluster at context ${CTX}`;

test('k8s on a real cluster: live tables, drilling down, changes, logs, a read-only role, signing in', { skip, timeout: 300_000 }, async (t) => {
  k('create', 'namespace', NS);
  t.after(() => {
    try {
      k('delete', 'namespace', NS, '--wait=false');
      k('delete', 'clusterrolebinding', `${NS}-view`, '--ignore-not-found');
    } catch {}
  });
  k('-n', NS, 'create', 'deployment', 'web', '--image=nginx:alpine', '--replicas=1');
  k('-n', NS, 'create', 'deployment', 'talker', '--image=busybox', '--', 'sh', '-c', 'i=0; while true; do echo "line $i"; i=$((i+1)); sleep 1; done');

  const kube = createKube({ settings: () => ({ kubectl: 'kubectl' }) });
  const W = createWatches({ kube, coalesceMs: 100, timeout: 5000 });
  const atf = { settings: () => ({ contexts: CTX, read_only: '', confirm_name: '*prod*', log_tail: 20 }), log: () => {}, user: () => 'tester', stateDir: () => fs.mkdtempSync(path.join(os.tmpdir(), 'k8s-st-')), sessions: { start: async (o) => ({ id: 'x', name: o.name, o }), get: () => null, remove: async () => ({}) } };
  const R = routesOf(atf, { kube, watches: W });
  t.after(() => W.close());

  const resources = await kube.ready(CTX);
  const deploys = resolveKind(resources, 'deploy');
  const pods = resolveKind(resources, 'pods');

  // the deployments' table, live
  const dspec = { ctx: CTX, res: deploys, ns: NS };
  const d0 = await until(async () => {
    const r = await W.poll(dspec, { since: 0, wait: 1000 });
    return r.upsert.length === 2 ? r : null;
  }, 'two deployments listed');
  const web = d0.upsert.find((x) => x.name === 'web');
  assert.deepEqual(web.drill, { res: 'pods', sel: 'app=web', ns: NS, title: 'web' }, 'drilling down: its pods by its selector');

  // its pods (the drill-down), then scaled: a row more, the others not reset
  const pspec = { ctx: CTX, res: pods, ns: NS, sel: web.drill.sel };
  let rev = 0;
  const seen = new Map();
  const pull = async (wait = 2000) => {
    const r = await W.poll(pspec, { since: rev, wait });
    if (r.reset) seen.clear();
    for (const x of r.upsert) seen.set(x.uid, x);
    for (const u of r.remove) seen.delete(u);
    rev = r.rev;
    return r;
  };
  await until(async () => (await pull(), [...seen.values()].some((x) => x.cells[2] === 'Running')), 'the web pod running', 120_000);
  await R['POST scale']({}, { ctx: CTX, res: 'deployments.apps', ns: NS, name: 'web', replicas: 2 });
  const r1 = await until(async () => {
    const r = await pull();
    return seen.size === 2 ? r : null;
  }, 'scaled to two: a row more');
  assert.equal(r1.reset, false, 'a change, not the whole table');

  // a pod deleted: its row goes, a new one comes
  const victim = [...seen.values()][0];
  await R['POST delete']({}, { ctx: CTX, res: 'pods', ns: NS, names: [victim.name] });
  await until(async () => (await pull(), !seen.has(victim.uid) && seen.size === 2), 'the deleted pod gone, its replacement there', 120_000);

  // a rollout restart: new pods replace the old ones
  const before = new Set(seen.keys());
  await R['POST restart']({}, { ctx: CTX, res: 'deployments.apps', ns: NS, name: 'web' });
  await until(async () => (await pull(), [...seen.keys()].every((u) => !before.has(u)) && seen.size === 2), 'restarted: new pods', 180_000);

  // describe, yaml, the excerpt, the containers
  const pod = [...seen.values()][0];
  assert.match((await R['GET text']({ ctx: CTX, res: 'pods', ns: NS, name: pod.name, mode: 'describe' })).text, new RegExp(`Name:\\s+${pod.name}`));
  assert.match((await R['GET text']({ ctx: CTX, res: 'pods', ns: NS, name: pod.name, mode: 'yaml' })).text, /^kind: Pod$/m);
  assert.deepEqual(await R['GET containers']({ ctx: CTX, ns: NS, pod: pod.name }), { containers: ['nginx'] });

  // logs: the program a terminal runs, run here (it follows: stopped once lines came)
  await until(async () => {
    const r = await W.poll({ ctx: CTX, res: pods, ns: NS, sel: 'app=talker' }, { since: 0, wait: 1000 });
    return r.upsert.some((x) => x.cells[2] === 'Running');
  }, 'the talker running', 120_000);
  await R['POST logs']({}, { ctx: CTX, res: 'deployments.apps', ns: NS, name: 'talker' });
  // (the stub's sessions.start kept what it was asked to run)
  const { argv } = kube.argv.logs({ ctx: CTX, ns: NS, sel: 'app=talker', tail: 5 });
  const text = await new Promise((resolve) => {
    const p = spawn(argv[0], argv.slice(1));
    let out = '';
    p.stdout.on('data', (d) => {
      out += d;
      if ((out.match(/line \d+/g) || []).length >= 3) p.kill(), resolve(out);
    });
    setTimeout(() => (p.kill(), resolve(out)), 30_000);
  });
  assert.match(text, /\[pod\/talker-[\w-]+\/busybox\] line \d+/, 'all its pods, prefixed with pod and container');

  // a role that may only read: a service account bound to "view"; signing in as it, through an exec plugin
  k('-n', NS, 'create', 'serviceaccount', 'reader');
  k('create', 'clusterrolebinding', `${NS}-view`, '--clusterrole=view', `--serviceaccount=${NS}:reader`);
  const token = k('-n', NS, 'create', 'token', 'reader', '--duration=10m').trim();
  const cluster = JSON.parse(k('config', 'view', '--raw', '--minify', '-o', 'json')).clusters[0].cluster; // the server and its CA only, no credentials
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'k8s-signin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const plugin = path.join(dir, 'fake-kubelogin.mjs');
  fs.writeFileSync(
    plugin,
    `import fs from 'node:fs';
const signed = ${JSON.stringify(path.join(dir, 'signed'))};
if (!fs.existsSync(signed)) {
  process.stderr.write('To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code TEST-4321 to authenticate.\\n');
  while (!fs.existsSync(signed)) await new Promise((r) => setTimeout(r, 100));
}
process.stdout.write(JSON.stringify({ apiVersion: 'client.authentication.k8s.io/v1', kind: 'ExecCredential', status: { token: ${JSON.stringify(token)} } }));
`,
  );
  const cfg = path.join(dir, 'kubeconfig');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Config',
      clusters: [{ name: 'c', cluster }],
      users: [{ name: 'reader', user: { exec: { apiVersion: 'client.authentication.k8s.io/v1', command: process.execPath, args: [plugin], interactiveMode: 'Never' } } }],
      contexts: [{ name: 'signin-test', context: { cluster: 'c', user: 'reader', namespace: NS } }],
      'current-context': 'signin-test',
    }),
  );
  const kr = createKube({ settings: () => ({ kubectl: 'kubectl', kubeconfig: cfg }) });
  const opening = kr.ready('signin-test');
  const code = await until(() => kr.status('signin-test').signin, 'the device code shown', 30_000);
  assert.deepEqual(code, { url: 'https://microsoft.com/devicelogin', code: 'TEST-4321' });
  fs.writeFileSync(path.join(dir, 'signed'), '');
  assert.ok((await opening).length > 10, 'signed in: the kinds');
  const listed = await kr.list('signin-test', pods, { ns: NS });
  assert.ok(listed.items.length >= 3, 'reads as the reader');
  assert.equal(await kr.can('signin-test', NS, 'delete', 'pods'), false, 'may not delete');
  assert.equal(await kr.can('signin-test', NS, 'create', 'pods/exec'), false, 'no shell');
  assert.equal(await kr.can('signin-test', NS, 'list', 'pods'), true);
  // the routes say so to the page (and the cluster refuses, should the page try)
  const Rr = routesOf({ ...atf, settings: () => ({ contexts: '*', kubeconfig: cfg }) }, { kube: kr, watches: createWatches({ kube: kr }) });
  const can = await Rr['GET can']({ ctx: 'signin-test', res: 'pods', ns: NS });
  assert.deepEqual([can.delete, can.exec, can.logs], [false, false, true]);
  await assert.rejects(Rr['POST delete']({}, { ctx: 'signin-test', res: 'pods', ns: NS, names: [pod.name] }), /forbidden/i);
});
