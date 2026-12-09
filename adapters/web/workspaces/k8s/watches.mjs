// Kubernetes (docs/k8s-design.md §6): live tables. One watch per (context, namespace, kind,
// selector, view), shared by every page asking; rows computed here (kinds.mjs), full objects
// never sent. The informer pattern client libraries use, with kubectl: a list (with its
// resourceVersion), then a watch from it; when the API server ends the watch, a new watch
// from the last version seen; when that version is too old (410 Gone), a new list, applied
// as a difference (the page's rows stay; only what changed is sent).
//
// The page asks with a long poll: `poll(spec, {since})` answers at once with what changed
// since revision `since`, or waits for a change (up to `timeout`). Changes are gathered for
// a moment (a rollout of 50 pods is not 500 answers).

import { rowsOf, columnsOf, printerColumns, resKey, SECRETS } from './kinds.mjs';
import { releaseObject } from './helm.mjs';

const BUILT_IN = new Set(['Pod', 'Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job', 'CronJob', 'Service', 'Ingress', 'ConfigMap', 'Secret', 'Event', 'Node', 'Namespace', 'PersistentVolumeClaim', 'PersistentVolume']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * spec: {ctx, res (from discovery), ns ('' : all namespaces), sel, fsel, view}.
 * Options: max watches at once, how long an unused one lives, the gathering time, the
 * longest wait of a poll, the waits between retries.
 */
export function createWatches({ kube, max = 8, idleMs = 60_000, coalesceMs = 200, timeout = 25_000, backoff = [1000, 2000, 5000, 10_000, 30_000], log = () => {} } = {}) {
  const all = new Map(); // key -> watch
  const keyOf = (s) => JSON.stringify([s.ctx, s.ns || '', resKey(s.res), s.sel || '', s.fsel || '', s.view || '']);

  function make(spec) {
    const W = {
      key: keyOf(spec),
      spec,
      rev: 0,
      base: 0, // a page that has an older revision than this gets everything again (tombs dropped)
      rows: new Map(), // row uid -> {row, rev, sig}
      byObj: new Map(), // object uid -> [row uids]
      revs: new Map(), // the Helm releases: release (ns/name) -> its revisions (secret uid -> release)
      tombs: new Map(), // row uid -> {rev, at}: when it went
      cols: null,
      crd: null,
      state: 'starting',
      error: null,
      kind: null,
      used: Date.now(),
      waiters: new Set(),
      timer: null,
      stopped: false,
      current: null,
    };
    run(W).catch((e) => log(`k8s watch ${W.key}: ${e.message}`));
    return W;
  }

  // ---- changes, and telling the waiting polls
  const bump = (W) => {
    W.rev++;
    if (W.timer) return;
    W.timer = setTimeout(() => {
      W.timer = null;
      for (const w of [...W.waiters]) w.wake();
    }, coalesceMs);
  };
  const setState = (W, state, error = null, kind = null) => {
    if (W.state === state && W.error === error) return;
    Object.assign(W, { state, error, kind });
    bump(W);
  };
  const opts = (W) => ({ allNs: !W.spec.ns && W.spec.res.namespaced, view: W.spec.view, crd: W.crd });
  // the Helm releases: their secrets read; the releases' table has a row per release (its
  // newest revision, as helm list), its history one per revision
  const helm = (W) => W.spec.res.virtual === 'helm';
  const latest = (W) => helm(W) && W.spec.view !== 'history';
  function upsert(W, o) {
    if (helm(W)) o = releaseObject(o);
    const uid = o.metadata?.uid;
    if (!uid) return;
    if (latest(W)) {
      const key = `${o.metadata.namespace}/${o.metadata.name}`;
      W.byObj.set(uid, [key]);
      if (!W.revs.has(key)) W.revs.set(key, new Map());
      W.revs.get(key).set(uid, o);
      return newest(W, key);
    }
    const rows = rowsOf(W.spec.res, o, opts(W));
    const ids = rows.map((r) => r.uid);
    for (const old of W.byObj.get(uid) || []) if (!ids.includes(old)) drop(W, old);
    W.byObj.set(uid, ids);
    for (const r of rows) put(W, r);
  }
  function put(W, r) {
    const sig = JSON.stringify(r);
    const cur = W.rows.get(r.uid);
    if (cur?.sig === sig) return;
    W.tombs.delete(r.uid);
    W.rows.set(r.uid, { row: r, rev: W.rev + 1, sig });
    bump(W);
  }
  /** A release's row: its newest revision; none left: gone. */
  function newest(W, key) {
    const top = [...(W.revs.get(key)?.values() || [])].sort((a, b) => b.release.rev - a.release.rev)[0];
    if (!top) return W.revs.delete(key), drop(W, key);
    const [r] = rowsOf(W.spec.res, top, opts(W));
    put(W, { ...r, uid: key });
  }
  function drop(W, rowUid) {
    if (!W.rows.has(rowUid)) return;
    W.rows.delete(rowUid);
    W.tombs.set(rowUid, { rev: W.rev + 1, at: Date.now() });
    bump(W);
  }
  function removeObj(W, uid) {
    const ids = W.byObj.get(uid) || [];
    W.byObj.delete(uid);
    if (latest(W)) {
      for (const key of ids) W.revs.get(key)?.delete(uid), newest(W, key);
      return;
    }
    for (const r of ids) drop(W, r);
  }
  /** A new list: what is in it is upserted, what is not any more goes. */
  function snapshot(W, items) {
    const seen = new Set(items.map((o) => o.metadata?.uid));
    for (const o of items) upsert(W, o);
    for (const uid of [...W.byObj.keys()]) if (!seen.has(uid)) removeObj(W, uid);
  }

  // ---- list, then watch; again
  async function run(W) {
    const { ctx, ns, fsel } = W.spec;
    // the Helm releases: Helm's release secrets (owner=helm), with the selector asked (a release's name)
    const res = helm(W) ? SECRETS : W.spec.res;
    const sel = helm(W) ? ['owner=helm', W.spec.sel].filter(Boolean).join(',') : W.spec.sel;
    let rv = '';
    let tries = 0;
    // a custom resource's own columns (its definition's printer columns), once
    if (!BUILT_IN.has(res.kind) && res.group && W.spec.view !== 'containers') {
      try {
        await kube.ready(ctx);
        const crd = await kube.raw(ctx, `/apis/apiextensions.k8s.io/v1/customresourcedefinitions/${res.name}.${res.group}`);
        W.crd = printerColumns(crd, res.version);
      } catch {}
    }
    W.cols = columnsOf(W.spec.res, opts(W));
    while (!W.stopped) {
      let quick = false;
      try {
        await kube.ready(ctx);
        if (W.stopped) break;
        if (!rv) {
          const l = await kube.list(ctx, res, { ns, sel, fsel });
          if (W.stopped) break;
          snapshot(W, l.items);
          rv = l.rv;
        }
        setState(W, 'live');
        tries = 0;
        const started = Date.now();
        let gone = false;
        let err = '';
        W.current = kube.watch(
          ctx,
          res,
          { ns, sel, fsel, rv },
          (ev) => {
            const o = ev.object || {};
            if (ev.type === 'ERROR') {
              if (o.code === 410 || o.reason === 'Expired' || o.reason === 'Gone') gone = true;
              else err = o.message || 'watch error';
              return W.current?.stop();
            }
            if (o.metadata?.resourceVersion) rv = o.metadata.resourceVersion;
            if (ev.type === 'BOOKMARK') return;
            if (ev.type === 'DELETED') removeObj(W, o.metadata?.uid);
            else upsert(W, o);
          },
          null,
        );
        const end = await W.current.done;
        W.current = null;
        if (W.stopped) break;
        if (gone) {
          rv = ''; // too old: a new list
          continue;
        }
        if (end.code && !err) err = end.err;
        if (err) throw Object.assign(new Error(kube.classify(err).hint), { detail: kube.classify(err) });
        quick = Date.now() - started < 1000; // ended at once, without an error: wait a moment before the next
      } catch (e) {
        if (W.stopped) break;
        const k = e.detail?.kind || e.kind || 'error';
        if (k === 'unauthorized') kube.unready(ctx); // the token expired: the context is opened again (it signs in)
        setState(W, k === 'forbidden' || k === 'notfound' ? 'error' : 'reconnecting', e.message, k);
        rv = k === 'unauthorized' ? rv : '';
        await sleep(backoff[Math.min(tries++, backoff.length - 1)] * (k === 'forbidden' ? 3 : 1));
        continue;
      }
      if (quick) await sleep(backoff[0]);
    }
  }
  function stop(W) {
    W.stopped = true;
    W.current?.stop();
    all.delete(W.key);
    for (const w of [...W.waiters]) w.wake();
  }

  // unused watches stop; at most `max`
  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const W of all.values()) {
      if (!W.waiters.size && now - W.used > idleMs) stop(W);
      // what went more than 5 minutes ago is forgotten; a page further behind gets everything again
      for (const [uid, t] of W.tombs) if (now - t.at > 5 * 60_000) (W.tombs.delete(uid), (W.base = Math.max(W.base, t.rev)));
    }
  }, Math.min(10_000, idleMs));
  sweeper.unref?.();

  function get(spec) {
    const key = keyOf(spec);
    let W = all.get(key);
    if (!W) {
      while (all.size >= max) {
        const old = [...all.values()].filter((x) => !x.waiters.size).sort((a, b) => a.used - b.used)[0] || [...all.values()].sort((a, b) => a.used - b.used)[0];
        stop(old);
      }
      W = make(spec);
      all.set(key, W);
    }
    W.used = Date.now();
    return W;
  }

  /**
   * What changed since revision `since` (0: everything): {rev, cols, state, error, kind, reset,
   * upsert: [rows], remove: [uids]}, waiting for a change up to `timeout` when there is none.
   * `filter`: 'failing' (only failing pods); `owner`: only rows of that owner (a cronjob's
   * jobs). A row that stopped matching is in `remove`. `poller`: the page's poller id: a new
   * poll of the same poller answers the one still waiting (one connection each).
   */
  const pollers = new Map();
  async function poll(spec, { since = 0, filter = '', owner = '', poller = '', wait = timeout } = {}) {
    const W = get(spec);
    if (poller) {
      pollers.get(poller)?.();
      pollers.delete(poller);
    }
    since = Number(since) || 0;
    if (since > W.rev) since = 0; // a watch started again (the server restarted): everything
    if (W.rev <= since && wait > 0) {
      await new Promise((resolve) => {
        let t;
        const w = {
          wake: () => {
            clearTimeout(t);
            W.waiters.delete(w);
            if (poller && pollers.get(poller) === w.wake) pollers.delete(poller);
            resolve();
          },
        };
        t = setTimeout(w.wake, wait);
        W.waiters.add(w);
        if (poller) pollers.set(poller, w.wake);
      });
    }
    W.used = Date.now();
    const match = (r) => (filter !== 'failing' || r.failing) && (!owner || r.owners?.includes(owner));
    const reset = !since || since < W.base;
    const upsert = [];
    const remove = [];
    for (const { row, rev } of W.rows.values()) {
      if (!reset && rev <= since) continue;
      if (match(row)) upsert.push(row);
      else if (!reset) remove.push(row.uid);
    }
    if (!reset) for (const [uid, t] of W.tombs) if (t.rev > since) remove.push(uid);
    return { rev: W.rev, cols: W.cols, state: W.state, error: W.error, kind: W.kind, reset, upsert, remove, count: W.rows.size };
  }

  /** Names in the tables being watched that contain `q` (the search): [{ctx, ns, res, name, uid}]. */
  function search(q, limit = 30) {
    const s = String(q || '').toLowerCase();
    const out = [];
    for (const W of all.values()) {
      if (W.spec.view) continue;
      for (const { row } of W.rows.values()) {
        if (out.length >= limit) return out;
        if (row.name?.toLowerCase().includes(s)) out.push({ ctx: W.spec.ctx, ns: row.ns, res: resKey(W.spec.res), kind: W.spec.res.kind, name: row.name, uid: row.uid });
      }
    }
    return out;
  }

  /** One row of a watched table (a page's excerpt, its drill-down), or null. */
  function row(spec, uid) {
    return all.get(keyOf(spec))?.rows.get(uid)?.row || null;
  }

  return { poll, search, row, size: () => all.size, stopAll: () => [...all.values()].forEach(stop), close: () => (clearInterval(sweeper), [...all.values()].forEach(stop)) };
}
