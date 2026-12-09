// The Kubernetes workspace (docs/k8s-design.md): its pure functions, the cluster module and
// the live tables against a fake kubectl (test/fake-kubectl.mjs: no cluster needed), and the
// routes' checks. A real cluster: test/k8s-cluster.test.mjs (npm run test:k8s).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WS = path.join(HERE, '..', 'adapters', 'web', 'workspaces', 'k8s');
const K = await import(path.join(WS, 'kinds.mjs'));
const { createKube, classify, parseWide } = await import(path.join(WS, 'kube.mjs'));
const { createWatches } = await import(path.join(WS, 'watches.mjs'));
const routesOf = (await import(path.join(WS, 'server.mjs'))).default;
const FAKE = path.join(HERE, 'fake-kubectl.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 5000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(25)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`timed out: ${what}`);
};

// ---------------------------------------------------------------- fixtures
const t = (s) => new Date(Date.now() - s * 1000).toISOString();
const pod = (name, { ns = 'demo', uid = `uid-${name}`, labels = { app: 'web' }, phase = 'Running', ready = true, waiting = null, restarts = 0, rv = '1', deleting = false, containers = ['app'] } = {}) => ({
  kind: 'Pod',
  metadata: { name, namespace: ns, uid, labels, resourceVersion: rv, creationTimestamp: t(3600), ...(deleting ? { deletionTimestamp: t(0) } : {}), ownerReferences: [{ uid: 'rs-1' }] },
  spec: { containers: containers.map((c) => ({ name: c, image: 'nginx' })), nodeName: 'node-1' },
  status: { phase, podIP: '10.0.0.1', containerStatuses: containers.map((c) => ({ name: c, ready, restartCount: restarts, state: waiting ? { waiting: { reason: waiting } } : { running: {} } })) },
});
const RES = [
  { name: 'pods', singularName: 'pod', namespaced: true, version: 'v1', kind: 'Pod', verbs: ['get', 'list', 'watch', 'delete'], shortNames: ['po'] },
  { name: 'events', singularName: 'event', namespaced: true, version: 'v1', kind: 'Event', verbs: ['list', 'watch'], shortNames: ['ev'] },
  { name: 'namespaces', singularName: 'namespace', namespaced: false, version: 'v1', kind: 'Namespace', verbs: ['list', 'watch'], shortNames: ['ns'] },
  { name: 'secrets', singularName: 'secret', namespaced: true, version: 'v1', kind: 'Secret', verbs: ['get', 'list', 'watch'] },
  { name: 'pods/exec', singularName: '', namespaced: true, version: 'v1', kind: 'PodExecOptions', verbs: ['create'] },
  { name: 'deployments', singularName: 'deployment', namespaced: true, group: 'apps', version: 'v1', kind: 'Deployment', verbs: ['get', 'list', 'watch', 'patch', 'delete'], shortNames: ['deploy'] },
  { name: 'events', singularName: 'event', namespaced: true, group: 'events.k8s.io', version: 'v1', kind: 'Event', verbs: ['list', 'watch'], shortNames: ['ev'] },
  { name: 'pods', singularName: '', namespaced: true, group: 'metrics.k8s.io', version: 'v1beta1', kind: 'PodMetrics', verbs: ['get', 'list'] },
  { name: 'certificates', singularName: 'certificate', namespaced: true, group: 'cert-manager.io', version: 'v1', kind: 'Certificate', verbs: ['list', 'watch'], shortNames: ['cert'] },
];
const CONFIG = {
  'current-context': 'dev',
  contexts: [
    { name: 'dev', context: { cluster: 'dev', user: 'dev-user', namespace: 'demo' } },
    { name: 'aks-prod-1', context: { cluster: 'aks', user: 'aks-user' } },
    { name: 'aks-old', context: { cluster: 'aks2', user: 'aks-interactive' } },
  ],
  users: [
    { name: 'dev-user', user: { 'client-certificate-data': 'DATA+OMITTED' } },
    { name: 'aks-user', user: { exec: { command: '/usr/local/bin/kubelogin', args: ['get-token', '--login', 'azurecli', '--server-id', 'x'] } } },
    { name: 'aks-interactive', user: { exec: { command: 'kubelogin', args: ['get-token', '-l', 'interactive'] } } },
  ],
};

