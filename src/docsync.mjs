// A shared plan's documents, kept in sync (docs/team-plans.md, Documents): what is written in
// its documents folder (any format, subfolders) goes to the remote as a version, its content
// by its sha256 (a blob) and an event (plan.doc_saved / plan.doc_deleted) saying which version it was
// based on; what others saved is written into the folder. Recorded writes' contents
// (plan.file, src/writes.mjs) go up too, so other devpods can show them.
//
//   .atf/plans/<id>/docsync.json   {files: path -> {sha, mtime, size}: the version this
//                                  devpod has (as last synced), uploaded: [sha]}
//
// A document changed here is saved; one changed elsewhere and not here is replaced; one
// changed in both places (two versions based on the same one) is merged by the devpod whose
// version came first in the log: text with `git merge-file` (a clean merge is a new
// version), else both are kept (theirs beside it, "name (greg).md") and it is a conflict
// for both people. Deletes go the same way. A private plan has none of this, unless it is
// backed up (src/backup.mjs: the same, encrypted, nothing held back).
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { docsDir, loadPlan, planDir, recordConflicts, transact } from './store.mjs';
import { syncPlan } from './sync.mjs';
import { personName } from './person.mjs';
import { shareCheck } from './secrets.mjs';

const MAX_DOC = 50 * 1024 * 1024; // larger documents stay local (said in the result)
const stateFile = (root, plan) => path.join(planDir(root, plan), 'docsync.json');
// held: what was not shared for a secret, or with no gitleaks here (src/secrets.mjs), by key
// ('doc:<path>' / 'file:<sha>') -> {path, kind, sha, reason, findings?, ts}; allowed: shas
// its person shared anyway
const readState = (root, plan) => {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(root, plan), 'utf8'));
    return { files: s.files ?? {}, uploaded: new Set(s.uploaded ?? []), held: s.held ?? {}, allowed: new Set(s.allowed ?? []) };
  } catch {
    return { files: {}, uploaded: new Set(), held: {}, allowed: new Set() };
  }
};
const writeState = (root, plan, s) => {
  const f = stateFile(root, plan);
  fs.writeFileSync(f + '.' + process.pid, JSON.stringify({ files: s.files, uploaded: [...s.uploaded], held: s.held, allowed: [...s.allowed] }, null, 1));
  fs.renameSync(f + '.' + process.pid, f);
};

/**
 * A new remote for the plan (src/share.mjs: a backed-up private plan shared): nothing is
 * there yet, so nothing counts as synced. What was synced to its backup is forgotten (every
 * document and recorded file goes up again); what its person decided (held, shared anyway) stays.
 */
export function syncFromScratch(root, plan) {
  const s = readState(root, plan);
  writeState(root, plan, { ...s, files: {}, uploaded: new Set() });
  fs.rmSync(path.join(planDir(root, plan), 'sync.json'), { force: true });
}

/** What this devpod holds back from a shared plan (not shared: a secret, no gitleaks): a list. */
export function heldOf(root, plan) {
  return Object.values(readState(root, plan).held).sort((a, b) => (a.ts || '').localeCompare(b.ts || ''));
}

/**
 * Share a held document or recorded write anyway (its person decided it is no secret): by
 * its path (a document's, in the folder; a recorded write's, as recorded). Its current
 * version only: changed, it is checked again. Returns the entry, or null.
 */
