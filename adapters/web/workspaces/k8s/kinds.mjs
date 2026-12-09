// Kubernetes (docs/k8s-design.md): what a resource looks like in a table, pure functions
// used by the page and the server (and tested in node). Per kind: its columns, a row of
// cells from an object, the row's state (ok / warn / err / dim), how to drill down; and
// the helpers around them (ages as kubectl prints them, a pod's status as kubectl computes
// it, YAML, kind names, globs, kubelogin's device-code message).

/** Ages as kubectl prints them (HumanDuration): 5s, 3m12s, 4h, 2d3h, 40d, 2y. */
export function age(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const s = Math.floor(ms / 1000);
  if (s < 120) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 10) return s % 60 ? `${m}m${s % 60}s` : `${m}m`;
  if (m < 180) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 8) return m % 60 ? `${h}h${m % 60}m` : `${h}h`;
  if (h < 48) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d < 8) return h % 24 ? `${d}d${h % 24}h` : `${d}d`;
  if (d < 365 * 2) return `${d}d`;
  const y = Math.floor(d / 365);
  return d % 365 && y < 8 ? `${y}y${d % 365}d` : `${y}y`;
}

const ts = (t) => (t ? Date.parse(t) : NaN);
const created = (o) => ts(o?.metadata?.creationTimestamp);

/** A label selector (spec.selector: matchLabels and matchExpressions) as kubectl's -l takes it. */
export function selectorString(sel) {
  if (!sel || typeof sel !== 'object') return '';
  const out = [];
  const ml = sel.matchLabels || (sel.matchExpressions ? {} : sel); // a service's selector is a plain map
  for (const [k, v] of Object.entries(ml || {})) if (typeof v === 'string') out.push(`${k}=${v}`);
  for (const e of sel.matchExpressions || []) {
    const vs = (e.values || []).join(',');
    if (e.operator === 'In') out.push(`${e.key} in (${vs})`);
    else if (e.operator === 'NotIn') out.push(`${e.key} notin (${vs})`);
    else if (e.operator === 'Exists') out.push(e.key);
    else if (e.operator === 'DoesNotExist') out.push(`!${e.key}`);
  }
  return out.join(',');
}

/** A pod's STATUS, READY and RESTARTS as kubectl computes them (printPod). */
export function podStatus(pod) {
  const st = pod.status || {};
  const spec = pod.spec || {};
  let reason = st.reason || st.phase || 'Unknown';
  let restarts = 0;
  let ready = 0;
  const total = (spec.containers || []).length;
  let initializing = false;
  const inits = st.initContainerStatuses || [];
  for (let i = 0; i < inits.length; i++) {
    const c = inits[i];
    restarts += c.restartCount || 0;
    const t = c.state?.terminated;
    const w = c.state?.waiting;
    if (t && t.exitCode === 0) continue;
    // a sidecar (an init container that keeps running) that is ready does not hold the pod
    if (c.state?.running && c.started && (spec.initContainers || [])[i]?.restartPolicy === 'Always') continue;
    if (t) reason = t.reason ? `Init:${t.reason}` : t.signal ? `Init:Signal:${t.signal}` : `Init:ExitCode:${t.exitCode}`;
    else if (w?.reason && w.reason !== 'PodInitializing') reason = `Init:${w.reason}`;
    else reason = `Init:${i}/${(spec.initContainers || []).length}`;
    initializing = true;
    break;
  }
  if (!initializing) {
    let running = false;
    const cs = [...(st.containerStatuses || [])].reverse();
    for (const c of cs) {
      restarts += c.restartCount || 0;
      const t = c.state?.terminated;
      const w = c.state?.waiting;
      if (w?.reason) reason = w.reason;
      else if (t?.reason) reason = t.reason;
      else if (t) reason = t.signal ? `Signal:${t.signal}` : `ExitCode:${t.exitCode}`;
      else if (c.ready && c.state?.running) running = true;
      if (c.ready) ready++;
    }
    if (reason === 'Completed' && running) reason = (st.conditions || []).some((x) => x.type === 'Ready' && x.status === 'True') ? 'Running' : 'NotReady';
  } else for (const c of st.containerStatuses || []) (restarts += c.restartCount || 0), c.ready && ready++;
  if (pod.metadata?.deletionTimestamp) reason = st.reason === 'NodeLost' ? 'Unknown' : 'Terminating';
  return { reason, ready, total, restarts };
}

