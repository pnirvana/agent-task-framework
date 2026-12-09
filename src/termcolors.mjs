// The terminal colours of the cockpit's theme ([web] theme), for a program that asks its
// terminal for them while nobody watches it (an agent the coordinator started): opencode
// picks its colours by the answer, once, when it starts. A terminal showing the session
// (the browser's, atf-sessions attach) answers for itself.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfigFile } from './toml.mjs';
import { userConfigDir } from './config.mjs';

const THEMES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../adapters/web/public/themes');
const DEFAULT = 'macchiato';
const ANSI = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];

/** The theme's --term-* colours: {background: '24273a', …}; the default theme's when yours can not be read. */
export function termColors() {
  let name = DEFAULT;
  try {
    name = readConfigFile(userConfigDir()).data?.web?.theme || DEFAULT;
  } catch {}
  for (const t of [name, DEFAULT]) {
    if (!/^[\w-]+$/.test(t)) continue;
    try {
      const css = fs.readFileSync(path.join(THEMES, `${t}.css`), 'utf8');
      return Object.fromEntries([...css.matchAll(/--term-(\w+):\s*#([0-9a-f]{6})\b/gi)].map((m) => [m[1], m[2]]));
    } catch {}
  }
  return {};
}

// OSC 10/11/12 ; ? (foreground, background, cursor) and OSC 4 ; n ; ? (the palette; several in one)
const ASK = /\x1b\](?:(1[0-2]);\?|4((?:;\d+;\?)+))(\x07|\x1b\\)/g;
const NAMED = { 10: 'foreground', 11: 'background', 12: 'cursor' };

/**
 * The colour questions in a program's output: {answer, rest}. `answer` is what to type back
 * ('' for none; `colors` is only called when there is a question), `rest` the start of a
 * question cut off at the end of `text`, to put before the next output.
 */
export function answerColors(text, colors = termColors) {
  let answer = '',
    c = null;
  const say = (what, hex, end) => {
    if (hex) answer += `\x1b]${what};rgb:${hex.match(/../g).map((x) => x + x).join('/')}${end}`;
  };
  for (const [, named, palette, end] of text.matchAll(ASK)) {
    c ??= colors();
    if (named) say(named, c[NAMED[named]], end);
    else for (const [, n] of palette.matchAll(/;(\d+);\?/g)) say(`4;${n}`, c[ANSI[n]], end);
  }
  return { answer, rest: text.match(/\x1b(?:\][\d;?]{0,200}\x1b?)?$/)?.[0] ?? '' };
}
