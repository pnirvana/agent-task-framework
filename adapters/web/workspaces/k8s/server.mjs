// Kubernetes (docs/k8s-design.md): the server part. Routes under /api/ws/k8s/…; the cluster
// only through kube.mjs; every name the page sends is checked (a known context, a kind from
// discovery, Kubernetes names), commands are built here, never taken from the page. What
// changes the cluster is refused in read-only contexts (the page also asked first).

import fs from 'node:fs';
import path from 'node:path';
import { createKube } from './kube.mjs';
import { createWatches } from './watches.mjs';
import { resKey, isName, matchGlobs, selectorString, cleanObject, toYaml, SECRETS } from './kinds.mjs';
import { decodeRelease, releaseText, secretName } from './helm.mjs';

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

export default function routes(atf, { kube: kubeIn, watches: watchesIn } = {}) {
  // the settings, read again every few seconds (a change applies without a restart)
  let cached = null;
  let cachedAt = 0;
  const settings = () => {
    if (!cached || Date.now() - cachedAt > 2000) {
      try {
        cached = atf.settings() || {};
      } catch {
        cached = cached || {};
      }
      cachedAt = Date.now();
    }
    return cached;
  };
  const kube = kubeIn || createKube({ settings, log: atf.log });
  const watches = watchesIn || createWatches({ kube, log: atf.log });

  // ---- contexts: the kubeconfig's, those the `contexts` setting lists
  let ctxCache = null;
  let ctxAt = 0;
  async function contexts(fresh = false) {
    if (fresh || !ctxCache || Date.now() - ctxAt > 30_000) {
      ctxCache = await kube.contexts();
      ctxAt = Date.now();
    }
    const s = settings();
    const shown = ctxCache.contexts.filter((c) => matchGlobs(s.contexts || '*', c.name));
    return {
      current: ctxCache.current,
      contexts: shown.map((c) => ({
        ...c,
        readOnly: matchGlobs(s.read_only, c.name),
        confirmName: matchGlobs(s.confirm_name ?? '*prod*', c.name),
        // kubelogin's interactive mode opens a browser on this machine, which nobody sees
        warn: c.exec?.command === 'kubelogin' && c.exec.login === 'interactive' ? 'kubelogin is set to open a browser on this machine (interactive), which you do not see from here: switch this context to azurecli (after az login --use-device-code) or devicecode: kubelogin convert-kubeconfig -l azurecli' : null,
      })),
    };
  }
  /** A context the page may use: listed (and, to change things, not read-only). */
  async function context(name, { write = false } = {}) {
    const c = (await contexts()).contexts.find((x) => x.name === name);
    if (!c) throw bad(`no context ${name}`, 404);
    if (write && c.readOnly) throw bad(`${name} is read-only here (Settings › Kubernetes › read_only)`, 403);
    return c;
  }
  /** A kind from the context's discovery, by its key (`pods`, `deployments.apps`). */
  async function kind(ctx, key) {
    const list = await kube.ready(ctx);
    const r = list.find((x) => resKey(x) === key);
    if (!r) throw bad(`no kind ${key} in ${ctx}`, 404);
    return r;
  }
  const ns = (s, { need = false } = {}) => {
    if (!s) {
      if (need) throw bad('which namespace?');
      return '';
    }
    if (!isName(s)) throw bad(`not a namespace: ${s}`);
    return s;
  };
  const name = (s) => {
    if (!isName(s)) throw bad(`not a Kubernetes name: ${s}`);
    return s;
  };
  // selectors as the page sends them: label selectors (`a=b,c in (d)`), field selectors (`spec.nodeName=x`)
  const sel = (s) => {
    if (!s) return '';
    if (s.length > 1000 || !/^[\w.\-/=!,() ]+$/.test(s)) throw bad('not a label selector');
    return s;
  };
  const fsel = (s) => {
    if (!s) return '';
    if (!/^(spec\.nodeName|metadata\.name|metadata\.namespace|status\.phase)!?=[\w.\-]+$/.test(s)) throw bad('not a field selector');
    return s;
  };
  const spec = async (q) => {
    const c = await context(q.ctx);
    const r = await kind(c.name, q.res);
    return { ctx: c.name, res: r, ns: r.namespaced ? ns(q.ns) : '', sel: sel(q.sel), fsel: fsel(q.fsel), view: q.view === 'containers' ? 'containers' : q.view === 'history' && r.virtual === 'helm' ? 'history' : '' };
  };
  /** A Helm release's revision (Helm's JSON), from its secret; `rev` 0: the newest. */
  async function release(ctx, namespace, n, rev) {
    rev = Number(rev) || 0;
    if (!Number.isInteger(rev) || rev < 0) throw bad('not a revision');
    if (!rev) {
      const l = await kube.list(ctx, SECRETS, { ns: namespace, sel: `owner=helm,name=${n}` });
      rev = Math.max(0, ...l.items.map((o) => Number(o.metadata?.labels?.version) || 0));
      if (!rev) throw bad(`no release ${n} in ${namespace}`, 404);
    }
    const rel = decodeRelease(await kube.object(ctx, SECRETS, namespace, secretName(n, rev)));
    if (!rel) throw bad(`release ${n}, revision ${rev}: not readable`, 502);
    return rel;
  }

  // ---- sessions of ours (logs, shells, edits, sign-ins): by what they show, so `s` again finds the shell
  const mine = new Map(); // key -> session id
  const live = (id) => {
    const s = id && atf.sessions.get(id);
    return s && !s.exited ? s : null;
  };
  async function session(key, label, { argv, env }) {
    const had = live(mine.get(key));
    if (had && key.startsWith('shell ')) return { id: had.id, name: had.name, again: true };
    const s = await atf.sessions.start({ root: null, name: `k8s · ${label}`.slice(0, 60), argv, env });
    mine.set(key, s.id);
    return s;
  }

  // ---- what is kept per user: the last context, per context its namespace and the recent ones, the kind
  const stateFile = () => path.join(atf.stateDir(), `${String(atf.user() || 'user').replace(/[^\w.-]/g, '_')}.json`);
  const readState = () => {
    try {
      return JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    } catch {
      return {};
    }
  };

  return {
    /** The contexts (those the settings list), with what is read-only, what asks for the name. */
    'GET contexts': async (q) => {
      try {
        return await contexts(q.fresh === '1');
      } catch (e) {
        return { contexts: [], current: null, error: e.message };
      }
    },
    /** A context opened: {status: pending | ready | error, signin: {url, code}, error, kind}. Starts opening it. */
    'GET status': async (q) => {
      const c = await context(q.ctx);
      if (q.retry === '1') kube.retry(c.name);
      const p = kube.ready(c.name).catch(() => {});
      await Promise.race([p, new Promise((r) => setTimeout(r, Number(q.wait) > 0 ? Math.min(Number(q.wait), 5000) : 0))]);
      return { ...kube.status(c.name), warn: c.warn };
    },
    /** The context's kinds (discovery), once it is open; else its status. */
    'GET resources': async (q) => {
      const c = await context(q.ctx);
      const p = kube.ready(c.name);
      const r = await Promise.race([p.then((x) => ({ resources: x }), () => null), new Promise((res) => setTimeout(() => res(null), 1500))]);
      return r || { pending: true, ...kube.status(c.name), warn: c.warn };
    },
    /** A live table: what changed since `since` (a long poll; see watches.mjs). */
    'GET rows': async (q) => watches.poll(await spec(q), { since: Number(q.since) || 0, filter: q.filter === 'failing' ? 'failing' : '', owner: q.owner && /^[\w-]{1,64}$/.test(q.owner) ? q.owner : '', poller: /^[\w-]{1,64}$/.test(q.poller || '') ? q.poller : '', ...(q.wait === '0' ? { wait: 0 } : {}) }),
    /** describe (kubectl's text) or yaml (managedFields folded unless `managed`; a secret's values hidden unless `reveal`). */
    'GET text': async (q) => {
      const c = await context(q.ctx);
      const r = await kind(c.name, q.res);
      const n = name(q.name);
      const namespace = r.namespaced ? ns(q.ns, { need: true }) : '';
      // a Helm release: its status (d), values (v), manifest (m)
      if (r.virtual === 'helm') return { text: releaseText(await release(c.name, namespace, n, q.rev), q.mode === 'describe' ? 'status' : q.mode, { reveal: q.reveal === '1' }) };
      if (q.mode === 'describe') return { text: await kube.describe(c.name, r, namespace, n) };
      const o = await kube.object(c.name, r, namespace, n);
      return { text: toYaml(cleanObject(o, { managed: q.managed === '1', reveal: q.reveal === '1' })) };
    },
    /**
     * An excerpt to ask about, or to put on a task: the resource, its state and its last
     * warning events; a container's last log lines (`logs=1`).
     */
    'GET excerpt': async (q) => {
      const c = await context(q.ctx);
      const r = await kind(c.name, q.res);
      const n = name(q.name);
      const namespace = r.namespaced ? ns(q.ns, { need: true }) : '';
      if (q.logs === '1') {
        const text = await kube.logTail(c.name, namespace, n, q.container ? name(q.container) : '', 40, q.previous === '1').catch((e) => `(no log: ${e.message})`);
        return { text: `The last lines of the log of pod ${namespace}/${n}${q.container ? `, container ${q.container}` : ''}${q.previous === '1' ? ' (its previous run)' : ''}:\n\n${text.trimEnd()}` };
      }
      // a Helm release: its status (its notes too), not its values (they may hold secrets)
      if (r.virtual === 'helm') return { text: releaseText(await release(c.name, namespace, n, q.rev).catch(() => null), 'status').trimEnd() };
      const o = await kube.object(c.name, r, namespace, n).catch(() => null);
      const lines = [];
      if (o?.status) {
        const st = o.status;
        if (st.phase) lines.push(`phase: ${st.phase}${st.reason ? ` (${st.reason})` : ''}`);
        for (const cs of [...(st.initContainerStatuses || []), ...(st.containerStatuses || [])]) {
          const s = cs.state || {};
          const how = s.running ? 'running' : s.waiting ? `waiting: ${s.waiting.reason || ''}${s.waiting.message ? ` (${s.waiting.message.slice(0, 200)})` : ''}` : s.terminated ? `terminated: ${s.terminated.reason || ''} exit ${s.terminated.exitCode}` : '?';
          lines.push(`container ${cs.name}: ${how}, ready ${cs.ready}, restarts ${cs.restartCount || 0}${cs.lastState?.terminated ? `, last ended ${cs.lastState.terminated.reason || ''} exit ${cs.lastState.terminated.exitCode}` : ''}`);
        }
        for (const cd of st.conditions || []) if (cd.status !== 'True' && cd.message) lines.push(`condition ${cd.type}: ${cd.message.slice(0, 200)}`);
        if (Number.isFinite(o.spec?.replicas)) lines.push(`replicas: ${o.spec.replicas} wanted, ${st.readyReplicas || 0} ready, ${st.availableReplicas || 0} available`);
      }
      if (namespace) {
        const evs = (await kube.eventsOf(c.name, namespace, r.kind, n)).filter((e) => e.type === 'Warning').slice(-5);
        if (evs.length) lines.push('', 'warning events (oldest first):', ...evs.map((e) => `- ${e.reason}: ${String(e.message || '').replace(/\s+/g, ' ').slice(0, 300)}${e.count > 1 ? ` (×${e.count})` : ''}`));
      }
      return { text: lines.join('\n') };
    },
    /** What the user may do here: {delete, patch, exec, logs} (true, false, null: unknown). */
    'GET can': async (q) => {
      const c = await context(q.ctx);
      const r = await kind(c.name, q.res);
      const namespace = r.namespaced ? ns(q.ns) : '';
      // a Helm release lives in its secrets (what helm changes: their objects too)
      const res = r.virtual === 'helm' ? 'secrets' : r.group ? `${r.name}.${r.group}` : r.name;
      const [del, patch, exec, logs] = await Promise.all([kube.can(c.name, namespace, 'delete', res), kube.can(c.name, namespace, 'patch', res), r.kind === 'Pod' ? kube.can(c.name, namespace, 'create', 'pods/exec') : null, r.kind === 'Pod' ? kube.can(c.name, namespace, 'get', 'pods/log') : null]);
      return { readOnly: c.readOnly, delete: del, patch, exec, logs };
    },

    // ---- changing (asked first in the page; refused in read-only contexts)
    'POST delete': async (q, b) => {
      const c = await context(b.ctx, { write: true });
      const r = await kind(c.name, b.res);
      if (r.virtual) throw bad('a Helm release is uninstalled (helm), not deleted');
      const names = Array.isArray(b.names) ? b.names.map(name) : [];
      if (!names.length || names.length > 200) throw bad('delete what?');
      return kube.remove(c.name, r, r.namespaced ? ns(b.ns, { need: true }) : '', names, { force: !!b.force });
    },
    'POST scale': async (q, b) => {
      const c = await context(b.ctx, { write: true });
      const r = await kind(c.name, b.res);
      const n = Number(b.replicas);
      if (!Number.isInteger(n) || n < 0 || n > 10_000) throw bad('replicas: a whole number, 0 or more');
      if (!['Deployment', 'StatefulSet', 'ReplicaSet'].includes(r.kind)) throw bad(`a ${r.kind} does not scale`);
      return kube.scale(c.name, r, ns(b.ns, { need: true }), name(b.name), n);
    },
    'POST restart': async (q, b) => {
      const c = await context(b.ctx, { write: true });
      const r = await kind(c.name, b.res);
      if (!['Deployment', 'StatefulSet', 'DaemonSet'].includes(r.kind)) throw bad(`a ${r.kind} does not restart`);
      return kube.restart(c.name, r, ns(b.ns, { need: true }), name(b.name));
    },

    /** A Helm release: rolled back (to `rev`; 0: the one before), uninstalled (`names`). */
    'POST helm': async (q, b) => {
      const c = await context(b.ctx, { write: true });
      const namespace = ns(b.ns, { need: true });
      if (b.op === 'rollback') {
        const rev = Number(b.rev) || 0;
        if (!Number.isInteger(rev) || rev < 0) throw bad('not a revision');
        return kube.rollback(c.name, namespace, name(b.name), rev);
      }
      if (b.op === 'uninstall') {
        const names = Array.isArray(b.names) ? b.names.map(name) : [];
        if (!names.length || names.length > 50) throw bad('uninstall what?');
        return kube.uninstall(c.name, namespace, names);
      }
      throw bad('rollback or uninstall?');
    },

    // ---- terminals: sessions of atf-web's session daemon
    /** Logs of a pod (a container, or all), or of a workload's pods (its selector). */
    'POST logs': async (q, b) => {
      const c = await context(b.ctx);
      const r = await kind(c.name, b.res || 'pods');
      const namespace = ns(b.ns, { need: true });
      const n = name(b.name);
      const opts = { ctx: c.name, ns: namespace, previous: !!b.previous, timestamps: !!b.timestamps, tail: Number(b.tail) || Number(settings().log_tail) || 200 };
      let label;
      if (r.kind === 'Pod') {
        opts.pod = n;
        if (b.container && !b.all) opts.container = name(b.container);
        opts.all = !!b.all;
        label = `logs ${n}${opts.container ? `/${opts.container}` : ''}`;
      } else {
        const o = await kube.object(c.name, r, namespace, n);
        opts.sel = selectorString(o.spec?.selector || {});
        if (!opts.sel) throw bad(`${r.kind} ${n} selects no pods`);
        label = `logs ${r.kind.toLowerCase()}/${n}`;
      }
      return session(`logs ${c.name}/${namespace}/${r.name}/${n}/${b.container || ''}/${Date.now()}`, label, kube.argv.logs(opts));
    },
    /** A shell in a container (the same one again, while it runs). */
    'POST shell': async (q, b) => {
      const c = await context(b.ctx, { write: true });
      const namespace = ns(b.ns, { need: true });
      const pod = name(b.pod);
      const container = b.container ? name(b.container) : '';
      return session(`shell ${c.name}/${namespace}/${pod}/${container}`, `shell ${pod}${container ? `/${container}` : ''}`, kube.argv.exec({ ctx: c.name, ns: namespace, pod, container }));
    },
    /** kubectl edit, in a terminal: the user's editor; saving applies it. */
    'POST edit': async (q, b) => {
      const c = await context(b.ctx, { write: true });
      const r = await kind(c.name, b.res);
      const n = name(b.name);
      return session(`edit ${c.name}/${b.ns}/${r.name}/${n}/${Date.now()}`, `edit ${r.kind.toLowerCase()}/${n}`, kube.argv.edit({ ctx: c.name, ns: r.namespaced ? ns(b.ns, { need: true }) : '', res: r, name: n }));
    },
    /** Signing in where you see it: az login --use-device-code, or a call that needs a token. */
    'POST signin': async (q, b) => {
      const c = await context(b.ctx);
      kube.retry(c.name);
      return session(`signin ${c.name}/${Date.now()}`, `sign in to ${c.name}`, kube.argv.signin({ ctx: c.name, exec: c.exec }));
    },
    /** A pod's containers' names (not its init containers). */
    'GET containers': async (q) => {
      const c = await context(q.ctx);
      const o = await kube.object(c.name, await kind(c.name, 'pods'), ns(q.ns, { need: true }), name(q.pod));
      return { containers: (o.spec?.containers || []).map((x) => x.name) };
    },
    /** A session of ours ended (a logs view left). */
    'POST end': async (q, b) => {
      if (!atf.sessions.get(String(b.id || ''))) return { ok: false };
      for (const [k, v] of mine) if (v === b.id) mine.delete(k);
      return atf.sessions.remove(b.id);
    },
    /** Whether a session of ours still runs: {exited, code}. */
    'GET session': async (q) => atf.sessions.get(String(q.id || '')) || { gone: true },

    // ---- what is kept, the search
    'GET state': async () => ({ state: readState() }),
    'POST state': async (q, b) => {
      const s = b && typeof b.state === 'object' ? b.state : null;
      if (!s || JSON.stringify(s).length > 64_000) throw bad('not a state');
      // merged: what a page sends replaces only its own keys (a window of its own sends no tabs)
      let old = {};
      try {
        old = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
      } catch {}
      fs.writeFileSync(stateFile() + '.tmp', JSON.stringify({ ...old, ...s }));
      fs.renameSync(stateFile() + '.tmp', stateFile());
      return { ok: true };
    },
    'GET search': async (q) => ({ items: watches.search(String(q.q || ''), 30) }),
  };
}