const ERR_REASON = /BackOff|Err|Error|OOMKilled|Unknown|Evicted|Failed|ExitCode|Signal|Invalid|DeadlineExceeded|NodeLost|ContainerStatusUnknown|Preempting/;
/** A pod's state: err (failing), warn (on its way, or not ready), dim (ending, completed), ok. */
export function podState(pod, s = podStatus(pod)) {
  if (s.reason === 'Terminating') return 'dim';
  if (s.reason === 'Completed' || s.reason === 'Succeeded') return 'dim';
  if (ERR_REASON.test(s.reason)) return 'err';
  if (s.reason === 'Running' && s.ready === s.total) return 'ok';
  return 'warn';
}
/** Whether a pod counts as failing (the tab's badge, `/failing`): failing, not being deleted. */
export const failing = (pod) => !pod.metadata?.deletionTimestamp && podState(pod) === 'err';

// ---------------------------------------------------------------- columns per kind
// A column: {id, label, type: 'text' | 'num' | 'age', letter (shift+letter sorts by it)}.
// A row: {uid, name, ns, cells: [...], state, owners: [uid], failing?, drill?}; an 'age'
// cell is a time (ms; the page shows how long ago), so ages count without the server.
const C = (id, label, type = 'text', letter) => ({ id, label, type, letter: letter || label[0] });
const NAME = C('name', 'NAME', 'text', 'N');
const AGE = C('age', 'AGE', 'age', 'A');
const NS = C('ns', 'NAMESPACE', 'text', 'P'); // k9s: shift+P sorts by namespace

const ports = (ps = []) => ps.map((p) => `${p.port}${p.nodePort ? `:${p.nodePort}` : ''}/${p.protocol || 'TCP'}`).join(',') || '<none>';
const n = (x) => (Number.isFinite(x) ? x : 0);
const dur = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? age(b - a) : '');
const lastSeen = (e) => ts(e.lastTimestamp) || ts(e.deprecatedLastTimestamp) || ts(e.eventTime) || ts(e.series?.lastObservedTime) || created(e);
const nodeRoles = (o) => Object.keys(o.metadata?.labels || {}).filter((k) => k.startsWith('node-role.kubernetes.io/')).map((k) => k.slice(24)).join(',') || '<none>';

