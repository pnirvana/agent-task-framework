// Plans as a long-lived process reads them (atf-web, its supervisor): folded once, then
// only the events appended since (src/core.mjs foldMore), instead of reading and folding
// the whole log again each time it grows. A plan with agents at work grows every second;
// its log can be megabytes.
import fs from 'node:fs';
import { eventsPath, readEventsFrom, folderDocs, withDocuments } from './store.mjs';
import { fold, foldMore } from './core.mjs';

/**
 * A cache of folded plans. get(root, id) -> {st, sig}: `sig` ("size:mtime" of its log, or
 * 'none') changes when the plan does; `st` is the plan's state, updated in place when its
 * log grows (a new object when it is read again from the start). Treat it as read-only.
 */
/** A short, stable hash (the documents folder's listing, in a plan's signature). */
const hashOf = (s) => {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
};

export function planCache() {
  const plans = new Map(); // events path -> {sig, st, offset, ino}
  function get(root, id) {
    const file = eventsPath(root, id);
    let s;
    try {
      s = fs.statSync(file);
    } catch {
      plans.delete(file);
      return { sig: 'none', st: fold([]) };
    }
    // the plan changes with its log, and with its documents folder (written without an event)
    const folder = folderDocs(root, id);
    const sig = `${s.size}:${s.mtimeMs}:${folder.length}:${hashOf(folder.join('\n'))}`;
    const hit = plans.get(file);
    if (hit?.sig === sig) return hit;
    const r = readEventsFrom(root, id, hit?.offset ?? 0, hit?.ino ?? null);
    let e;
    if (!hit || r.reset) e = { st: fold(r.events) };
    else {
      e = hit;
      if (r.events.length) foldMore(e.st, r.events);
    }
    withDocuments(root, id, e.st, folder);
    Object.assign(e, { sig, offset: r.offset, ino: r.ino });
    plans.set(file, e);
    return e;
  }
  return { get, forget: (root, id) => plans.delete(eventsPath(root, id)) };
}