function fake(scenario) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-k8s-'));
  const write = (s) => fs.writeFileSync(path.join(dir, 'scenario.json'), JSON.stringify({ config: CONFIG, resources: RES, ...s }));
  write(scenario);
  const env = { ...process.env, FAKE_K8S: dir };
  const kube = createKube({ settings: () => ({ kubectl: FAKE }), env });
  const log = () =>
    fs
      .readFileSync(path.join(dir, 'log.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  return { dir, kube, log, write, touch: (f) => fs.writeFileSync(path.join(dir, f), '') };
}

// ---------------------------------------------------------------- pure
test('k8s kinds: ages, pod status as kubectl computes it, rows, columns, drilling down', () => {
  assert.deepEqual([K.age(5e3), K.age(130e3), K.age(700e3), K.age(4 * 3600e3), K.age(9 * 3600e3), K.age(3 * 86400e3 + 3600e3), K.age(40 * 86400e3)], ['5s', '2m10s', '11m', '4h', '9h', '3d1h', '40d']);
  const crash = pod('a', { ready: false, waiting: 'CrashLoopBackOff', restarts: 7 });
  assert.deepEqual(K.podStatus(crash), { reason: 'CrashLoopBackOff', ready: 0, total: 1, restarts: 7 });
  assert.equal(K.podState(crash), 'err');
  assert.equal(K.failing(crash), true);
  assert.equal(K.podState(pod('b')), 'ok');
  assert.equal(K.podStatus(pod('c', { deleting: true })).reason, 'Terminating');
  assert.equal(K.failing(pod('c', { ready: false, waiting: 'CrashLoopBackOff', deleting: true })), false, 'being deleted: not counted');
  assert.equal(K.podState(pod('d', { ready: false, phase: 'Pending', waiting: 'ContainerCreating' })), 'warn');
  const init = pod('e', { ready: false, phase: 'Pending' });
  init.spec.initContainers = [{ name: 'migrate' }];
  init.status.initContainerStatuses = [{ name: 'migrate', restartCount: 2, state: { waiting: { reason: 'CrashLoopBackOff' } } }];
  assert.equal(K.podStatus(init).reason, 'Init:CrashLoopBackOff');
  const done = pod('f', { phase: 'Succeeded', ready: false });
  done.status.containerStatuses[0].state = { terminated: { exitCode: 0, reason: 'Completed' } };
  assert.equal(K.podState(done), 'dim');
  assert.equal(K.failing(done), false, 'completed: not failing');

  const pods = RES[0];
  assert.deepEqual(K.columnsOf(pods).map((c) => c.label), ['NAME', 'READY', 'STATUS', 'RESTARTS', 'AGE', 'IP', 'NODE']);
  assert.deepEqual(K.columnsOf(pods, { allNs: true }).map((c) => c.label)[0], 'NAMESPACE', 'all namespaces: NAMESPACE first');
  const [row] = K.rowsOf(pods, crash, { allNs: true });
  assert.deepEqual(row.cells.slice(0, 5), ['demo', 'a', '0/1', 'CrashLoopBackOff', 7]);
  assert.equal(typeof row.cells[5], 'number', 'an age is a time: counted on the page');
  assert.equal(row.failing, true);
  assert.deepEqual(row.drill, { view: 'containers', res: 'pods', fsel: 'metadata.name=a', ns: 'demo', title: 'a' });

  const dep = { kind: 'Deployment', metadata: { name: 'web', namespace: 'demo', uid: 'd1', creationTimestamp: t(60) }, spec: { replicas: 3, selector: { matchLabels: { app: 'web' }, matchExpressions: [{ key: 'tier', operator: 'In', values: ['a', 'b'] }] } }, status: { readyReplicas: 2, updatedReplicas: 3, availableReplicas: 2 } };
  const [drow] = K.rowsOf(RES[5], dep);
  assert.deepEqual(drow.cells.slice(0, 4), ['web', '2/3', 3, 2]);
  assert.equal(drow.state, 'warn');
  assert.deepEqual(drow.drill, { res: 'pods', sel: 'app=web,tier in (a,b)', ns: 'demo', title: 'web' });
  assert.deepEqual(K.drillOf({ kind: 'Node' }, { metadata: { name: 'n1' } }), { res: 'pods', fsel: 'spec.nodeName=n1', ns: '', title: 'n1' });
  assert.equal(K.drillOf({ kind: 'CronJob' }, { metadata: { name: 'c', uid: 'u9', namespace: 'x' } }).owner, 'u9');
  assert.equal(K.drillOf({ kind: 'ConfigMap' }, {}), null, 'a configmap: describe');

  const two = pod('g', { containers: ['app', 'sidecar'] });
  two.spec.initContainers = [{ name: 'init' }];
  const cs = K.rowsOf(pods, two, { view: 'containers' });
  assert.deepEqual(cs.map((c) => [c.container, c.init]), [['init', true], ['app', false], ['sidecar', false]]);
  assert.equal(new Set(cs.map((c) => c.uid)).size, 3, 'a row per container');

  const ev = { kind: 'Event', metadata: { name: 'e1', namespace: 'demo', uid: 'e1' }, type: 'Warning', reason: 'BackOff', message: 'Back-off\n restarting', count: 4, involvedObject: { kind: 'Pod', name: 'a' }, lastTimestamp: t(10) };
  const [erow] = K.rowsOf(RES[1], ev);
  assert.deepEqual(erow.cells.slice(1), ['Warning', 'BackOff', 'pod/a', 'Back-off restarting (×4)']);
  assert.equal(erow.state, 'warn');
  assert.deepEqual(K.defaultSort(RES[1]), { col: 'last', desc: false });

  const sec = { kind: 'Secret', metadata: { name: 's', uid: 's1' }, type: 'Opaque', data: { TOKEN: Buffer.from('hunter2').toString('base64') } };
  assert.ok(!JSON.stringify(K.rowsOf(RES[3], sec)).includes('aHVudGVy'), "a secret's row: no value");
});

test('k8s kinds: kind names, YAML, secrets, globs, the device code, names', () => {
  assert.equal(K.resolveKind(RES, 'po').group ?? '', '', 'pods: the core one, not metrics');
  assert.equal(K.resolveKind(RES, 'ev').group ?? '', '', 'events: v1, not events.k8s.io');
  assert.equal(K.resolveKind(RES, 'deploy').kind, 'Deployment');
  assert.equal(K.resolveKind(RES, 'Deployment').kind, 'Deployment');
  assert.equal(K.resolveKind(RES, 'cert').kind, 'Certificate');
  assert.equal(K.resolveKind(RES, 'events.events.k8s.io').group, 'events.k8s.io', 'by its full name');
  assert.equal(K.resolveKind(RES, 'exec'), null, 'subresources are not kinds');
  assert.ok(K.kindWords(RES).has('deployments.apps'));

  assert.equal(K.toYaml({ a: 1, b: 'x: y', c: [{ n: 'a', p: [1, 2] }, 's'], d: {}, e: 'l1\nl2\n', f: 'true', g: null }), 'a: 1\nb: "x: y"\nc:\n- "n": a\n  p:\n  - 1\n  - 2\n- s\nd: {}\ne: |\n  l1\n  l2\nf: "true"\ng: null\n');
  const s = { kind: 'Secret', metadata: { name: 's', managedFields: [{}], annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{"data":{"TOKEN":"aHVudGVyMg=="}}' } }, data: { TOKEN: Buffer.from('hunter2').toString('base64') } };
  const hidden = K.cleanObject(s);
  assert.equal(hidden.data.TOKEN, '•••');
  assert.equal(hidden.metadata.managedFields, undefined, 'managedFields folded away');
  assert.ok(!JSON.stringify(hidden).includes('aHVudGVy'), 'not in the last-applied annotation either');
  assert.equal(K.cleanObject(s, { reveal: true }).data.TOKEN, 'hunter2', 'x: decoded');
  assert.ok(K.cleanObject(s, { managed: true }).metadata.managedFields);
  assert.equal(s.data.TOKEN, Buffer.from('hunter2').toString('base64'), 'the object itself is not changed');

  assert.equal(K.matchGlobs('*prod*', 'aks-prod-1'), true);
  assert.equal(K.matchGlobs('*prod*', 'dev'), false);
  assert.equal(K.matchGlobs('', 'x'), false, 'empty: none');
  assert.equal(K.matchGlobs('dev-* staging', 'staging'), true);
  assert.equal(K.matchGlobs('a.b', 'aXb'), false, 'a dot is a dot');
  assert.deepEqual(K.deviceCode('To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code ABCD1234 to authenticate.'), { url: 'https://microsoft.com/devicelogin', code: 'ABCD1234' });
  assert.equal(K.deviceCode('nothing here'), null);
  assert.equal(K.isName('web-1.x'), true);
  for (const bad of ['-rf', 'Web', 'a b', '../x', '', 'a;b', 'x'.repeat(254)]) assert.equal(K.isName(bad), false, bad);
  assert.equal(K.jsonPath({ status: { conditions: [{ type: 'Ready', status: 'True' }] } }, '.status.conditions[?(@.type=="Ready")].status'), 'True');
  assert.deepEqual(K.printerColumns({ spec: { versions: [{ name: 'v1', additionalPrinterColumns: [{ name: 'Ready', jsonPath: '.status.ready', type: 'string' }, { name: 'Age', jsonPath: '.metadata.creationTimestamp', type: 'date' }, { name: 'Wide', jsonPath: '.x', priority: 1 }] }] } }, 'v1'), [{ label: 'READY', path: '.status.ready', type: 'text' }]);
});

test('k8s kube: what kubectl said, classified; the old table of api-resources', () => {
  assert.equal(classify('error: You must be logged in to the server (Unauthorized)').kind, 'unauthorized');
  assert.equal(classify('Unable to connect to the server: getting credentials: exec: executable kubelogin not found').kind, 'missing');
  assert.match(classify('exec: executable kubelogin not found').hint, /kubelogin.*Settings › Kubernetes › path/);
  assert.equal(classify('AzureCLICredential: ERROR: Please run az login to setup account.').kind, 'az');
  assert.equal(classify('Error from server (Forbidden): pods is forbidden: User "x" cannot list resource "pods"').kind, 'forbidden');
  assert.equal(classify('Unable to connect to the server: dial tcp 127.0.0.1:6443: connect: connection refused').kind, 'unreachable');
  assert.equal(classify('To sign in, use a web browser to open the page https://microsoft.com/devicelogin and enter the code XY12AB34 to authenticate.').code, 'XY12AB34');
  const wide = parseWide('NAME          SHORTNAMES   APIVERSION   NAMESPACED   KIND         VERBS\nbindings                   v1           true         Binding      [create]\ndeployments   deploy       apps/v1      true         Deployment   [get list watch]\n');
  assert.deepEqual(wide.map((r) => [r.name, r.group, r.version, r.namespaced, r.shortNames, r.verbs]), [
    ['bindings', '', 'v1', true, [], ['create']],
    ['deployments', 'apps', 'v1', true, ['deploy'], ['get', 'list', 'watch']],
  ]);
});

test('k8s kube: contexts, every call names its context, signing in with a device code first', async () => {
  const f = fake({ signin: { code: 'ABCD-1234', until: 'signed' } });
  const c = await f.kube.contexts();
  assert.equal(c.current, 'dev');
  assert.deepEqual(c.contexts.map((x) => [x.name, x.namespace, x.exec?.command ?? null, x.exec?.login ?? null]), [
    ['dev', 'demo', null, null],
    ['aks-prod-1', 'default', 'kubelogin', 'azurecli'],
    ['aks-old', 'default', 'kubelogin', 'interactive'],
  ]);
  // opening a context: one call, waiting for the sign-in; the code is there to show meanwhile
  const p = f.kube.ready('dev');
  const p2 = f.kube.ready('dev');
  await until(() => f.kube.status('dev').signin, 'the device code');
  assert.deepEqual(f.kube.status('dev'), { status: 'pending', signin: { url: 'https://microsoft.com/devicelogin', code: 'ABCD-1234' }, error: null, kind: null });
  f.touch('signed');
  const [res] = await Promise.all([p, p2]);
  assert.equal(res.length, RES.length + 1, "discovery's kinds, and the Helm releases");
  assert.equal(res.at(-1).name, 'helm');
  assert.equal(f.kube.status('dev').status, 'ready');
  assert.equal(f.kube.status('dev').signin, null, 'signed in: no code shown');
  const calls = f.log().filter((a) => a.includes('api-resources'));
  assert.equal(calls.length, 1, 'two tables asking at once: one sign-in');
  for (const a of f.log().filter((x) => x[0] !== 'config')) assert.ok(a.includes('--context=dev'), `names its context: ${a.join(' ')}`);
  await f.kube.ready('dev');
  assert.equal(f.log().filter((a) => a.includes('api-resources')).length, 1, 'kept');

  // a plugin not found: the context says why
  const g = fake({ fail: [{ match: 'api-resources', stderr: 'Unable to connect to the server: getting credentials: exec: executable kubelogin not found' }] });
  await assert.rejects(g.kube.ready('aks-prod-1'), /kubelogin is not found/);
  assert.equal(g.kube.status('aks-prod-1').kind, 'missing');
  g.write({}); // kubelogin installed (or the path setting fixed)
  assert.equal((await g.kube.ready('aks-prod-1')).length, RES.length + 1, 'the next try opens it (a cluster that was unreachable recovers by itself)');
  assert.equal(g.kube.status('aks-prod-1').status, 'ready');

  // an older kubectl (before 1.30): api-resources has no -o json; the wide table instead
  const old = fake({
    fail: [{ match: 'api-resources -o json', stderr: 'error: --output json is not available' }],
    wide: 'NAME          SHORTNAMES   APIVERSION   NAMESPACED   KIND         VERBS\npods          po           v1           true         Pod          [get list watch delete]\ndeployments   deploy       apps/v1      true         Deployment   [get list watch patch]\n',
  });
  const kinds = await old.kube.ready('dev');
  assert.deepEqual(kinds.map((x) => [x.name, x.group, x.version]), [['pods', '', 'v1'], ['deployments', 'apps', 'v1'], ['helm', '', 'v1']], 'read from the wide table');
  assert.equal(old.kube.status('dev').status, 'ready');

  // what runs in a terminal: built here, from checked names
  const k = createKube({ settings: () => ({ kubectl: 'kubectl', kubeconfig: '/k/config', path: '/opt/kubelogin/bin' }), env: { PATH: '/usr/bin' } });
  assert.deepEqual(k.argv.logs({ ctx: 'dev', ns: 'demo', pod: 'a', container: 'app', tail: 50 }).argv, ['kubectl', '--kubeconfig=/k/config', '--context=dev', 'logs', '-n', 'demo', '-f', '--tail=50', '-c', 'app', 'a']);
  assert.deepEqual(k.argv.logs({ ctx: 'dev', ns: 'demo', sel: 'app=web', previous: true }).argv.slice(3), ['logs', '-n', 'demo', '-f', '--tail=200', '--previous', '-l', 'app=web', '--all-containers=true', '--prefix', '--max-log-requests=20']);
  assert.equal(k.argv.logs({ ctx: 'dev', ns: 'demo', pod: 'a' }).env.PATH, `/opt/kubelogin/bin${path.delimiter}/usr/bin`, "the path setting: kubelogin found in a terminal's kubectl too");
  assert.deepEqual(k.argv.exec({ ctx: 'dev', ns: 'demo', pod: 'a', container: 'app' }).argv.slice(3, 10), ['exec', '-it', '-n', 'demo', 'a', '-c', 'app']);
  assert.deepEqual(k.argv.signin({ ctx: 'aks-prod-1', exec: { command: 'kubelogin', login: 'azurecli' } }).argv, ['az', 'login', '--use-device-code']);
  assert.deepEqual(k.argv.signin({ ctx: 'x', exec: { command: 'gke-gcloud-auth-plugin' } }).argv.slice(2), ['--context=x', 'auth', 'can-i', 'get', 'pods']);
});

test('k8s watches: list then watch, rows applied in place, 410 → a new list, a watch that ends goes on, long polls', async () => {
  const P = '/api/v1/namespaces/demo/pods';
  const a = pod('a', { rv: '5' });
  const b = pod('b', { rv: '6' });
  const f = fake({
    lists: { [P]: { rv: '10', items: [a, b] } },
    watches: {
      [P]: [
        // the first watch: b changes, c comes, a goes, then the API server ends it (its timeout)
        [{ sleep: 150 }, { ev: { type: 'MODIFIED', object: pod('b', { rv: '11', ready: false, waiting: 'CrashLoopBackOff' }) } }, { ev: { type: 'ADDED', object: pod('c', { rv: '12' }) } }, { ev: { type: 'DELETED', object: { ...a, metadata: { ...a.metadata, resourceVersion: '13' } } } }, { ev: { type: 'BOOKMARK', object: { metadata: { resourceVersion: '20' } } } }, { sleep: 800 }],
        // the second: from 20; too old (410): a new list
        [{ ev: { type: 'ERROR', object: { kind: 'Status', code: 410, reason: 'Expired', message: 'too old resource version' } } }],
        // the third (after the new list): holds
        [{ hold: true }],
      ],
    },
  });
  const W = createWatches({ kube: f.kube, coalesceMs: 50, timeout: 3000, backoff: [50] });
  const spec = { ctx: 'dev', res: RES[0], ns: 'demo' };
  const r = await W.poll(spec, { since: 0 });
  assert.equal(r.state, 'live');
  assert.equal(r.reset, true);
  assert.deepEqual(r.upsert.map((x) => x.name).sort(), ['a', 'b']);
  assert.deepEqual(r.cols.map((c) => c.id), ['name', 'ready', 'status', 'restarts', 'age', 'ip', 'node']);
  const rev1 = r.rev;
  // the changes (gathered: one answer, not one per event)
  const first = await W.poll(spec, { since: rev1 });
  assert.ok(first.upsert.length + first.remove.length >= 2, 'several changes in one answer');
  const all = await until(async () => {
    const x = await W.poll(spec, { since: rev1, wait: 0 });
    return x.remove.length ? x : null;
  }, 'the changes');
  assert.deepEqual(all.upsert.map((x) => [x.name, x.cells[2]]).sort(), [['b', 'CrashLoopBackOff'], ['c', 'Running']]);
  assert.deepEqual(all.remove, ['uid-a']);
  assert.equal(all.reset, false);
  // the watch went on from the bookmark's version; the 410 made a new list
  await until(() => f.log().filter((x) => x.join(' ').includes('watch=1')).length >= 3, 'the third watch');
  const watches = f.log().filter((x) => x.join(' ').includes('watch=1')).map((x) => new URLSearchParams(x.find((y) => y.startsWith('/api')).split('?')[1]).get('resourceVersion'));
  assert.deepEqual(watches, ['10', '20', '10'], 'from the list, from the last version seen, from a new list');
  assert.equal(f.log().filter((x) => x[0] !== 'config' && x.includes('--raw') && !x.join(' ').includes('watch=1')).length, 2, 'listed twice: at first and after 410');
  // the new list (a and b again, as at first): a difference, not everything
  const after = await until(async () => {
    const x = await W.poll(spec, { since: all.rev, wait: 0 });
    return x.upsert.length || x.remove.length ? x : null;
  }, 'the new list applied');
  assert.equal(after.reset, false);
  assert.deepEqual(after.upsert.map((x) => x.name).sort(), ['a', 'b'], 'what differs from the list: a back, b as listed');
  assert.deepEqual(after.remove, ['uid-c']);
  // a filter: failing pods only; a pod that stops failing is removed from that view
  const fail = await W.poll(spec, { since: 0, filter: 'failing', wait: 0 });
  assert.deepEqual(fail.upsert.map((x) => x.name), [], 'b is running again (as listed)');
  // one connection per poller: a second poll answers the first at once
  const now = (await W.poll(spec, { since: 0, wait: 0 })).rev;
  const t0 = Date.now();
  const long = W.poll(spec, { since: now, poller: 'p1', wait: 2000 });
  await sleep(50);
  await W.poll(spec, { since: 0, poller: 'p1', wait: 0 });
  await long;
  assert.ok(Date.now() - t0 < 1500, 'the first poll answered when the second came');
  assert.equal(W.size(), 1, 'one watch for one table');
  await W.poll({ ...spec }, { since: 0, wait: 0 });
  assert.equal(W.size(), 1, 'shared by every page asking for the same');
  W.close();
});

test('k8s watches: forbidden and expired sign-ins say so; the token expired: the context is opened again', async () => {
  const P = '/api/v1/namespaces/demo/pods';
  const f = fake({
    lists: { [P]: { rv: '3', items: [pod('a')] } },
    watches: { [P]: [[{ sleep: 100 }, { stderr: 'error: You must be logged in to the server (Unauthorized)', exit: 1 }], [{ hold: true }]] },
  });
  const W = createWatches({ kube: f.kube, coalesceMs: 20, timeout: 2000, backoff: [50] });
  const spec = { ctx: 'dev', res: RES[0], ns: 'demo' };
  await W.poll(spec, { since: 0 });
  await until(() => f.log().filter((x) => x.includes('api-resources')).length === 2, 'the context opened again after Unauthorized');
  await until(async () => (await W.poll(spec, { wait: 0 })).state === 'live', 'live again');
  W.close();

  const g = fake({ fail: [{ match: 'secrets', stderr: 'Error from server (Forbidden): secrets is forbidden: User "u" cannot list resource "secrets" in API group "" in the namespace "demo"' }] });
  const W2 = createWatches({ kube: g.kube, coalesceMs: 20, timeout: 2000, backoff: [50] });
  const r = await until(async () => {
    const x = await W2.poll({ ctx: 'dev', res: RES[3], ns: 'demo' }, { since: 0, wait: 500 });
    return x.state === 'error' ? x : null;
  }, 'forbidden');
  assert.equal(r.kind, 'forbidden');
  assert.match(r.error, /cannot list resource "secrets"/);
  W2.close();
});

// ---------------------------------------------------------------- Helm releases
/** A Helm release secret, as Helm 3 and 4 write it (the release: JSON, gzipped, base64; base64 again as secret data). */
const relSecret = (name, rev, status, { ns = 'demo', chart = 'web', ver = '1.0.0', app = '2.0', config = {} } = {}) => {
  const rel = { name, namespace: ns, version: rev, info: { status, first_deployed: t(7200), last_deployed: t(3600 - rev * 60), description: `${status} ${rev}`, notes: 'Open it at http://web' }, chart: { metadata: { name: chart, version: ver, appVersion: app } }, config, manifest: '---\nkind: Deployment\nmetadata:\n  name: web\n' };
  const inner = zlib.gzipSync(Buffer.from(JSON.stringify(rel))).toString('base64');
  return { kind: 'Secret', type: 'helm.sh/release.v1', metadata: { name: `sh.helm.release.v1.${name}.v${rev}`, namespace: ns, uid: `s-${name}-${rev}`, labels: { owner: 'helm', name, status, version: String(rev) }, resourceVersion: '1', creationTimestamp: t(3600) }, data: { release: Buffer.from(inner).toString('base64') } };
};

test('k8s helm: releases read from their secrets, the newest revision each; its history; status, values, manifest; rollback and uninstall by helm', async () => {
  const S = '/api/v1/namespaces/demo/secrets';
  const other = { kind: 'Secret', metadata: { name: 'plain', namespace: 'demo', uid: 's-plain', labels: {} }, data: {} };
  const values = { replicas: 2, db: { password: 'hunter2', host: 'db' }, apiKey: 'k' };
  const f = fake({
    lists: { [S]: { rv: '5', items: [relSecret('web', 1, 'superseded'), relSecret('web', 2, 'deployed', { config: values }), relSecret('db', 1, 'failed', { chart: 'postgres', ver: '12.1.0', app: '16' }), other] } },
    objects: { [`${S}/sh.helm.release.v1.web.v2`]: relSecret('web', 2, 'deployed', { config: values }) },
    watches: {
      [S]: [
        // an upgrade: a new revision, pending, then deployed (the one before superseded); db uninstalled
        [{ sleep: 100 }, { ev: { type: 'ADDED', object: relSecret('web', 3, 'pending-upgrade', { ver: '1.1.0' }) } }, { sleep: 100 }, { ev: { type: 'MODIFIED', object: relSecret('web', 3, 'deployed', { ver: '1.1.0' }) } }, { ev: { type: 'MODIFIED', object: relSecret('web', 2, 'superseded') } }, { ev: { type: 'DELETED', object: relSecret('db', 1, 'failed') } }, { hold: true }],
      ],
    },
  });
  assert.equal(K.resolveKind([...RES, K.HELM], 'helm'), K.HELM);
  assert.equal(K.resolveKind([...RES, K.HELM], 'hm'), K.HELM);
  const flux = { name: 'helmreleases', singularName: 'helmrelease', group: 'helm.toolkit.fluxcd.io', version: 'v2', kind: 'HelmRelease', namespaced: true, verbs: ['list', 'watch'], shortNames: ['hr'] };
  assert.equal(K.resolveKind([...RES, flux, K.HELM], 'helmrelease'), flux, "a Flux HelmRelease stays Flux's");
  assert.deepEqual(K.columnsOf(flux).map((c) => c.id), ['name', 'age'], "and has a custom resource's columns");

  const W = createWatches({ kube: f.kube, coalesceMs: 30, timeout: 3000, backoff: [50] });
  const spec = { ctx: 'dev', res: K.HELM, ns: 'demo' };
  const r = await W.poll(spec, { since: 0 });
  assert.equal(r.state, 'live');
  assert.deepEqual(r.cols.map((c) => c.id), ['name', 'rev', 'status', 'chart', 'app', 'updated']);
  const cells = (rows) => rows.map((x) => [x.uid, ...x.cells.slice(0, 4), x.state]).sort();
  assert.deepEqual(cells(r.upsert), [['demo/db', 'db', 1, 'failed', 'postgres-12.1.0', 'err'], ['demo/web', 'web', 2, 'deployed', 'web-1.0.0', 'ok']], 'a row per release: its newest revision');
  assert.equal(r.upsert.find((x) => x.name === 'db').failing, true);
  assert.deepEqual(r.upsert.find((x) => x.name === 'web').drill, { res: 'helm', view: 'history', sel: 'name=web', ns: 'demo', title: 'web' });
  const listed = f.log().find((a) => a.join(' ').includes('/secrets') && !a.join(' ').includes('watch=1'));
  assert.match(listed.join(' '), /labelSelector=owner%3Dhelm/, "only Helm's secrets are listed");
  const done = await until(async () => {
    const x = await W.poll(spec, { since: r.rev, wait: 0 });
    return x.remove.length && x.upsert.some((y) => y.cells[2] === 'deployed') ? x : null;
  }, 'the upgrade');
  assert.deepEqual(cells(done.upsert), [['demo/web', 'web', 3, 'deployed', 'web-1.1.0', 'ok']]);
  assert.deepEqual(done.remove, ['demo/db'], 'its last revision gone: the release goes');

  // its history: a row per revision, newest first
  const h = await W.poll({ ...spec, sel: 'name=web', view: 'history' }, { since: 0 });
  assert.deepEqual(h.cols.map((c) => c.id), ['rev', 'updated', 'status', 'chart', 'app', 'description']);
  assert.deepEqual(h.upsert.map((x) => [x.uid, x.rev, x.drill ?? null]).sort(), [['s-web-1', 1, null], ['s-web-2', 2, null]]);
  W.close();

  // the routes: status, values (what looks secret hidden), manifest; rollback, uninstall by helm
  const atf = stubAtf({ read_only: 'aks-*', helm: FAKE });
  const W2 = createWatches({ kube: f.kube, coalesceMs: 20, timeout: 1000 });
  const R = routesOf(atf, { kube: createKube({ settings: () => atf.settings(), env: { ...process.env, FAKE_K8S: f.dir } }), watches: W2 });
  const hist = await R['GET rows']({ ctx: 'dev', res: 'helm', ns: 'demo', sel: 'name=web', view: 'history', since: '0' });
  assert.equal(hist.cols[0].id, 'rev', 'the history view, asked by name');
  const st = (await R['GET text']({ ctx: 'dev', res: 'helm', ns: 'demo', name: 'web', mode: 'describe', rev: '2' })).text;
  assert.match(st, /^NAME: web\nNAMESPACE: demo\nREVISION: 2\nSTATUS: deployed\nCHART: web-1.0.0\n/);
  assert.match(st, /NOTES:\nOpen it at http:\/\/web/);
  const v = (await R['GET text']({ ctx: 'dev', res: 'helm', ns: 'demo', name: 'web', mode: 'values' })).text;
  assert.match(v, /replicas: 2\n/);
  assert.match(v, /password: "•••"/);
  assert.match(v, /host: db\n/);
  assert.match(v, /apiKey: "•••"/);
  assert.match((await R['GET text']({ ctx: 'dev', res: 'helm', ns: 'demo', name: 'web', mode: 'values', rev: '2', reveal: '1' })).text, /password: hunter2/);
  assert.match((await R['GET text']({ ctx: 'dev', res: 'helm', ns: 'demo', name: 'web', mode: 'manifest', rev: '2' })).text, /^---\nkind: Deployment/);
  await assert.rejects(R['GET text']({ ctx: 'dev', res: 'helm', ns: 'demo', name: 'web', mode: 'values', rev: '-1' }), /not a revision/);
  assert.match((await R['GET excerpt']({ ctx: 'dev', res: 'helm', ns: 'demo', name: 'web', rev: '2' })).text, /STATUS: deployed/);
  assert.doesNotMatch((await R['GET excerpt']({ ctx: 'dev', res: 'helm', ns: 'demo', name: 'web', rev: '2' })).text, /hunter2/, 'an excerpt: never its values');
  const can = await R['GET can']({ ctx: 'dev', res: 'helm', ns: 'demo' });
  assert.equal(can.delete, true);
  assert.ok(f.log().some((a) => a.join(' ') === '--context=dev auth can-i delete secrets -n demo'), "may I: its secrets'");

  await R['POST helm']({}, { ctx: 'dev', op: 'rollback', ns: 'demo', name: 'web', rev: 1 });
  assert.deepEqual(f.log().at(-1), ['--kube-context=dev', 'rollback', 'web', '1', '-n', 'demo']);
  await R['POST helm']({}, { ctx: 'dev', op: 'rollback', ns: 'demo', name: 'web' });
  assert.deepEqual(f.log().at(-1), ['--kube-context=dev', 'rollback', 'web', '-n', 'demo'], 'no revision: the one before');
  await R['POST helm']({}, { ctx: 'dev', op: 'uninstall', ns: 'demo', names: ['web', 'db'] });
  assert.deepEqual(f.log().at(-1), ['--kube-context=dev', 'uninstall', 'web', 'db', '-n', 'demo']);
  await assert.rejects(R['POST helm']({}, { ctx: 'dev', op: 'uninstall', ns: 'demo', names: ['--all'] }), /not a Kubernetes name/);
  await assert.rejects(R['POST helm']({}, { ctx: 'aks-prod-1', op: 'rollback', ns: 'demo', name: 'web' }), /read-only/);
  await assert.rejects(R['POST helm']({}, { ctx: 'dev', op: 'upgrade', ns: 'demo', name: 'web' }), /rollback or uninstall/);
  await assert.rejects(R['POST delete']({}, { ctx: 'dev', res: 'helm', ns: 'demo', names: ['web'] }), /uninstalled/);
  W2.close();
});

// ---------------------------------------------------------------- the routes
function stubAtf(settings = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-k8s-state-'));
  const started = [];
  const sessions = new Map();
  return {
    started,
    sessionsMap: sessions,
    settings: () => ({ contexts: '*', read_only: '', confirm_name: '*prod*', log_tail: 200, badge: 'failing', kubectl: FAKE, kubeconfig: '', path: '', ...settings }),
    log: () => {},
    user: () => 'human',
    stateDir: () => dir,
    sessions: {
      start: async (o) => {
        const id = `ws-${started.length}`;
        started.push(o);
        sessions.set(id, { id, name: o.name, exited: false });
        return { id, name: o.name };
      },
      get: (id) => sessions.get(id) || null,
      remove: async (id) => (sessions.delete(id), { ok: true }),
    },
  };
}

test('k8s routes: checked names, contexts the settings list, read-only refused, commands built on the server', async () => {
  const P = '/api/v1/namespaces/demo/pods';
  const f = fake({ lists: { [P]: { rv: '1', items: [pod('a')] } }, objects: { '/apis/apps/v1/namespaces/demo/deployments/web': { kind: 'Deployment', metadata: { name: 'web', namespace: 'demo' }, spec: { selector: { matchLabels: { app: 'web' } } } }, '/api/v1/namespaces/demo/pods/a': pod('a', { containers: ['app', 'sidecar'] }), '/api/v1/namespaces/demo/secrets/s': { kind: 'Secret', metadata: { name: 's' }, data: { K: Buffer.from('v').toString('base64') } } }, cani: { 'delete pods': 'no' } });
  const atf = stubAtf({ read_only: 'aks-*' });
  const W = createWatches({ kube: f.kube, coalesceMs: 20, timeout: 1000 });
  const R = routesOf(atf, { kube: f.kube, watches: W });

  const cs = await R['GET contexts']({});
  assert.deepEqual(cs.contexts.map((c) => [c.name, c.readOnly, c.confirmName, !!c.warn]), [
    ['dev', false, false, false],
    ['aks-prod-1', true, true, false],
    ['aks-old', true, false, true],
  ]);
  assert.match(cs.contexts[2].warn, /azurecli|devicecode/, 'interactive kubelogin: says how to fix it');
  const R2 = routesOf(stubAtf({ contexts: 'dev' }), { kube: f.kube, watches: W });
  assert.deepEqual((await R2['GET contexts']({})).contexts.map((c) => c.name), ['dev'], 'only those the setting lists');
  await assert.rejects(R2['GET rows']({ ctx: 'aks-prod-1', res: 'pods' }), /no context/);

  const rows = await R['GET rows']({ ctx: 'dev', res: 'pods', ns: 'demo', since: '0' });
  const t0 = Date.now();
  await R['GET rows']({ ctx: 'dev', res: 'pods', ns: 'demo', since: String(rows.rev), wait: '0' });
  assert.ok(Date.now() - t0 < 500, 'wait=0 (a badge): answered at once, nothing new');
  assert.deepEqual(rows.upsert.map((x) => x.name), ['a']);
  await assert.rejects(R['GET rows']({ ctx: 'dev', res: 'nope', ns: 'demo' }), /no kind nope/);
  await assert.rejects(R['GET rows']({ ctx: 'dev', res: 'pods', ns: '../x' }), /not a namespace/);
  await assert.rejects(R['GET rows']({ ctx: 'dev', res: 'pods', ns: 'demo', sel: 'a=b; rm -rf' }), /label selector/);
  await assert.rejects(R['GET rows']({ ctx: 'dev', res: 'pods', ns: 'demo', fsel: 'spec.x=y' }), /field selector/);

  // describe, yaml: a secret's values hidden unless asked
  assert.match((await R['GET text']({ ctx: 'dev', res: 'secrets', ns: 'demo', name: 's', mode: 'yaml' })).text, /K: "•••"/);
  assert.match((await R['GET text']({ ctx: 'dev', res: 'secrets', ns: 'demo', name: 's', mode: 'yaml', reveal: '1' })).text, /K: v\n/);
  await assert.rejects(R['GET text']({ ctx: 'dev', res: 'pods', ns: 'demo', name: '--all', mode: 'describe' }), /not a Kubernetes name/);
  assert.deepEqual(await R['GET containers']({ ctx: 'dev', ns: 'demo', pod: 'a' }), { containers: ['app', 'sidecar'] });

  // may I: asked of the cluster
  const can = await R['GET can']({ ctx: 'dev', res: 'pods', ns: 'demo' });
  assert.equal(can.delete, false);
  assert.equal(can.exec, true);

  // changing: built here; refused in a read-only context
  const n0 = f.log().length;
  await R['POST delete']({}, { ctx: 'dev', res: 'pods', ns: 'demo', names: ['a', 'b'], force: true });
  assert.deepEqual(f.log().slice(n0).at(-1), ['--context=dev', 'delete', 'pods', 'a', 'b', '-n', 'demo', '--wait=false', '--grace-period=0', '--force']);
  await assert.rejects(R['POST delete']({}, { ctx: 'dev', res: 'pods', ns: 'demo', names: ['a', '-A'] }), /not a Kubernetes name/);
  await assert.rejects(R['POST delete']({}, { ctx: 'aks-prod-1', res: 'pods', ns: 'demo', names: ['a'] }), /read-only/);
  await assert.rejects(R['POST shell']({}, { ctx: 'aks-prod-1', ns: 'demo', pod: 'a' }), /read-only/, 'no shell in a read-only context');
  await R['POST scale']({}, { ctx: 'dev', res: 'deployments.apps', ns: 'demo', name: 'web', replicas: 0 });
  assert.deepEqual(f.log().at(-1), ['--context=dev', 'scale', 'deployments.apps', 'web', '-n', 'demo', '--replicas=0']);
  await assert.rejects(R['POST scale']({}, { ctx: 'dev', res: 'deployments.apps', ns: 'demo', name: 'web', replicas: -1 }), /whole number/);
  await assert.rejects(R['POST scale']({}, { ctx: 'dev', res: 'pods', ns: 'demo', name: 'a', replicas: 1 }), /does not scale/);
  await R['POST restart']({}, { ctx: 'dev', res: 'deployments.apps', ns: 'demo', name: 'web' });
  assert.deepEqual(f.log().at(-1), ['--context=dev', 'rollout', 'restart', 'deployments.apps/web', '-n', 'demo']);

  // terminals: sessions of no project; a deployment's logs: its pods by its selector
  await R['POST logs']({}, { ctx: 'dev', res: 'deployments.apps', ns: 'demo', name: 'web' });
  assert.equal(atf.started.at(-1).root, null, 'of no project');
  assert.ok(atf.started.at(-1).argv.join(' ').includes('-l app=web --all-containers=true --prefix'));
  assert.match(atf.started.at(-1).name, /^k8s · logs deployment\/web/);
  const s1 = await R['POST shell']({}, { ctx: 'dev', ns: 'demo', pod: 'a', container: 'app' });
  const s2 = await R['POST shell']({}, { ctx: 'dev', ns: 'demo', pod: 'a', container: 'app' });
  assert.equal(s2.id, s1.id, 's again: the same shell, while it runs');
  atf.sessionsMap.get(s1.id).exited = true;
  assert.notEqual((await R['POST shell']({}, { ctx: 'dev', ns: 'demo', pod: 'a', container: 'app' })).id, s1.id, 'ended: a new one');
  await R['POST end']({}, { id: s1.id });
  assert.equal(atf.sessionsMap.has(s1.id), false);

  // kept per user
  await R['POST state']({}, { state: { ctx: 'dev', ns: { dev: 'demo' } } });
  assert.deepEqual((await R['GET state']({})).state, { ctx: 'dev', ns: { dev: 'demo' } });
  assert.ok(fs.existsSync(path.join(atf.stateDir(), 'human.json')));
  // merged: a window of its own on one context sends no tabs, and leaves the main window's
  await R['POST state']({}, { state: { ctx: 'dev', tabs: ['dev', 'aks-prod-1'], tab: 'aks-prod-1' } });
  await R['POST state']({}, { state: { ns: { dev: 'other' } } });
  assert.deepEqual((await R['GET state']({})).state, { ctx: 'dev', ns: { dev: 'other' }, tabs: ['dev', 'aks-prod-1'], tab: 'aks-prod-1' });
  assert.deepEqual((await R['GET search']({ q: 'a' })).items.map((x) => [x.name, x.ctx, x.res]), [['a', 'dev', 'pods']]);
  W.close();
});