/** Per kind (`Kind` of the object, or the virtual 'Container'): its columns and its cells. */
const KINDS = {
  Pod: {
    cols: [NAME, C('ready', 'READY', 'text', 'R'), C('status', 'STATUS', 'text', 'S'), C('restarts', 'RESTARTS', 'num', 'T'), AGE, C('ip', 'IP', 'text', 'I'), C('node', 'NODE', 'text', 'O')],
    cells(o) {
      const s = podStatus(o);
      return { cells: [`${s.ready}/${s.total}`, s.reason, s.restarts, created(o), o.status?.podIP || '', o.spec?.nodeName || ''], state: podState(o, s), failing: failing(o) };
    },
  },
  Deployment: {
    cols: [NAME, C('ready', 'READY', 'text', 'R'), C('uptodate', 'UP-TO-DATE', 'num', 'U'), C('available', 'AVAILABLE', 'num', 'V'), AGE],
    cells(o) {
      const want = n(o.spec?.replicas ?? 1);
      const ready = n(o.status?.readyReplicas);
      return { cells: [`${ready}/${want}`, n(o.status?.updatedReplicas), n(o.status?.availableReplicas), created(o)], state: want === 0 ? 'dim' : ready < want ? 'warn' : 'ok' };
    },
  },
  StatefulSet: {
    cols: [NAME, C('ready', 'READY', 'text', 'R'), AGE],
    cells(o) {
      const want = n(o.spec?.replicas ?? 1);
      const ready = n(o.status?.readyReplicas);
      return { cells: [`${ready}/${want}`, created(o)], state: want === 0 ? 'dim' : ready < want ? 'warn' : 'ok' };
    },
  },
  DaemonSet: {
    cols: [NAME, C('desired', 'DESIRED', 'num', 'D'), C('current', 'CURRENT', 'num', 'C'), C('ready', 'READY', 'num', 'R'), C('uptodate', 'UP-TO-DATE', 'num', 'U'), C('available', 'AVAILABLE', 'num', 'V'), AGE],
    cells(o) {
      const s = o.status || {};
      return { cells: [n(s.desiredNumberScheduled), n(s.currentNumberScheduled), n(s.numberReady), n(s.updatedNumberScheduled), n(s.numberAvailable), created(o)], state: n(s.numberReady) < n(s.desiredNumberScheduled) ? 'warn' : 'ok' };
    },
  },
  ReplicaSet: {
    cols: [NAME, C('desired', 'DESIRED', 'num', 'D'), C('current', 'CURRENT', 'num', 'C'), C('ready', 'READY', 'num', 'R'), AGE],
    cells(o) {
      const want = n(o.spec?.replicas ?? 1);
      return { cells: [want, n(o.status?.replicas), n(o.status?.readyReplicas), created(o)], state: want === 0 ? 'dim' : n(o.status?.readyReplicas) < want ? 'warn' : 'ok' };
    },
  },
  Job: {
    cols: [NAME, C('status', 'STATUS', 'text', 'S'), C('completions', 'COMPLETIONS', 'text', 'O'), C('duration', 'DURATION', 'text', 'D'), AGE],
    cells(o) {
      const cond = (t) => (o.status?.conditions || []).some((c) => c.type === t && c.status === 'True');
      const status = cond('Failed') ? 'Failed' : cond('Complete') ? 'Complete' : o.spec?.suspend ? 'Suspended' : 'Running';
      const end = ts(o.status?.completionTime) || (status === 'Running' ? Date.now() : NaN);
      return {
        cells: [status, `${n(o.status?.succeeded)}/${o.spec?.completions ?? 1}`, dur(ts(o.status?.startTime), end), created(o)],
        state: status === 'Failed' ? 'err' : status === 'Complete' ? 'dim' : status === 'Suspended' ? 'dim' : n(o.status?.failed) ? 'warn' : 'ok',
      };
    },
  },
  CronJob: {
    cols: [NAME, C('schedule', 'SCHEDULE', 'text', 'H'), C('suspend', 'SUSPEND', 'text', 'U'), C('active', 'ACTIVE', 'num', 'C'), C('last', 'LAST SCHEDULE', 'age', 'L'), AGE],
    cells(o) {
      return { cells: [o.spec?.schedule || '', String(!!o.spec?.suspend), (o.status?.active || []).length, ts(o.status?.lastScheduleTime), created(o)], state: o.spec?.suspend ? 'dim' : 'ok' };
    },
  },
  Service: {
    cols: [NAME, C('type', 'TYPE', 'text', 'T'), C('cip', 'CLUSTER-IP', 'text', 'I'), C('eip', 'EXTERNAL-IP', 'text', 'E'), C('ports', 'PORTS', 'text', 'O'), AGE],
    cells(o) {
      const s = o.spec || {};
      const ext = (o.status?.loadBalancer?.ingress || []).map((x) => x.ip || x.hostname).concat(s.externalIPs || []).join(',') || (s.type === 'LoadBalancer' ? '<pending>' : s.type === 'ExternalName' ? s.externalName : '<none>');
      return { cells: [s.type || 'ClusterIP', s.clusterIP || '', ext, ports(s.ports), created(o)], state: ext === '<pending>' ? 'warn' : 'ok' };
    },
  },
  Ingress: {
    cols: [NAME, C('class', 'CLASS', 'text', 'C'), C('hosts', 'HOSTS', 'text', 'H'), C('address', 'ADDRESS', 'text', 'D'), C('ports', 'PORTS', 'text', 'O'), AGE],
    cells(o) {
      const s = o.spec || {};
      const hosts = [...new Set((s.rules || []).map((r) => r.host || '*'))].join(',') || '*';
      const addr = (o.status?.loadBalancer?.ingress || []).map((x) => x.ip || x.hostname).join(',');
      return { cells: [s.ingressClassName || '<none>', hosts, addr, s.tls?.length ? '80, 443' : '80', created(o)], state: addr ? 'ok' : 'warn' };
    },
  },
  ConfigMap: {
    cols: [NAME, C('data', 'DATA', 'num', 'D'), AGE],
    cells: (o) => ({ cells: [Object.keys(o.data || {}).length + Object.keys(o.binaryData || {}).length, created(o)], state: 'ok' }),
  },
  // a secret's row: its type and how many keys, never a value
  Secret: {
    cols: [NAME, C('type', 'TYPE', 'text', 'T'), C('data', 'DATA', 'num', 'D'), AGE],
    cells: (o) => ({ cells: [o.type || 'Opaque', Object.keys(o.data || {}).length, created(o)], state: 'ok' }),
  },
  Event: {
    cols: [C('last', 'LAST SEEN', 'age', 'L'), C('type', 'TYPE', 'text', 'T'), C('reason', 'REASON', 'text', 'R'), C('object', 'OBJECT', 'text', 'O'), C('message', 'MESSAGE', 'text', 'M')],
    sort: { col: 'last', desc: false }, // an age column: ascending is the youngest first
    cells(o) {
      const inv = o.involvedObject || o.regarding || {};
      const count = o.count || o.series?.count || o.deprecatedCount || 1;
      return { cells: [lastSeen(o), o.type || '', o.reason || '', `${String(inv.kind || '').toLowerCase()}/${inv.name || ''}`, (o.message || o.note || '').replace(/\s+/g, ' ') + (count > 1 ? ` (×${count})` : '')], state: o.type === 'Warning' ? 'warn' : 'ok' };
    },
  },
  Node: {
    cols: [NAME, C('status', 'STATUS', 'text', 'S'), C('roles', 'ROLES', 'text', 'R'), AGE, C('version', 'VERSION', 'text', 'V'), C('cpu', 'CPU', 'text', 'C'), C('mem', 'MEMORY', 'text', 'M')],
    cells(o) {
      const ready = (o.status?.conditions || []).find((c) => c.type === 'Ready');
      let st = ready?.status === 'True' ? 'Ready' : ready ? 'NotReady' : 'Unknown';
      if (o.spec?.unschedulable) st += ',SchedulingDisabled';
      return { cells: [st, nodeRoles(o), created(o), o.status?.nodeInfo?.kubeletVersion || '', o.status?.capacity?.cpu || '', o.status?.capacity?.memory || ''], state: st === 'Ready' ? 'ok' : st.startsWith('Ready') ? 'warn' : 'err' };
    },
  },
  Namespace: {
    cols: [NAME, C('status', 'STATUS', 'text', 'S'), AGE],
    cells: (o) => ({ cells: [o.status?.phase || '', created(o)], state: o.status?.phase === 'Terminating' ? 'dim' : 'ok' }),
  },
  PersistentVolumeClaim: {
    cols: [NAME, C('status', 'STATUS', 'text', 'S'), C('volume', 'VOLUME', 'text', 'V'), C('capacity', 'CAPACITY', 'text', 'C'), C('modes', 'ACCESS MODES', 'text', 'M'), C('class', 'STORAGECLASS', 'text', 'L'), AGE],
    cells: (o) => ({ cells: [o.status?.phase || '', o.spec?.volumeName || '', o.status?.capacity?.storage || '', (o.status?.accessModes || o.spec?.accessModes || []).map(short).join(','), o.spec?.storageClassName || '', created(o)], state: o.status?.phase === 'Bound' ? 'ok' : o.status?.phase === 'Lost' ? 'err' : 'warn' }),
  },
  PersistentVolume: {
    cols: [NAME, C('capacity', 'CAPACITY', 'text', 'C'), C('modes', 'ACCESS MODES', 'text', 'M'), C('reclaim', 'RECLAIM POLICY', 'text', 'R'), C('status', 'STATUS', 'text', 'S'), C('claim', 'CLAIM', 'text', 'L'), C('class', 'STORAGECLASS', 'text', 'G'), AGE],
    cells: (o) => ({ cells: [o.spec?.capacity?.storage || '', (o.spec?.accessModes || []).map(short).join(','), o.spec?.persistentVolumeReclaimPolicy || '', o.status?.phase || '', o.spec?.claimRef ? `${o.spec.claimRef.namespace}/${o.spec.claimRef.name}` : '', o.spec?.storageClassName || '', created(o)], state: o.status?.phase === 'Failed' ? 'err' : o.status?.phase === 'Released' ? 'dim' : 'ok' }),
  },
  // a pod's containers (the drill-down of a pod): init containers too
  Container: {
    cols: [NAME, C('image', 'IMAGE', 'text', 'I'), C('ready', 'READY', 'text', 'R'), C('state', 'STATE', 'text', 'S'), C('restarts', 'RESTARTS', 'num', 'T'), C('ports', 'PORTS', 'text', 'O'), C('init', 'INIT', 'text', 'L')],
  },
};
// Helm releases (`:helm`, as k9s): not a kind of the API, but Helm's release secrets read
// (helm.mjs); a row is a release's newest revision, its history (⏎) one per revision
const HELM_ROWS = {
  cols: [NAME, C('rev', 'REVISION', 'num', 'R'), C('status', 'STATUS', 'text', 'S'), C('chart', 'CHART', 'text', 'C'), C('app', 'APP VERSION', 'text', 'V'), C('updated', 'UPDATED', 'age', 'U')],
  cells: (o) => ({ cells: [o.release.rev, o.release.status, o.release.chart, o.release.app, o.release.updated], ...releaseState(o.release.status) }),
};
const HELM_HISTORY = {
  noName: true,
  cols: [C('rev', 'REVISION', 'num', 'R'), C('updated', 'UPDATED', 'age', 'U'), C('status', 'STATUS', 'text', 'S'), C('chart', 'CHART', 'text', 'C'), C('app', 'APP VERSION', 'text', 'V'), C('description', 'DESCRIPTION', 'text', 'D')],
  cells: (o) => ({ cells: [o.release.rev, o.release.updated, o.release.status, o.release.chart, o.release.app, o.release.description], ...releaseState(o.release.status) }),
};
/** A release's state: failed is failing; pending-install/upgrade/rollback, uninstalling: on their way; superseded, uninstalled: past. */
const releaseState = (st) => (st === 'failed' ? { state: 'err', failing: true } : /^pending|^uninstalling|^unknown/.test(st) ? { state: 'warn' } : st === 'superseded' || st === 'uninstalled' ? { state: 'dim' } : { state: 'ok' });
const short = (m) => ({ ReadWriteOnce: 'RWO', ReadOnlyMany: 'ROX', ReadWriteMany: 'RWX', ReadWriteOncePod: 'RWOP' })[m] || m;

