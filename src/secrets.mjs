// What leaves a devpod is checked for secrets first (docs/team-plans.md, Secrets): a shared
// plan's documents, recorded writes' contents and the text of its events. Two scanners: ATF's
// own patterns (always) and gitleaks (when installed). A document or recorded content is
// shared only when gitleaks ran, unless its person chose ATF's patterns alone
// ([team] secret_scan = "patterns"); events are checked by whatever there is.
//
//   [team] secret_scan = "patterns"      share without gitleaks (ATF's patterns only;
//                                        $ATF_SECRET_SCAN the same, for one process)
//   [team] secret_patterns = ["regex"]   the team's own, on top (an internal host, a token format)
//
// A scan is a safety net, never a guarantee: a password in prose or a secret of no known
// shape passes; a binary format (xlsx, a zip) hides what it holds.
import { spawnSync } from 'node:child_process';
import { userConfigDir } from './config.mjs';
import { readConfigFile } from './toml.mjs';

/** ATF's own: shapes of secrets common enough to always look for. */
const PATTERNS = [
  ['private-key', /-----BEGIN[A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/],
  ['aws-access-key', /\b(?:AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/],
  ['gitlab-token', /\bgl(?:pat|ptt|dt|rt|cbt|oas|imt|soat|ft|agent)-[A-Za-z0-9_-]{20,}/],
  ['slack-token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ['openai-key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ['jwt', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/], // Entra tokens are
  ['azure-ad-client-secret', /(?<![A-Za-z0-9_~.])[A-Za-z0-9_~.]{3}\dQ~[A-Za-z0-9_~.-]{31,34}(?![A-Za-z0-9_~.-])/],
  ['azure-account-key', /\b(?:AccountKey|SharedAccessKey)=[A-Za-z0-9+/=]{20,}/i],
  ['url-password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"]+:([^\s@/'"]{3,})@/i, 1],
  ['connection-password', /\b(?:Password|Pwd)\s*=\s*([^;\s"']{6,})/i, 1],
  ['secret-assignment', /\b[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_.-]*["']?\s*[:=]\s*["']?([A-Za-z0-9+/_\-.=~]{16,})/i, 1],
];
// what stands for a value rather than being one
const PLACEHOLDER = /^(?:\*+|x{3,}|\.{3,}|<[^>]*>|\$\{?[A-Za-z_][\w.]*\}?|\{\{.*\}\}|%[A-Za-z_]+%|(?:your|my|the|some|example|dummy|fake|test|changeme|password|passwd|secret|token|redacted)[\w-]*)$/i;
const entropy = (s) => {
  const n = {};
  for (const c of s) n[c] = (n[c] ?? 0) + 1;
  return -Object.values(n).reduce((a, k) => a + (k / s.length) * Math.log2(k / s.length), 0);
};
// a value that looks made up by a machine: letters and digits, not a word or a path
const randomish = (v) => /[0-9]/.test(v) && /[A-Za-z]/.test(v) && !/^[a-z]+(?:[-_.][a-z]+)*$/.test(v) && entropy(v) >= 3.5;

function teamSettings() {
  try {
    return readConfigFile(userConfigDir()).data?.team ?? {};
  } catch {
    return {};
  }
}

const lineAt = (text, i) => text.slice(0, i).split('\n').length;

/** ATF's own patterns (and the team's): [{rule, line}]. */
export function scanPatterns(text, extra = teamSettings().secret_patterns) {
  const found = [];
  const rules = [...PATTERNS];
  for (const [i, src] of (Array.isArray(extra) ? extra : []).entries()) {
    try {
      rules.push([`team-pattern-${i + 1}`, new RegExp(src)]);
    } catch {} // not a regex: atf team check says so
  }
  for (const [rule, re, group] of rules) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    let n = 0;
    for (const m of text.matchAll(g)) {
      const v = group ? m[group] : m[0];
      if (/EXAMPLE/.test(v)) continue; // the documented examples (AKIAIOSFODNN7EXAMPLE)
      if (group && (PLACEHOLDER.test(v) || (rule === 'secret-assignment' && !randomish(v)))) continue;
      found.push({ rule, line: lineAt(text, m.index) });
      if (++n >= 50) break; // enough to say where
    }
  }
  return found;
}

const gitleaksBin = () => process.env.ATF_GITLEAKS || 'gitleaks';
let glCache = null;
/** gitleaks's version, or null: not installed. */
export function gitleaksVersion() {
  const bin = gitleaksBin();
  // looked at again now and then: installed while ATF runs, it is used without a restart
  if (glCache?.bin === bin && Date.now() - glCache.at < 60_000) return glCache.version;
  let version = null;
  try {
    const r = spawnSync(bin, ['version'], { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0) version = r.stdout.trim() || 'unknown';
  } catch {}
  glCache = { bin, version, at: Date.now() };
  return version;
}

/** gitleaks on `input` (stdin): [{rule, line}]; throws when it could not run. */
function scanGitleaks(input) {
  const r = spawnSync(gitleaksBin(), ['stdin', '--no-banner', '--no-color', '--redact', '--report-format', 'json', '--report-path', '-', '--exit-code', '0', '--log-level', 'error'], { input, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) throw new Error(`gitleaks failed: ${r.error?.message ?? (r.stderr || `exit ${r.status}`).trim().slice(0, 200)}`);
  const out = JSON.parse(r.stdout || '[]');
  return out.map((f) => ({ rule: f.RuleID, line: f.StartLine }));
}

/**
 * How this devpod checks what it shares: 'gitleaks' (gitleaks and ATF's patterns),
 * 'patterns' (chosen: ATF's alone) or 'missing' (no gitleaks, not chosen: documents and
 * recorded contents stay here).
 */
export function scanMode() {
  if (gitleaksVersion()) return 'gitleaks';
  return String(process.env.ATF_SECRET_SCAN || teamSettings().secret_scan || '').toLowerCase() === 'patterns' ? 'patterns' : 'missing';
}

/** Every finding of both scanners: [{rule, line}], one per rule and line. */
export function scanSecrets(input, { gitleaks = !!gitleaksVersion() } = {}) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
  const found = scanPatterns(text);
  if (gitleaks) found.push(...scanGitleaks(input));
  const seen = new Set();
  return found.filter((f) => !seen.has(`${f.rule}:${f.line}`) && seen.add(`${f.rule}:${f.line}`)).sort((a, b) => a.line - b.line);
}

/**
 * May this content (a document, a recorded write's) be shared? null: yes; else
 * {reason: 'no-gitleaks'} or {reason: 'secret', findings} or {reason: 'scan-failed', error}.
 */
export function shareCheck(buf) {
  const mode = scanMode();
  if (mode === 'missing') return { reason: 'no-gitleaks' };
  try {
    const findings = scanSecrets(buf, { gitleaks: mode === 'gitleaks' });
    return findings.length ? { reason: 'secret', findings } : null;
  } catch (e) {
    return { reason: 'scan-failed', error: String(e?.message ?? e) };
  }
}

/** "line 12: aws-access-key, line 30: jwt" */
export const findingsSaid = (findings) => findings.map((f) => `line ${f.line}: ${f.rule}`).join(', ');

/** Why something was held back, in words. */
export function heldSaid(h) {
  if (h.reason === 'no-gitleaks') return 'gitleaks is not installed here (install it, or choose ATF\'s own checks alone: [team] secret_scan = "patterns")';
  if (h.reason === 'scan-failed') return `the secret scan failed (${h.error})`;
  return `it looks like it holds a secret (${findingsSaid(h.findings ?? [])})`;
}

// events: what is written into a shared plan's log goes to everyone. Their free text is
// checked (both scanners where gitleaks is installed, else ATF's patterns): a secret stops
// the write, with what to do. ATF_ALLOW_SECRET=1 (atf --allow-secret) writes it anyway.
const NO_TEXT = new Set(['plan.doc_saved', 'plan.doc_deleted', 'plan.file', 'plan.conflict', 'plan.shared', 'repo.snapshot']);
const texts = (v, out = []) => {
  if (typeof v === 'string') {
    if (v.length >= 8) out.push(v);
  } else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (v && typeof v === 'object') Object.values(v).forEach((x) => texts(x, out));
  return out;
};
/** The text of events (drafts or events): what a scan would look at, one string. */
export const eventsText = (events) => events.filter((e) => !NO_TEXT.has(e.type)).map((e) => texts(e.data).join('\n')).filter(Boolean).join('\n');

/** Throws when events' text looks like it holds a secret. */
export function checkEvents(events) {
  if (process.env.ATF_ALLOW_SECRET === '1') return;
  const text = eventsText(events);
  if (!text) return;
  let findings;
  try {
    findings = scanSecrets(text);
  } catch {
    findings = scanPatterns(text); // gitleaks failing must not stop the plan
  }
  if (findings.length)
    throw new Error(`not written: it looks like it holds a secret (${[...new Set(findings.map((f) => f.rule))].join(', ')}), and this plan is shared with the team. Leave the secret out (say where it is instead); not a secret: again with --allow-secret`);
}
