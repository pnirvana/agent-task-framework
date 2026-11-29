// Before the page paints (the theme comes with the page: yours, [web] theme): this browser's
// look (Settings › This browser): the terminals' font, the herdr panes' scale
try {
  const l = JSON.parse(localStorage.getItem('atf.look')) || {};
  const r = document.documentElement.style;
  if (Number.isFinite(l.fontSize)) r.setProperty('--term-font-size', String(l.fontSize));
  if (Number.isFinite(l.fontWeight)) r.setProperty('--term-font-weight', String(l.fontWeight));
  if (Number.isFinite(l.mirrorScale)) r.setProperty('--term-mirror-scale', String(l.mirrorScale));
} catch {}
