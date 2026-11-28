// Agent definitions ("profiles") that `atf spawn --agent NAME` can run tasks with.
//
// ATF itself only stores the name (task.agent). Copilot, Claude Code and opencode resolve
// a name themselves (`--agent NAME`, docs/harness-settings-design.md): ATF only lists what
// they would find (`atf agents`), from their usual places:
//  - Copilot: ~/.copilot/agents/*.agent.md ($COPILOT_HOME), .github/agents/*.agent.md
//  - Claude Code: ~/.claude/agents/*.md ($CLAUDE_CONFIG_DIR), .claude/agents/*.md
//  - opencode: ~/.config/opencode/agent(s)/*.md, .opencode/agent(s)/*.md
// project places in the project folder and its parents up to the repository's root (the
// nearest wins). pi has no such flag: ATF resolves names to pi agent definitions itself and
// converts them to pi's arguments, in the two formats used with pi:
//  - pi's subagent extension: Markdown with frontmatter (name, description, tools,
//    model) whose body is the system prompt, in ~/.pi/agent/agents/*.md and the
//    nearest project .pi/agents/*.md
//  - the pi-agent-handoff extension: agents.json ({agents: [{id, description, model,
//    tools, systemPrompt}]}) in ~/.pi/agent/agents.json, <project>/agents.json,
//    <project>/.pi/agents.json
// Later sources override earlier ones: user < project; json < markdown.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const piAgentDir = () => process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { fm: {}, body: text };
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    else v = v.replace(/^["']|["']$/g, '');
    fm[kv[1]] = v;
  }
  return { fm, body: m[2] };
}

const toolList = (t) => (Array.isArray(t) ? t : typeof t === 'string' ? t.split(',') : []).map((x) => String(x).trim()).filter(Boolean);

function fromMarkdownDir(dir, scope) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  } catch {
    return out;
  }
  for (const f of entries) {
    try {
      const { fm, body } = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (typeof fm.name !== 'string' || typeof fm.description !== 'string') continue;
      out.push({ name: fm.name, description: fm.description, model: typeof fm.model === 'string' ? fm.model : undefined, tools: toolList(fm.tools), systemPrompt: body.trim() || undefined, source: `${scope}:${path.join(dir, f)}` });
    } catch {}
  }
  return out;
}

function fromJson(file, scope) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (j.agents || [])
      .filter((a) => a && a.id && a.description)
      .map((a) => ({ name: a.id, description: a.description, model: a.model, tools: toolList(a.tools), systemPrompt: a.systemPrompt, source: `${scope}:${file}` }));
  } catch {
    return [];
  }
}

function nearestProjectDir(cwd, rel) {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    const c = path.join(d, rel);
    if (fs.existsSync(c)) return c;
    if (path.dirname(d) === d) return null;
  }
}

/** All agent definitions visible from `cwd`, keyed by name (later sources win). */
export function discoverAgents(cwd = process.cwd()) {
  const map = new Map();
  const add = (list) => list.forEach((a) => map.set(a.name, a));
  add(fromJson(path.join(piAgentDir(), 'agents.json'), 'user'));
  add(fromMarkdownDir(path.join(piAgentDir(), 'agents'), 'user'));
  const projJson = [nearestProjectDir(cwd, path.join('.pi', 'agents.json')), nearestProjectDir(cwd, 'agents.json')].filter(Boolean);
  for (const f of projJson.reverse()) add(fromJson(f, 'project'));
  const projMd = nearestProjectDir(cwd, path.join('.pi', 'agents'));
  if (projMd) add(fromMarkdownDir(projMd, 'project'));
  return map;
}

const xdg = () => process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
/** Where each harness looks for NAME.agent.md / NAME.md: its home dirs, project-relative dirs. */
export const AGENT_DIRS = {
  copilot: { home: () => [path.join(process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), 'agents')], project: [path.join('.github', 'agents')] },
  claude: { home: () => [path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'agents')], project: [path.join('.claude', 'agents')] },
  opencode: { home: () => [path.join(xdg(), 'opencode', 'agent'), path.join(xdg(), 'opencode', 'agents')], project: [path.join('.opencode', 'agent'), path.join('.opencode', 'agents')] },
};