/** A pod's containers as rows (the Container view): init containers first. */
export function containerRows(pod) {
  const out = [];
  const st = new Map([...(pod.status?.initContainerStatuses || []), ...(pod.status?.containerStatuses || [])].map((c) => [c.name, c]));
  const add = (c, init) => {
    const s = st.get(c.name) || {};
    const state = s.state?.running ? 'Running' : s.state?.waiting ? s.state.waiting.reason || 'Waiting' : s.state?.terminated ? s.state.terminated.reason || `ExitCode:${s.state.terminated.exitCode}` : 'Unknown';
    const done = s.state?.terminated && s.state.terminated.exitCode === 0;
    out.push({
      uid: `${pod.metadata.uid}/${c.name}`,
      name: c.name,
      ns: pod.metadata.namespace,
      pod: pod.metadata.name,
      container: c.name,
      init,
      cells: [c.image || '', String(!!s.ready), state, s.restartCount || 0, (c.ports || []).map((p) => `${p.name ? p.name + ':' : ''}${p.containerPort}/${p.protocol || 'TCP'}`).join(',') || '', init ? 'yes' : ''],
      state: done ? 'dim' : ERR_REASON.test(state) ? 'err' : s.ready ? 'ok' : 'warn',
    });
  };
  for (const c of pod.spec?.initContainers || []) add(c, true);
  for (const c of pod.spec?.containers || []) add(c, false);
  return out;
}

