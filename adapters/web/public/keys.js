// A prefix key (as herdr's and tmux's ctrl+b): parsed from a setting and matched. One prefix for
// the page ([web] prefix): Shells', Files' panes, the terminal panel's (prefix z).
/** "ctrl+b" -> {ctrl, alt, shift, meta, key}; null if it is not a key with a modifier. */
export function parseKey(s) {
  const parts = String(s || '').toLowerCase().split('+').map((x) => x.trim()).filter(Boolean);
  const key = parts.pop();
  if (!key) return null;
  const k = { ctrl: false, alt: false, shift: false, meta: false, key: key === 'space' ? ' ' : key };
  for (const m of parts) {
    if (m === 'ctrl' || m === 'control') k.ctrl = true;
    else if (m === 'alt' || m === 'option') k.alt = true;
    else if (m === 'shift') k.shift = true;
    else if (m === 'cmd' || m === 'meta' || m === 'super') k.meta = true;
    else return null;
  }
  if (!k.ctrl && !k.alt && !k.meta) return null; // a plain key would be typed all the time
  if ([...k.key].length !== 1 && !/^f\d{1,2}$/.test(k.key)) return null;
  return k;
}
export function keyMatches(e, k) {
  if (!k || e.ctrlKey !== k.ctrl || e.altKey !== k.alt || e.metaKey !== k.meta) return false;
  if (k.shift !== e.shiftKey && /^[a-z]$/.test(k.key)) return false;
  const key = String(e.key || '').toLowerCase();
  return key === k.key || (/^[a-z]$/.test(k.key) && e.code === `Key${k.key.toUpperCase()}`) || (k.key === ' ' && e.code === 'Space');
}