/** The project folder and its parents up to the repository's root (or home, or /), nearest first. */
function projectDirs(cwd) {
  const out = [];
  const home = os.homedir();
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    if (d === home) break; // home's own places are the user's, not a project's
    out.push(d);
    if (fs.existsSync(path.join(d, '.git')) || path.dirname(d) === d) break;
  }
  return out;
}

/** A harness's NAME.agent.md / NAME.md files in `dir`: name (frontmatter, else the file's), description, model. */
function fromAgentFiles(dir, scope) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  } catch {
    return [];
  }
  const out = [];
  for (const f of entries) {
    try {
      const { fm } = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'));
      const name = typeof fm.name === 'string' && fm.name ? fm.name : f.replace(/(\.agent)?\.md$/, '');
      const model = typeof fm.model === 'string' && fm.model && fm.model !== 'inherit' ? fm.model : undefined;
      out.push({ name, description: typeof fm.description === 'string' ? fm.description : '', model, tools: toolList(fm.tools), source: `${scope}:${path.join(dir, f)}` });
    } catch {}
  }
  return out;
}

/** The agent definitions `kind` would find from `cwd`, keyed by name (nearest wins). */
function discoverHarnessAgents(cwd, kind) {
  const where = AGENT_DIRS[kind];
  const map = new Map();
  if (!where) return map;
  const add = (list) => list.forEach((a) => map.set(a.name, a));
  for (const d of where.home()) add(fromAgentFiles(d, 'user'));
  for (const d of projectDirs(cwd).reverse()) for (const rel of where.project) add(fromAgentFiles(path.join(d, rel), 'project'));
  return map;
}

/** All agent definitions `kind` can run, visible from `cwd`, keyed by name. */
export function agentsFor(cwd = process.cwd(), kind = 'pi') {
  return kind === 'pi' ? discoverAgents(cwd) : discoverHarnessAgents(cwd, kind);
}

export function resolveAgentDef(name, cwd, kind = 'pi') {
  return agentsFor(cwd, kind).get(name) || null;
}

/** `atf agents`: one entry per definition, or where `kind` looks when there is none. */
export function agentsText(defs, kind) {
  if (defs.length)
    return defs.map((d) => `${d.name.padEnd(16)} ${d.description || ''}\n${' '.repeat(17)}${[d.model && `model ${d.model}`, d.tools?.length && `tools ${d.tools.join(',')}`, d.source].filter(Boolean).join(' · ')}`).join('\n');
  const where = AGENT_DIRS[kind];
  if (kind === 'pi') return 'no agent definitions for pi (~/.pi/agent/agents/*.md, .pi/agents/*.md, agents.json)';
  if (!where) return `${kind} takes no agent definitions`;
  return `no agent definitions for ${kind} (${[...where.home(), ...where.project].map((d) => d.replace(os.homedir(), '~')).join(', ')})`;
}

/**
 * pi arguments for an agent definition: --model, --tools, --append-system-prompt.
 * ATF agents must be able to run `atf` (via bash), so bash is added to a tool
 * allowlist that lacks it; the definition's prompt still sets its boundaries.
 * The prompt is written to a file in `stateDir` (kept, so resumes can use it too).
 */
export function piArgsForAgent(def, stateDir, { model = true } = {}) {
  const args = [];
  const notes = [];
  if (def.model && model) args.push('--model', def.model);
  if (def.tools?.length) {
    const tools = def.tools.includes('bash') ? def.tools : [...def.tools, 'bash'];
    if (tools !== def.tools) notes.push(`added "bash" to ${def.name}'s tools so it can run atf`);
    args.push('--tools', tools.join(','));
  }
  if (def.systemPrompt) {
    const dir = path.join(stateDir, 'agent-prompts');
    fs.mkdirSync(dir, { recursive: true });
    // one file per definition source: two projects may each define a different "reviewer"
    const tag = crypto.createHash('sha1').update(def.source || def.name).digest('hex').slice(0, 8);
    const file = path.join(dir, `${def.name.replace(/[^A-Za-z0-9_.-]/g, '_')}-${tag}.md`);
    fs.writeFileSync(file, def.systemPrompt, { mode: 0o600 });
    args.push('--append-system-prompt', file);
  }
  return { args, notes };
}