/** A CRD's own columns (additionalPrinterColumns), as {label, path, type}; simple JSON paths only. */
export function printerColumns(crd, version) {
  const v = (crd?.spec?.versions || []).find((x) => x.name === version) || (crd?.spec?.versions || [])[0];
  return (v?.additionalPrinterColumns || crd?.spec?.additionalPrinterColumns || [])
    .filter((c) => c.name && c.jsonPath && !(c.priority > 0) && c.name.toUpperCase() !== 'AGE')
    .slice(0, 6)
    .map((c) => ({ label: c.name.toUpperCase(), path: c.jsonPath, type: c.type === 'date' ? 'age' : c.type === 'integer' || c.type === 'number' ? 'num' : 'text' }));
}
/** `.spec.foo.bar`, `.status.conditions[0].type`, `.items[*].name`: what printer columns use. */
export function jsonPath(o, p) {
  const parts = String(p).replace(/^\{|\}$/g, '').replace(/^\./, '').match(/[^.[\]]+|\[[^\]]*\]/g) || [];
  let cur = [o];
  for (const part of parts) {
    if (part.startsWith('[')) {
      const k = part.slice(1, -1);
      if (k === '*') cur = cur.flatMap((x) => (Array.isArray(x) ? x : []));
      else if (/^-?\d+$/.test(k)) cur = cur.map((x) => (Array.isArray(x) ? x.at(Number(k)) : undefined));
      else if (/^\?\(@\.(\w+)=="?([^"]*)"?\)$/.test(k)) {
        const [, f, v] = /^\?\(@\.(\w+)=="?([^"]*)"?\)$/.exec(k);
        cur = cur.flatMap((x) => (Array.isArray(x) ? x.filter((y) => String(y?.[f]) === v) : []));
      } else cur = cur.map((x) => x?.[k.replace(/^'|'$/g, '')]);
    } else cur = cur.map((x) => (x == null ? undefined : x[part]));
  }
  const vals = cur.filter((x) => x !== undefined && x !== null);
  return vals.length ? vals.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(',') : '';
}

