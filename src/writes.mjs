// What a coordinator or agent writes outside the code, recorded (docs/team-plans.md):
// coordinators cannot be relied on to put documents in the plan's documents folder, so
// the harness adapters (Copilot, opencode, pi) report every file their session writes,
// and what is neither code nor the plan's own is recorded in the plan's trace with its
// content. Nothing is lost; making it a plan document is what a person asks for.
//
//   code:        inside a git repository (the project itself, when it is one)
//   the plan's:  inside the project's .atf (its documents folder is the plan's already)
//   scratch:     a temp directory outside the project
//   recorded:    anything else, as a `plan.file` event; the content is kept beside the
//                plan (.atf/plans/<id>/files/<sha256>), every version
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPlan, planDir, resolveActor, transact } from './store.mjs';

const MAX_STORED = 2 * 1024 * 1024; // larger files: recorded without their content

/** Tools that write a file, as the harnesses name them, and where their path is. */
const WRITE_TOOLS = new Set(['write', 'create', 'edit', 'multiedit', 'str_replace', 'str_replace_editor', 'str_replace_based_edit_tool', 'write_file', 'edit_file', 'create_file']);
/**
 * The file a tool call wrote, or null: `toolName` and its arguments as the harness reports
 * them (Copilot: create / edit {path}; opencode: write / edit {filePath}; pi: write / edit {path}).
 */
export function writtenFile(toolName, args, cwd = process.cwd()) {
  if (!WRITE_TOOLS.has(String(toolName ?? '').toLowerCase())) return null;
  const f = args?.path ?? args?.filePath ?? args?.file_path ?? args?.file ?? null;
  return typeof f === 'string' && f ? path.resolve(cwd, f) : null;
}

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};
const within = (f, dir) => f === dir || f.startsWith(dir + path.sep);
const TMP = [...new Set([os.tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'].map(real))];
const repoCache = new Map();
const inRepo = (dir) => {
  if (!repoCache.has(dir)) {
    let yes = false;
    try {
      execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { stdio: 'ignore', timeout: 3000 });
      yes = true;
    } catch {}
    repoCache.set(dir, yes);
  }
  return repoCache.get(dir);
};

// where secrets live (credentials, keys, tools' logins): a write there is recorded without
// its content, which is neither kept nor shared (docs/team-plans.md, Secrets)
const SECRET_DIRS = ['.ssh', '.aws', '.azure', '.kube', '.docker', '.gnupg', '.config', '.claude', '.codex', '.copilot', '.pi', '.gemini', '.local/share', '.password-store', '.terraform.d', '.vault-token'];
const SECRET_NAME = /^(?:\.env(?:\..*)?|\.envrc|\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|\.netrc|_netrc|\.git-credentials|\.pgpass|\.my\.cnf|credentials(?:\.json)?|secrets?\.(?:json|ya?ml|toml)|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?)$/i;
/** A place where secrets live? */
export function secretPlace(file) {
  const f = real(file);
  const home = real(os.homedir());
  if (SECRET_NAME.test(path.basename(f))) return true;
  return SECRET_DIRS.some((d) => within(f, path.join(home, d)));
}

/** What a written file is: 'code', 'plan', 'scratch' or 'recorded' (`root`: the project's .atf). */
export function classify(file, root) {
  const f = real(file);
  const atf = real(root);
  const proj = path.dirname(atf);
  if (within(f, atf)) return 'plan';
  if (!within(f, proj) && TMP.some((t) => within(f, t))) return 'scratch';
  if (inRepo(path.dirname(f))) return 'code';
  return 'recorded';
}

/**
 * A file the session wrote: recorded on plan `plan` when it is outside the code (see
 * above) and changed since its last recorded version. `actor`: who wrote it (an actor id;
 * the person comes from the store). Returns the event's data, or null. Never throws.
 */
export function recordWrite({ root, plan, actor, role }, file, { tool = null } = {}) {
  try {
    if (!root || !plan || !file || !fs.statSync(file).isFile()) return null;
    if (classify(file, root) !== 'recorded') return null;
    if (secretPlace(file)) {
      // that it was written, not what: no content, no hash of it
      const abs = real(file);
      const data = { path: abs, size: fs.statSync(file).size, stored: false, withheld: 'secret place', ...(tool ? { tool } : {}) };
      transact(root, plan, resolveActor({ id: actor, role }), () => [{ type: 'plan.file', data }]);
      return data;
    }
    const buf = fs.readFileSync(file);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const abs = real(file);
    const proj = path.dirname(real(root));
    const last = loadPlan(root, plan).files?.[abs]?.versions.at(-1);
    if (last?.sha === sha) return null; // written again, unchanged
    const stored = buf.length <= MAX_STORED;
    if (stored) {
      const dir = path.join(planDir(root, plan), 'files');
      fs.mkdirSync(dir, { recursive: true });
      const blob = path.join(dir, sha);
      if (!fs.existsSync(blob)) fs.writeFileSync(blob, buf);
    }
    const data = { path: abs, ...(within(abs, proj) ? { rel: path.relative(proj, abs) } : {}), sha, size: buf.length, stored, ...(tool ? { tool } : {}) };
    transact(root, plan, resolveActor({ id: actor, role }), () => [{ type: 'plan.file', data }]);
    return data;
  } catch {
    return null;
  }
}

/** A recorded version's content (a Buffer), or null when it was too big to keep. */
export function recordedContent(root, plan, sha) {
  if (!/^[0-9a-f]{64}$/.test(String(sha))) return null;
  const f = path.join(planDir(root, plan), 'files', sha);
  return fs.existsSync(f) ? fs.readFileSync(f) : null;
}
