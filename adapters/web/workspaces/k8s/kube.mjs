// Kubernetes (docs/k8s-design.md §6): the one module that talks to the cluster. Everything
// else asks it; today it runs `kubectl` with the user's kubeconfig, every call naming its
// context (`--context`: atf-web never changes the kubeconfig's current context). A
// Kubernetes-hosted atf-web changes only this module (in a pod, kubectl uses its service
// account by itself).
//
// Signing in (§6a): kubeconfigs whose user runs a program for its token (kubelogin for AKS,
// gke-gcloud-auth-plugin, oidc-login) work as they do in a terminal: kubectl runs it. Before
// any watch, a context is opened once (`ready`): one call, so several tables do not start
// several logins; kubelogin's device code, written on stderr while it waits, is kept for the
// page to show.

import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { deviceCode, resKey, isName, HELM } from './kinds.mjs';

const tilde = (p) => (p === '~' ? os.homedir() : String(p || '').startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : String(p || ''));

/**
 * What went wrong, from kubectl's stderr: {kind, hint}. Kinds: signin (a device code is
 * waiting: {code, url}), unauthorized (sign in again), az (az login needed), missing (a
 * program kubectl runs for the token is not found), interactive (kubelogin would open a
 * browser on this machine), forbidden, notfound, unreachable, error.
 */
export function classify(stderr) {
  const s = String(stderr || '');
  const dc = deviceCode(s);
  if (dc) return { kind: 'signin', ...dc, hint: `open ${dc.url} and enter the code ${dc.code}` };
  let m;
  if ((m = /executable (\S+) not found/i.exec(s)) || (m = /exec: "?([^":\s]+)"?: executable file not found/i.exec(s))) return { kind: 'missing', what: m[1], hint: `${m[1]} is not found by atf-web: add its folder in Settings › Kubernetes › path` };
  if (/az login|AzureCLICredential/i.test(s)) return { kind: 'az', hint: 'the Azure CLI is not signed in (az login)' };
  if (/\bUnauthorized\b|must be logged in|token (has )?expired|invalid_grant|AADSTS\d+/i.test(s)) return { kind: 'unauthorized', hint: 'not signed in, or the sign-in expired' };
  if (/\bForbidden\b|forbidden:/i.test(s)) return { kind: 'forbidden', hint: firstLine(s) };
  if (/\bNotFound\b|not found/i.test(s)) return { kind: 'notfound', hint: firstLine(s) };
  if (/Unable to connect|connection refused|no such host|i\/o timeout|TLS handshake timeout|context deadline exceeded/i.test(s)) return { kind: 'unreachable', hint: firstLine(s) };
  return { kind: 'error', hint: firstLine(s) || 'kubectl failed' };
}
const firstLine = (s) =>
  String(s || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^(I|W)\d{4} /.test(l)) // klog's info and warning lines
    .at(-1)
    ?.replace(/^error: /i, '')
    .replace(/^Error from server \((\w+)\): /, '$1: ')
    .slice(0, 400) || '';

/**
 * The cluster, through kubectl (and helm, for what changes a Helm release). `settings()`:
 * {kubectl, helm, kubeconfig, path} (read on every call: a change in Settings applies at once).
 */
