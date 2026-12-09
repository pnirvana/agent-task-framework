// Shells' server part (docs/shells-design.md §7): the layout of your spaces, tabs and panes,
// kept per user in atf-web's state folder. A save names the version it changed; one on an
// older version (another window saved meanwhile) gets the newer layout back instead.
import fs from 'node:fs';
import path from 'node:path';
import { sanitize, emptyLayout } from './layout.mjs';

export default function routes(atf) {
  const file = () => path.join(atf.stateDir(), `${String(atf.user()).replace(/[^\w.-]/g, '_') || 'user'}.json`);
  function read() {
    try {
      const j = JSON.parse(fs.readFileSync(file(), 'utf8'));
      return { layout: sanitize(j.layout), rev: Number(j.rev) || 0 };
    } catch (e) {
      if (e.code !== 'ENOENT') atf.log(`shells: the layout did not read (${e.message}): starting anew`);
      return { layout: emptyLayout(), rev: 0 };
    }
  }
  return {
    'GET layout': async () => read(),
    'POST layout': async (_q, body) => {
      const cur = read();
      if (Number(body?.rev) !== cur.rev) return { ok: false, conflict: true, ...cur };
      let layout;
      try {
        layout = sanitize(body?.layout);
      } catch (e) {
        throw Object.assign(new Error(`shells: ${e.message}`), { status: 400 });
      }
      const rev = cur.rev + 1;
      const f = file();
      fs.writeFileSync(`${f}.tmp`, JSON.stringify({ rev, layout }));
      fs.renameSync(`${f}.tmp`, f);
      return { ok: true, rev, layout };
    },
  };
}