/** A kind's columns and cells (the Helm releases by `virtual`: a Flux HelmRelease is a kind of its own). */
const kindOf = (res, view = '') => (res.virtual === 'helm' ? (view === 'history' ? HELM_HISTORY : HELM_ROWS) : KINDS[res.kind]);
/**
 * The columns of a table: the kind's own (or NAME, the CRD's printer columns, AGE), with
 * NAMESPACE first when all namespaces show. `res`: a resource from discovery ({kind,
 * namespaced}); `view`: 'containers' for a pod's containers.
 */
export function columnsOf(res, { allNs = false, view = '', crd = null } = {}) {
  const k = view === 'containers' ? KINDS.Container : kindOf(res, view);
  const cols = k ? k.cols : [NAME, ...(crd || []).map((c, i) => C(`p${i}`, c.label, c.type, '')), AGE];
  return allNs && res.namespaced && view !== 'containers' ? [NS, ...cols] : cols;
}
/** The table's first sort: by name, events newest first. */
export const defaultSort = (res, view = '') => (view === 'history' ? { col: 'rev', desc: true } : (view !== 'containers' && kindOf(res)?.sort) || { col: 'name', desc: false });

/**
 * An object's rows (one; a pod's containers in the 'containers' view), cells in the order of
 * `columnsOf(res, {allNs})`.
 */
export function rowsOf(res, o, { allNs = false, view = '', crd = null } = {}) {
  if (view === 'containers') return containerRows(o);
  const k = kindOf(res, view);
  const md = o.metadata || {};
  let r;
  if (k?.cells) r = k.cells(o);
  else r = { cells: [...(crd || []).map((c) => (c.type === 'age' ? ts(jsonPath(o, c.path)) : jsonPath(o, c.path))), created(o)], state: md.deletionTimestamp ? 'dim' : 'ok' };
  // NAME first (an event's table has none: its object says what it is about), NAMESPACE before it
  let cells = res.kind === 'Event' || k?.noName ? r.cells : [md.name, ...r.cells];
  if (allNs && res.namespaced) cells = [md.namespace || '', ...cells];
  if (md.deletionTimestamp && r.state !== 'err') r.state = 'dim';
  const row = { uid: md.uid || `${md.namespace}/${md.name}`, name: md.name, ns: md.namespace || '', cells, state: r.state, owners: (md.ownerReferences || []).map((x) => x.uid), labels: md.labels || {} };
  if (r.failing) row.failing = true;
  if (o.release) row.rev = o.release.rev;
  const d = view === 'history' ? null : drillOf(res, o);
  if (d) row.drill = d;
  if (res.kind === 'Event') row.about = { kind: (o.involvedObject || o.regarding || {}).kind, name: (o.involvedObject || o.regarding || {}).name, ns: (o.involvedObject || o.regarding || {}).namespace };
  return [row];
}

/**
 * Where ⏎ goes from a resource (docs/k8s-design.md §3): {res: 'pods', sel} (a label
 * selector), {res: 'pods', fsel} (a field selector), {res: 'jobs.batch', owner: uid}, {res:
 * 'pods', ns} (a namespace's pods), {view: 'containers'} (a pod's), {logs: true} (a
 * container), {ctx} (a context), or null (describe).
 */