export function createKube({ settings = () => ({}), env = process.env, log = () => {} } = {}) {
  const conf = () => {
    const s = settings() || {};
    return { bin: tilde(s.kubectl) || 'kubectl', helm: tilde(s.helm) || 'helm', kubeconfig: tilde(s.kubeconfig), extra: String(s.path || '').split(/[\s:,]+/).filter(Boolean).map(tilde) };
  };
  /** kubectl's environment: atf-web's, with the folders of the `path` setting first. */
  const childEnv = () => {
    const { extra } = conf();
    const e = { ...env };
    if (extra.length) e.PATH = [...extra, e.PATH || ''].filter(Boolean).join(path.delimiter);
    return e;
  };
  /** The arguments every call starts with: the kubeconfig (when set), the context. */
  const head = (ctx) => {
    const { kubeconfig } = conf();
    return [...(kubeconfig ? [`--kubeconfig=${kubeconfig}`] : []), ...(ctx ? [`--context=${ctx}`] : [])];
  };

  /** helm's: the kubeconfig (when set), the context (helm's own flag). */
  const helmHead = (ctx) => {
    const { kubeconfig } = conf();
    return [...(kubeconfig ? [`--kubeconfig=${kubeconfig}`] : []), ...(ctx ? [`--kube-context=${ctx}`] : [])];
  };
  const notFound = (bin, key) => `${bin}: not found (Settings › Kubernetes › ${key})`;

  /** Runs kubectl (helm: `helm`) to its end: {code, out, err}. `onErr(text so far)` while it runs (a device code). */
  function run(args, { ctx = null, timeout = 60_000, onErr = null, helm = false } = {}) {
    const bin = helm ? conf().helm : conf().bin;
    return new Promise((resolve) => {
      let p;
      try {
        p = spawn(bin, [...(helm ? helmHead(ctx) : head(ctx)), ...args], { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        return resolve({ code: 127, out: '', err: e.message });
      }
      const out = [];
      let err = '';
      const t = timeout ? setTimeout(() => p.kill('SIGTERM'), timeout) : null;
      p.stdout.on('data', (d) => out.push(d));
      p.stderr.on('data', (d) => {
        err += d;
        if (err.length > 1 << 20) err = err.slice(-(1 << 19));
        onErr?.(err);
      });
      p.on('error', (e) => (err += `\n${e.code === 'ENOENT' ? notFound(bin, helm ? 'helm' : 'kubectl') : e.message}`));
      p.on('close', (code) => (t && clearTimeout(t), resolve({ code: code ?? 1, out: Buffer.concat(out).toString('utf8'), err })));
    });
  }
  /** Runs kubectl as a stream of lines: {stop, done} (done: {code, err} when it ended). */
  function stream(args, { ctx, onLine, onErr = null }) {
    let p;
    try {
      p = spawn(conf().bin, [...head(ctx), ...args], { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return { stop() {}, done: Promise.resolve({ code: 127, err: e.message }) };
    }
    let buf = '';
    let err = '';
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) onLine(line);
      }
    });
    p.stderr.on('data', (d) => {
      err = (err + d).slice(-(1 << 16));
      onErr?.(err);
    });
    const done = new Promise((resolve) => {
      p.on('error', (e) => (err += `\n${e.code === 'ENOENT' ? notFound(conf().bin, 'kubectl') : e.message}`));
      p.on('close', (code) => (buf.trim() && onLine(buf), resolve({ code: code ?? 1, err })));
    });
    return { stop: () => p.kill('SIGTERM'), done };
  }
  const fail = (r, what) => {
    const c = classify(r.err);
    throw Object.assign(new Error(c.hint || `${what} failed`), { status: c.kind === 'forbidden' ? 403 : c.kind === 'notfound' ? 404 : 502, kind: c.kind, detail: c });
  };
  const json = async (args, opts) => {
    const r = await run(args, opts);
    if (r.code) fail(r, args[0]);
    try {
      return JSON.parse(r.out);
    } catch {
      throw Object.assign(new Error(`kubectl ${args[0]}: not JSON`), { status: 502 });
    }
  };

  // ---------------------------------------------------------------- contexts
  /** The kubeconfig's contexts: {current, contexts: [{name, namespace, cluster, user, exec}]}. */
  async function contexts() {
    const c = await json(['config', 'view', '-o', 'json']);
    const users = new Map((c.users || []).map((u) => [u.name, u.user || {}]));
    return {
      current: c['current-context'] || null,
      contexts: (c.contexts || []).map((x) => {
        const u = users.get(x.context?.user) || {};
        const exec = u.exec ? { command: path.basename(String(u.exec.command || '')), login: loginMode(u.exec.args || []) } : null;
        return { name: x.name, namespace: x.context?.namespace || 'default', cluster: x.context?.cluster || '', user: x.context?.user || '', exec };
      }),
    };
  }
  /** kubelogin's `--login <mode>` / `-l <mode>` (devicecode, azurecli, interactive, …), or null. */
  const loginMode = (args) => {
    const i = args.findIndex((a) => a === '--login' || a === '-l');
    const eq = args.find((a) => /^--login=/.test(a));
    return eq ? eq.slice(8) : i >= 0 ? args[i + 1] || null : null;
  };

  // ---------------------------------------------------------------- opening a context
  /**
   * Per context: {status: 'pending' | 'ready' | 'error', signin, error, hint, resources, at}.
   * `ready(ctx)` opens it (discovery: one call, which signs in if the plugin must), once at a
   * time; the tables' watches wait for it.
   */
  const gates = new Map();
  function gate(ctx) {
    let g = gates.get(ctx);
    if (!g) gates.set(ctx, (g = { status: 'idle', signin: null, error: null, hint: null, kind: null, resources: null, at: 0, promise: null }));
    return g;
  }
  function ready(ctx) {
    const g = gate(ctx);
    if (g.status === 'ready' && Date.now() - g.at < 10 * 60_000) return Promise.resolve(g.resources);
    if (g.promise) return g.promise;
    g.status = g.status === 'ready' ? 'ready' : 'pending'; // a refresh of a ready one stays ready meanwhile
    g.promise = (async () => {
      try {
        // the Helm releases too (`:helm`): read from secrets, a kind of atf-web's
        const res = [
          ...(await discover(ctx, (err) => {
            const dc = deviceCode(err);
            if (dc) g.signin = dc;
          })),
          HELM,
        ];
        Object.assign(g, { status: 'ready', signin: null, error: null, hint: null, kind: null, resources: res, at: Date.now() });
        return res;
      } catch (e) {
        Object.assign(g, { status: 'error', signin: null, error: e.message, kind: e.kind || 'error', hint: e.message });
        throw e;
      } finally {
        g.promise = null;
      }
    })();
    return g.promise;
  }
  /** The context must be opened again (a watch was told Unauthorized: the token expired). */
  const unready = (ctx) => {
    const g = gate(ctx);
    if (g.status === 'ready') g.status = 'idle';
  };
  /** What the page shows about a context: {status, signin, error, kind}. */
  const status = (ctx) => {
    const g = gate(ctx);
    return { status: g.status, signin: g.signin, error: g.error, kind: g.kind };
  };
  /** Forget an error: the next `ready` tries again (after Sign in in a terminal, a new setting). */
  const retry = (ctx) => {
    const g = gate(ctx);
    if (g.status === 'error') g.status = 'idle';
  };

  /** Discovery: every resource of the context, [{name, group, version, kind, namespaced, shortNames, verbs, singularName}]. */
  async function discover(ctx, onErr) {
    // the sign-in can take minutes (a person entering a device code): no time limit until then
    const r = await run(['api-resources', '-o', 'json'], { ctx, timeout: 15 * 60_000, onErr });
    if (!r.code) {
      try {
        return JSON.parse(r.out).resources.map((x) => ({ name: x.name, singularName: x.singularName || '', group: x.group || '', version: x.version, kind: x.kind, namespaced: !!x.namespaced, shortNames: x.shortNames || [], verbs: x.verbs || [] }));
      } catch {}
    }
    // an older kubectl (before 1.30: "error: --output json is not available"): the wide table,
    // read by its header's columns. Any failure but signing in, a refusal or no connection
    // (those the wide table would only repeat)
    const why = classify(r.err).kind;
    if (r.code && !['signin', 'unauthorized', 'az', 'missing', 'forbidden', 'unreachable'].includes(why)) {
      const t = await run(['api-resources', '-o', 'wide'], { ctx, timeout: 60_000, onErr });
      if (!t.code) return parseWide(t.out);
      fail(t, 'api-resources');
    }
    fail(r, 'api-resources');
  }

  // ---------------------------------------------------------------- reading
  /** The API path of a resource's collection (or one object, `name`), in `ns` ('' : all / cluster-wide). */
  const apiPath = (res, ns, name) => {
    const base = res.group ? `/apis/${res.group}/${res.version}` : `/api/${res.version}`;
    const nsPart = res.namespaced && ns ? `/namespaces/${encodeURIComponent(ns)}` : '';
    return `${base}${nsPart}/${res.name}${name ? `/${encodeURIComponent(name)}` : ''}`;
  };
  const query = (o) =>
    Object.entries(o)
      .filter(([, v]) => v !== '' && v != null)
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&');
  /** A list, as the API gives it (with its resourceVersion, which a watch starts from): {items, rv}. */
  async function list(ctx, res, { ns = '', sel = '', fsel = '' } = {}) {
    const q = query({ labelSelector: sel, fieldSelector: fsel });
    const r = await json(['get', '--raw', `${apiPath(res, ns)}${q ? `?${q}` : ''}`], { ctx, timeout: 120_000 });
    return { items: r.items || [], rv: r.metadata?.resourceVersion || '' };
  }
  /**
   * A watch from `rv` (the API's own, through `kubectl get --raw`: kubectl handles sign-in):
   * `onEvent({type, object})` per event; → {stop, done}. It ends when the API server ends it
   * (after its timeout), on an error, or `stop()`.
   */
  function watch(ctx, res, { ns = '', sel = '', fsel = '', rv = '' }, onEvent, onErr) {
    const q = query({ watch: 1, resourceVersion: rv, allowWatchBookmarks: 'true', labelSelector: sel, fieldSelector: fsel });
    return stream(['get', '--raw', `${apiPath(res, ns)}?${q}`, '--request-timeout=0'], {
      ctx,
      onErr,
      onLine: (line) => {
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        if (ev && ev.type) onEvent(ev);
      },
    });
  }
  /** One object (JSON). */
  const object = (ctx, res, ns, name) => json(['get', '--raw', apiPath(res, ns, name)], { ctx });
  /** Any API path (JSON): a CRD's definition. */
  const raw = (ctx, p) => json(['get', '--raw', p], { ctx });
  /** `kubectl describe` of one object (text). */
  async function describe(ctx, res, ns, name) {
    const r = await run(['describe', resKey(res), name, ...(res.namespaced ? ['-n', ns] : [])], { ctx });
    if (r.code) fail(r, 'describe');
    return r.out;
  }
  /** Events about an object (its excerpt: the last warnings), newest last. */
  async function eventsOf(ctx, ns, kind, name) {
    const r = await json(['get', '--raw', `/api/v1/namespaces/${encodeURIComponent(ns)}/events?${query({ fieldSelector: `involvedObject.name=${name},involvedObject.kind=${kind}` })}`], { ctx }).catch(() => ({ items: [] }));
    return (r.items || []).sort((a, b) => Date.parse(a.lastTimestamp || a.eventTime || 0) - Date.parse(b.lastTimestamp || b.eventTime || 0));
  }
  /** The last lines of a container's log (an excerpt for a question). */
  async function logTail(ctx, ns, pod, container, lines = 40, previous = false) {
    const r = await run(['logs', '-n', ns, pod, ...(container ? ['-c', container] : []), `--tail=${lines}`, ...(previous ? ['--previous'] : [])], { ctx, timeout: 30_000 });
    if (r.code) fail(r, 'logs');
    return r.out;
  }

  // ---------------------------------------------------------------- may I
  /**
   * Whether the user may do `verb` on `resource` (e.g. 'pods/exec') in `ns`: true, false, or
   * null (unknown). The API's own access review (`auth can-i`), per question, kept 5 min: right
   * with webhook authorizers too (Azure RBAC on AKS), where a rules list is incomplete.
   */
  const cans = new Map();
  async function can(ctx, ns, verb, resource) {
    const k = `${ctx}\t${ns}\t${verb}\t${resource}`;
    const hit = cans.get(k);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.v;
    const r = await run(['auth', 'can-i', verb, resource, ...(ns ? ['-n', ns] : ['--all-namespaces'])], { ctx, timeout: 20_000 });
    const out = r.out.trim();
    const v = out === 'yes' ? true : out.startsWith('no') ? false : null;
    cans.set(k, { v, at: Date.now() });
    return v;
  }

  // ---------------------------------------------------------------- changing (the routes ask first: the page did)
  const changed = async (args, ctx, what, helm = false) => {
    const r = await run(args, { ctx, timeout: 120_000, helm });
    if (r.code) fail(r, what);
    return { ok: true, message: r.out.trim() };
  };
  const nsArgs = (res, ns) => (res.namespaced ? ['-n', ns] : []);
  const remove = (ctx, res, ns, names, { force = false } = {}) => changed(['delete', resKey(res), ...names, ...nsArgs(res, ns), '--wait=false', ...(force ? ['--grace-period=0', '--force'] : [])], ctx, 'delete');
  const scale = (ctx, res, ns, name, replicas) => changed(['scale', resKey(res), name, ...nsArgs(res, ns), `--replicas=${replicas}`], ctx, 'scale');
  const restart = (ctx, res, ns, name) => changed(['rollout', 'restart', `${resKey(res)}/${name}`, ...nsArgs(res, ns)], ctx, 'rollout restart');
  // Helm releases: helm itself (it runs the chart's hooks, keeps the history); `rev` 0: the one before
  const rollback = (ctx, ns, name, rev = 0) => changed(['rollback', name, ...(rev ? [String(rev)] : []), '-n', ns], ctx, 'helm rollback', true);
  const uninstall = (ctx, ns, names) => changed(['uninstall', ...names, '-n', ns], ctx, 'helm uninstall', true);

  // ---------------------------------------------------------------- programs in a terminal (sessions)
  /** The program (argv) and environment for a terminal of atf-web's session daemon. */
  const prog = (ctx, args) => ({ argv: [conf().bin, ...head(ctx), ...args], env: conf().extra.length ? { PATH: childEnv().PATH } : {} });
  const argv = {
    /** `kubectl logs -f`: a pod (its container, or all), or the pods of a selector (all, prefixed). */
    logs({ ctx, ns, pod = '', sel = '', container = '', all = false, previous = false, timestamps = false, tail = 200 }) {
      if (!pod && !sel) throw new Error('logs of what?');
      const a = ['logs', '-n', ns, '-f', `--tail=${Math.max(0, Math.min(100000, Number(tail) || 200))}`];
      if (previous) a.push('--previous');
      if (timestamps) a.push('--timestamps');
      if (sel) a.push('-l', sel, '--all-containers=true', '--prefix', '--max-log-requests=20');
      else {
        if (all || !container) a.push('--all-containers=true', '--prefix');
        else a.push('-c', container);
        a.push(pod);
      }
      return prog(ctx, a);
    },
    /** A shell in a container: bash when it has one, else sh. */
    exec: ({ ctx, ns, pod, container }) => prog(ctx, ['exec', '-it', '-n', ns, pod, ...(container ? ['-c', container] : []), '--', 'sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash || exec sh']),
    /** `kubectl edit`: the user's $KUBE_EDITOR / $EDITOR, in the terminal; saving applies it. */
    edit: ({ ctx, ns, res, name }) => prog(ctx, ['edit', `${resKey(res)}/${name}`, ...nsArgs(res, ns)]),
    /**
     * Signing in where the user sees it: `az login --use-device-code` for kubelogin's azurecli
     * mode; for any other plugin, a call that needs a token (what it asks, it asks there).
     */
    signin: ({ ctx, exec }) => (exec?.command === 'kubelogin' && exec.login === 'azurecli' ? { argv: ['az', 'login', '--use-device-code'], env: prog(ctx, []).env } : prog(ctx, ['auth', 'can-i', 'get', 'pods'])),
  };

  return { run, contexts, ready, unready, status, retry, gate, list, watch, object, raw, describe, eventsOf, logTail, can, remove, scale, restart, rollback, uninstall, argv, apiPath, classify, isName };
}