export function shareAnyway(root, plan, p) {
  const s = readState(root, plan);
  const want = String(p).replace(/^docs\//, '');
  const h = Object.values(s.held).find((x) => x.path === want || x.path === p || x.rel === p || x.rel === want);
  if (!h || h.reason === 'no-gitleaks') return h ?? null; // not checked at all: not on a word (secret_scan opts in)
  s.allowed.add(h.sha);
  writeState(root, plan, s);
  return h;
}
const shaOf = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/** The documents folder's files: path (relative to it, '/'-separated) -> {abs, mtime, size}. */
function scan(dir) {
  const out = {};
  const walk = (d, rel) => {
    let names = [];
    try {
      names = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of names) {
      if (e.name.startsWith('.')) continue;
      const abs = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(abs, r);
      else if (e.isFile()) {
        const st = fs.statSync(abs);
        out[r] = { abs, mtime: st.mtimeMs, size: st.size };
      }
    }
  };
  walk(dir, '');
  return out;
}

/**
 * Documents only this devpod has: changed or new here since the last sync, or held (a
 * secret, too large, no gitleaks). [{path, why}]. Putting a plan away waits for none.
 */
export function unsyncedDocs(root, plan) {
  const s = readState(root, plan);
  const out = [];
  for (const [rel, f] of Object.entries(scan(docsDir(root, plan)))) {
    const had = s.files[rel];
    if (!had || had.size !== f.size || had.mtime !== f.mtime) out.push({ path: rel, why: had ? 'changed here, not synced yet' : 'new here, not synced yet' });
  }
  for (const h of Object.values(s.held)) if (!out.some((o) => o.path === h.path)) out.push({ path: h.path, why: `held: ${h.reason ?? 'not shared'}` });
  return out;
}

/** A cheap signature of the documents folder (names, sizes, times): changed when a file is. */
export function docsSignature(root, plan) {
  const f = scan(docsDir(root, plan));
  let allowed = 0; // shared anyway: synced at once too
  try {
    allowed = JSON.parse(fs.readFileSync(stateFile(root, plan), 'utf8')).allowed?.length ?? 0;
  } catch {}
  return (
    Object.keys(f)
      .sort()
      .map((k) => `${k}:${f[k].size}:${f[k].mtime}`)
      .join('|') + `#${allowed}`
  );
}

/** May `buf` go up? Held (recorded in s.held under `key`) when not: false. */
function mayShareChecked(s, key, buf, sha, what) {
  if (s.allowed.has(sha)) {
    delete s.held[key];
    return true;
  }
  if (s.held[key]?.sha === sha && s.held[key].reason !== 'no-gitleaks') return false; // checked already
  const no = shareCheck(buf);
  if (!no) {
    delete s.held[key];
    return true;
  }
  s.held[key] = { ...what, sha, ...no, ts: s.held[key]?.sha === sha ? s.held[key].ts : new Date().toISOString() };
  return false;
}

/**
 * What changed here since the last sync, as versions: blobs uploaded first, then the events
 * (written locally; the sync pushes them). Recorded writes' contents go up too.
 */
async function saveLocal(root, plan, remote, actor, s) {
  // a backed-up private plan's remote (src/backup.mjs): only its person reads it, nothing held back
  const mayShare = remote.ownOnly ? () => true : mayShareChecked;
  const dir = docsDir(root, plan);
  const now = scan(dir);
  const events = [];
  const big = [];
  for (const [p, f] of Object.entries(now)) {
    const known = s.files[p];
    if (known && known.mtime === f.mtime && known.size === f.size) continue;
    if (f.size > MAX_DOC) {
      big.push(p);
      continue;
    }
    const buf = fs.readFileSync(f.abs);
    const sha = shaOf(buf);
    if (known?.sha === sha) {
      s.files[p] = { sha, mtime: f.mtime, size: f.size }; // touched, not changed
      delete s.held[`doc:${p}`];
      continue;
    }
    // checked for secrets first: held back here, in its person's Needs you, until it is clean
    // or they share it anyway (its last shared version stays the others')
    if (!mayShare(s, `doc:${p}`, buf, sha, { path: p, kind: 'doc' })) continue;
    await remote.putBlob(sha, buf);
    s.uploaded.add(sha);
    events.push({ type: 'plan.doc_saved', data: { path: p, sha, size: buf.length, base: known?.sha ?? null } });
    s.files[p] = { sha, mtime: f.mtime, size: f.size };
  }
  for (const k of Object.keys(s.held)) if (k.startsWith('doc:') && !now[k.slice(4)]) delete s.held[k]; // deleted: nothing held
  for (const [p, known] of Object.entries(s.files)) {
    if (now[p] || !known.sha) continue;
    events.push({ type: 'plan.doc_deleted', data: { path: p, base: known.sha } });
    delete s.files[p];
  }
  // recorded writes (plan.file): their contents, kept beside the plan here, for the others
  const st = loadPlan(root, plan);
  for (const f of Object.values(st.files ?? {}))
    for (const v of f.versions) {
      if (!v.stored || s.uploaded.has(v.sha)) continue;
      const blob = path.join(planDir(root, plan), 'files', v.sha);
      if (!fs.existsSync(blob)) continue; // written on another devpod: it uploaded it
      const buf = fs.readFileSync(blob);
      if (!mayShare(s, `file:${v.sha}`, buf, v.sha, { path: f.path, ...(f.rel ? { rel: f.rel } : {}), kind: 'recorded' })) continue;
      await remote.putBlob(v.sha, buf);
      s.uploaded.add(v.sha);
    }
  if (events.length) transact(root, plan, actor, () => events);
  return { saved: events.length, big };
}

/** git merge-file: {text, clean} or null (not text). */
function merge3(mine, base, theirs) {
  if ([mine, base, theirs].some((b) => b && b.subarray(0, 8192).includes(0))) return null;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'atf-merge-'));
  try {
    const [m, b, t] = ['mine', 'base', 'theirs'].map((n, i) => {
      const f = path.join(tmp, n);
      fs.writeFileSync(f, [mine, base, theirs][i] ?? '');
      return f;
    });
    try {
      return { text: execFileSync('git', ['merge-file', '-p', '-L', 'here', '-L', 'base', '-L', 'theirs', m, b, t], { stdio: ['ignore', 'pipe', 'ignore'] }), clean: true };
    } catch (e) {
      if (typeof e.status === 'number' && e.status > 0 && e.stdout) return { text: e.stdout, clean: false };
      return null;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
/** "notes/call.md" + "greg" -> "notes/call (greg).md" */
const beside = (p, who) => {
  const ext = path.posix.extname(p);
  return `${p.slice(0, p.length - ext.length)} (${who})${ext}`;
};

/** What others saved: written into the folder; a version saved here and there at once merged. */
async function applyRemote(root, plan, remote, s, me) {
  const dir = docsDir(root, plan);
  const st = loadPlan(root, plan);
  const now = scan(dir);
  const out = { applied: [], merged: [], kept: [], conflicts: [] };
  const get = async (sha) => (sha ? ((await remote.getBlob(sha)) ?? null) : null);
  const write = (p, buf) => {
    const abs = path.join(dir, p);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, buf);
    const f = fs.statSync(abs);
    return { mtime: f.mtimeMs, size: f.size };
  };
  for (const [p, vers] of Object.entries(st.docvers ?? {})) {
    const latest = vers.at(-1);
    const known = s.files[p]?.sha ?? null;
    if ((latest.deleted && !known) || (!latest.deleted && latest.sha === known)) continue;
    // changed here since the last sync: saved first (the next round), then looked at again
    const local = now[p];
    if (local && s.held[`doc:${p}`]) continue; // held back here: its person settles it first
    if (local && s.files[p] && (local.mtime !== s.files[p].mtime || local.size !== s.files[p].size)) continue;
    if (!local && known) continue; // deleted here: saved as a delete first
    if (latest.base === known || !known) {
      // built on what this devpod has (or it never had it): taken as it is
      if (latest.deleted) {
        fs.rmSync(path.join(dir, p), { force: true });
        delete s.files[p];
      } else {
        const buf = await get(latest.sha);
        if (!buf) continue; // its content is not there yet: the next round
        s.files[p] = { sha: latest.sha, ...write(p, buf) };
      }
      out.applied.push(p);
      continue;
    }
    // saved here and elsewhere, both on `latest.base`: this devpod's came first, it merges
    const who = personName(latest.person, me) || latest.actor || 'other';
    const mine = fs.readFileSync(path.join(dir, p));
    const theirs = latest.deleted ? null : await get(latest.sha);
    if (!latest.deleted && !theirs) continue;
    const m = theirs ? merge3(mine, await get(latest.base), theirs) : null;
    if (m?.clean) {
      write(p, m.text);
      s.files[p] = { ...s.files[p], sha: latest.sha, mtime: -1 }; // differs from theirs: saved as a new version on theirs
      out.merged.push(p);
      continue;
    }
    // both kept: here's stays, theirs beside it (saved as a document by the next round)
    if (theirs) write(beside(p, who), theirs);
    s.files[p] = { ...s.files[p], sha: latest.deleted ? null : latest.sha, mtime: -1 };
    out.kept.push(p);
    out.conflicts.push({ item: `docs/${p}`, events: [], persons: [...new Set([me?.email, latest.person].filter(Boolean))], ...(theirs ? { beside: `docs/${beside(p, who)}` } : {}) });
  }
  return out;
}

/**
 * A shared plan's sync with its documents: what changed here saved, the log pushed and
 * fetched (src/sync.mjs), what others saved written in, merges saved and pushed. Returns
 * syncPlan's result with {docs: {saved, applied, merged, kept, big}}.
 */
export async function syncShared(root, plan, remote, actor, me = null) {
  const s = readState(root, plan);
  let docs = { saved: 0, applied: [], merged: [], kept: [], big: [] };
  try {
    if (remote.putBlob) Object.assign(docs, await saveLocal(root, plan, remote, actor, s));
  } catch (e) {
    writeState(root, plan, s);
    return { ok: false, error: String(e?.message ?? e), docs };
  }
  writeState(root, plan, s);
  let r = await syncPlan(root, plan, remote);
  if (!r.ok) return { ...r, docs };
  // what two people changed on the same item while out of sync: a conflict, then pushed
  if (r.conflicts?.length) {
    recordConflicts(root, plan, actor, r.conflicts);
    const again = await syncPlan(root, plan, remote);
    if (!again.ok) return { ...again, conflicts: r.conflicts, docs };
  }
  const evConflicts = r.conflicts ?? [];
  if (!remote.getBlob) return { ...r, docs };
  const a = await applyRemote(root, plan, remote, s, me);
  writeState(root, plan, s);
  docs = { ...docs, ...a, conflicts: undefined };
  if (a.conflicts.length) recordConflicts(root, plan, actor, a.conflicts);
  if (a.merged.length || a.kept.length || a.conflicts.length) {
    const again = await saveLocal(root, plan, remote, actor, s);
    writeState(root, plan, s);
    docs.saved += again.saved;
    r = await syncPlan(root, plan, remote);
  }
  return { ...r, conflicts: [...evConflicts, ...a.conflicts], docs };
}

/** A recorded write's content: here, else fetched from the shared plan's remote (and kept). */
export async function recordedBlob(root, plan, sha, remote) {
  if (!/^[0-9a-f]{64}$/.test(String(sha))) return null;
  const f = path.join(planDir(root, plan), 'files', sha);
  if (fs.existsSync(f)) return fs.readFileSync(f);
  if (!remote?.getBlob) return null;
  const buf = await remote.getBlob(sha);
  if (buf) {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, buf);
  }
  return buf;
}