export function drillOf(res, o) {
  const k = res.kind;
  if (['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job'].includes(k)) {
    const sel = selectorString(o.spec?.selector);
    return sel ? { res: 'pods', sel, ns: o.metadata?.namespace, title: `${o.metadata?.name}` } : null;
  }
  if (k === 'Service') {
    const sel = selectorString(o.spec?.selector || {});
    return sel ? { res: 'pods', sel, ns: o.metadata?.namespace, title: o.metadata?.name } : null;
  }
  if (k === 'CronJob') return { res: 'jobs.batch', owner: o.metadata?.uid, ns: o.metadata?.namespace, title: o.metadata?.name };
  if (k === 'Node') return { res: 'pods', fsel: `spec.nodeName=${o.metadata?.name}`, ns: '', title: o.metadata?.name };
  if (k === 'Namespace') return { res: 'pods', ns: o.metadata?.name, setNs: true };
  if (res.virtual === 'helm') return { res: 'helm', view: 'history', sel: `name=${o.metadata?.name}`, ns: o.metadata?.namespace, title: o.metadata?.name };
  if (k === 'Pod') return { view: 'containers', res: 'pods', fsel: `metadata.name=${o.metadata?.name}`, ns: o.metadata?.namespace, title: o.metadata?.name };
  return null;
}

// ---------------------------------------------------------------- kinds by name
/** A resource's key: `pods`, `deployments.apps`: what the page and the routes name it by. */
export const resKey = (r) => (r.group ? `${r.name}.${r.group}` : r.name);
/**
 * Helm's releases as a kind (`:helm`, `:hm`, `:charts`, as k9s), added to every context's
 * discovery: read from the release secrets Helm keeps (type helm.sh/release.v1, label
 * owner=helm), so listing them needs a role that may list secrets.
 */
export const HELM = Object.freeze({ name: 'helm', singularName: '', group: '', version: 'v1', kind: 'HelmRelease', namespaced: true, shortNames: ['hm', 'chart', 'charts', 'release', 'releases'], verbs: ['list', 'watch', 'delete'], virtual: 'helm' });
/** Where the releases are read from. */
export const SECRETS = Object.freeze({ name: 'secrets', singularName: 'secret', group: '', version: 'v1', kind: 'Secret', namespaced: true, shortNames: [], verbs: ['list', 'watch'] });
const GROUP_RANK = ['', 'apps', 'batch', 'networking.k8s.io', 'autoscaling', 'policy', 'rbac.authorization.k8s.io', 'storage.k8s.io', 'apiextensions.k8s.io'];
const rank = (g) => (GROUP_RANK.includes(g) ? GROUP_RANK.indexOf(g) : g.endsWith('.k8s.io') ? 50 : 20);
/** k9s' and kubectl's usual names that discovery does not give. */
const EXTRA = { deploy: 'deployments', dp: 'deployments', sec: 'secrets', secret: 'secrets', ev: 'events', event: 'events', ctx: null, ns: 'namespaces' };

/**
 * The resource a typed word means (`po`, `pods`, `pod`, `deploy`, `Deployment`,
 * `certificates.cert-manager.io`), from discovery's list; the core group's first (`events`
 * is v1's, not events.k8s.io's), then the usual groups, then the rest. Only kinds that can be
 * listed.
 */
export function resolveKind(resources, word) {
  const w = String(word || '').trim().toLowerCase();
  if (!w) return null;
  const listable = resources.filter((r) => !r.name.includes('/') && (r.verbs || []).includes('list'));
  const exact = listable.find((r) => resKey(r).toLowerCase() === w);
  if (exact) return exact;
  const target = EXTRA[w] || w;
  // the Helm releases by their own names only (a Flux HelmRelease stays Flux's)
  const hits = listable.filter((r) => r.name === target || (r.shortNames || []).includes(target) || (!r.virtual && (r.singularName === target || r.kind.toLowerCase() === target)));
  hits.sort((a, b) => rank(a.group || '') - rank(b.group || ''));
  return hits[0] || null;
}
/** Words that complete `:` (every listable kind's names), best first. */
export function kindWords(resources) {
  const out = new Map();
  for (const r of resources) {
    if (r.name.includes('/') || !(r.verbs || []).includes('list')) continue;
    for (const w of [r.name, ...(r.shortNames || [])]) if (!out.has(w) || rank(r.group || '') < rank(out.get(w).group || '')) out.set(w, r);
    out.set(resKey(r), r);
  }
  return out;
}

// ---------------------------------------------------------------- YAML, secrets
/**
 * An object as shown in the YAML view: managedFields folded away (unless `managed`); a
 * secret's values hidden ("•••"), or decoded (`reveal`, as k9s' x) into stringData-like text.
 */