/** `kubectl api-resources -o wide` (an older kubectl): columns by the header's positions. */
export function parseWide(text) {
  const lines = String(text).split('\n').filter((l) => l.trim());
  if (!lines.length) return [];
  const h = lines[0];
  const at = (k) => h.indexOf(k);
  const cols = ['NAME', 'SHORTNAMES', 'APIVERSION', 'NAMESPACED', 'KIND', 'VERBS', 'CATEGORIES'].map((k) => [k, at(k)]).filter(([, i]) => i >= 0);
  const cut = (l, k) => {
    const i = cols.findIndex(([c]) => c === k);
    if (i < 0) return '';
    return l.slice(cols[i][1], i + 1 < cols.length ? cols[i + 1][1] : undefined).trim();
  };
  return lines.slice(1).map((l) => {
    const gv = cut(l, 'APIVERSION');
    const [group, version] = gv.includes('/') ? gv.split('/') : ['', gv];
    const verbs = cut(l, 'VERBS').replace(/^\[|\]$/g, '');
    return { name: cut(l, 'NAME'), singularName: '', group, version, kind: cut(l, 'KIND'), namespaced: cut(l, 'NAMESPACED') === 'true', shortNames: cut(l, 'SHORTNAMES').split(',').filter(Boolean), verbs: verbs.split(/[\s,]+/).filter(Boolean) };
  });
}
