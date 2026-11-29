// The theme you picked (atf.theme, this browser's), set before the page paints: no flash of
// the default. app.js lists the themes and switches them (themes/<id>.css).
try {
  const t = JSON.parse(localStorage.getItem('atf.theme'));
  if (typeof t === 'string' && /^[a-z0-9-]+$/.test(t)) document.getElementById('theme').href = `themes/${t}.css`;
} catch {}