export function cleanObject(o, { managed = false, reveal = false } = {}) {
  const c = structuredClone(o);
  if (!managed && c.metadata) delete c.metadata.managedFields;
  if (c.kind === 'Secret' && c.data) {
    for (const k of Object.keys(c.data)) {
      if (!reveal) c.data[k] = '•••';
      else {
        try {
          const s = typeof atob === 'function' ? new TextDecoder().decode(Uint8Array.from(atob(c.data[k]), (ch) => ch.charCodeAt(0))) : Buffer.from(c.data[k], 'base64').toString('utf8');
          c.data[k] = s;
        } catch {}
      }
    }
    if (c.metadata?.annotations?.['kubectl.kubernetes.io/last-applied-configuration']) c.metadata.annotations['kubectl.kubernetes.io/last-applied-configuration'] = '•••';
  }
  return c;
}

/**
 * Values as the values view shows them: what looks like a secret (a key with password,
 * secret, token, key, credential, cert in its name) hidden ("•••"), unless `reveal`.
 */
export function maskValues(v, reveal = false) {
  if (reveal || !v || typeof v !== 'object') return v;
  const secretish = /pass|secret|token|key|cred|cert|auth/i;
  const walk = (x) => {
    if (Array.isArray(x)) return x.map(walk);
    if (!x || typeof x !== 'object') return x;
    return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, secretish.test(k) && y != null && typeof y !== 'object' && y !== '' ? '•••' : walk(y)]));
  };
  return walk(v);
}

const PLAIN = /^[A-Za-z_./][\w./-]*(?: [\w./-]+)*$/;
const RESERVED = /^(true|false|yes|no|on|off|null|~|y|n)$/i;
const scalar = (v) => {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v);
  if (s === '' || RESERVED.test(s) || /^[-+]?[\d.]+(e[-+]?\d+)?$/i.test(s) || !PLAIN.test(s) || /: | #/.test(s)) return JSON.stringify(s);
  return s;
};
/** YAML of a JSON value, as kubectl prints it (block style, two spaces, multi-line strings as |). */
export function toYaml(v, ind = '') {
  const lines = [];
  const emit = (key, val, pad) => {
    const head = key === null ? `${pad}-` : `${pad}${scalarKey(key)}:`;
    if (Array.isArray(val)) {
      if (!val.length) return lines.push(`${head} []`);
      lines.push(head);
      for (const x of val) item(x, key === null ? pad + '  ' : pad);
    } else if (val && typeof val === 'object') {
      if (!Object.keys(val).length) return lines.push(`${head} {}`);
      lines.push(head);
      for (const [k, x] of Object.entries(val)) emit(k, x, pad + '  ');
    } else if (typeof val === 'string' && val.includes('\n')) {
      lines.push(`${head} |${val.endsWith('\n') ? '' : '-'}`);
      for (const l of val.replace(/\n$/, '').split('\n')) lines.push(l ? `${pad}  ${l}` : '');
    } else lines.push(`${head} ${scalar(val)}`);
  };
  const item = (x, pad) => {
    if (x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).length) {
      const ks = Object.entries(x);
      const start = lines.length;
      emit(ks[0][0], ks[0][1], pad + '  ');
      lines[start] = `${pad}- ${lines[start].slice(pad.length + 2)}`;
      for (const [k, y] of ks.slice(1)) emit(k, y, pad + '  ');
    } else if (Array.isArray(x) && x.length) {
      lines.push(`${pad}-`);
      for (const y of x) item(y, pad + '  ');
    } else emit(null, x, pad);
  };
  if (Array.isArray(v)) for (const x of v) item(x, ind);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) emit(k, x, ind);
  else lines.push(scalar(v));
  return lines.join('\n') + '\n';
}
const scalarKey = (k) => (PLAIN.test(k) && !RESERVED.test(k) ? k : JSON.stringify(k));

// ---------------------------------------------------------------- the rest
/** `*prod* staging` (globs, separated by spaces or commas) matches `name`? Empty: none. */
export function matchGlobs(globs, name) {
  return String(globs || '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .some((g) => new RegExp(`^${g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i').test(name));
}

/**
 * kubelogin's (and Azure's) device-code message: "To sign in, use a web browser to open the
 * page https://microsoft.com/devicelogin and enter the code ABCD1234 to authenticate." →
 * {url, code}, or null.
 */
export function deviceCode(text) {
  const m = /open the page\s+(https?:\/\/\S+?)[.,]?\s+and enter the code\s+([A-Z0-9-]{4,})/i.exec(String(text || ''));
  return m ? { url: m[1], code: m[2] } : null;
}

/** A Kubernetes name (DNS subdomain): what names a resource, a namespace, a container. */
export const isName = (s) => typeof s === 'string' && s.length <= 253 && /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/.test(s);
