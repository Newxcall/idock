import { closeSheet } from './sheets.js';
// Offene Fenster am PC (wie Alt+Tab): Knopf „Fenster“ oben bzw. im Touchpad öffnet die Liste,
// Antippen holt das Fenster nach vorne, ✕ schließt es.

export function initWindows({ conn, toast, buttons }) {
  const sheet = document.querySelector('#win-sheet');
  const list = document.querySelector('#win-list');
  let items = null;       // [{id, title, app, active, min}]
  let timer = null;
  let closing = new Set();

  const token = () => encodeURIComponent(conn.token || '');
  const iconUrl = (id) => `api/winicon?id=${id}&t=${token()}`;
  const icons = new Map();   // Fenster-ID → Bildadresse (bleibt, solange die App offen ist)

  conn.on('windows', (m) => {
    items = m.items || [];
    for (const id of [...closing]) if (!items.some(w => w.id === id)) closing.delete(id);
    render();
  });
  conn.on('windows.focused', (m) => {
    if (!m.ok) toast('Das Fenster ließ sich nicht nach vorne holen.');
  });
  conn.on('windows.closed', (m) => {
    if (!m.ok) { closing.delete(m.id); toast('Das Fenster ließ sich nicht schließen.'); render(); }
  });

  function open() {
    sheet.hidden = false;
    if (!items) list.innerHTML = '<p class="dim center">Fenster werden geladen …</p>';
    else render();
    refresh();
    clearInterval(timer);
    timer = setInterval(refresh, 2000);   // Liste bleibt aktuell, solange sie offen ist
  }
  function refresh() { if (!sheet.hidden) conn.send({ t: 'windows.list' }); }

  for (const b of buttons) b.addEventListener('click', open);
  document.querySelector('#win-done').addEventListener('click', () => closeSheet(sheet));
  sheet.addEventListener('click', (e) => { if (e.target === sheet) closeSheet(sheet); });
  sheet.addEventListener('sheetclose', () => { clearInterval(timer); timer = null; });

  function icon(w) {
    const box = document.createElement('div');
    box.className = 'tile-icon';
    const letter = () => { box.textContent = (w.app || w.title || '?').trim().charAt(0).toUpperCase(); box.classList.add('ph'); };
    const known = icons.get(w.id);
    if (known === null) { letter(); return box; }
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    img.onerror = () => { icons.set(w.id, null); img.remove(); letter(); };
    if (known) img.src = known;
    else conn.imageUrl(iconUrl(w.id)).then((u) => { icons.set(w.id, u); img.src = u; }).catch(() => img.onerror());
    box.appendChild(img);
    return box;
  }

  function render() {
    if (sheet.hidden || !items) return;
    // Nur neu zeichnen, wenn sich etwas geändert hat (sonst springt die Liste beim Scrollen).
    const key = JSON.stringify(items) + [...closing].join();
    if (list._key === key) return;
    list._key = key;
    list.innerHTML = '';
    const shown = items.filter(w => !closing.has(w.id));
    if (!shown.length) {
      list.innerHTML = '<p class="dim center">Am PC ist gerade kein Fenster offen.</p>';
      return;
    }
    for (const w of shown) {
      const row = document.createElement('div');
      row.className = 'app-row win-row' + (w.active ? ' active' : '');
      row.setAttribute('role', 'button');
      row.appendChild(icon(w));

      const text = document.createElement('div');
      text.className = 'win-text';
      const title = document.createElement('div');
      title.className = 'app-name';
      title.textContent = w.title;
      const sub = document.createElement('div');
      sub.className = 'win-app dim';
      sub.textContent = [w.app && w.app !== w.title ? w.app : '', w.active ? 'im Vordergrund' : '', w.min ? 'minimiert' : '']
        .filter(Boolean).join(' · ');
      text.append(title, sub);
      row.appendChild(text);

      const x = document.createElement('button');
      x.className = 'win-close';
      x.setAttribute('aria-label', `${w.title} schließen`);
      x.textContent = '✕';
      x.addEventListener('click', (e) => {
        e.stopPropagation();
        closing.add(w.id);
        conn.send({ t: 'windows.close', id: w.id });
        render();
      });
      row.appendChild(x);

      row.addEventListener('click', () => {
        conn.send({ t: 'windows.focus', id: w.id });
        closeSheet(sheet);
      });
      list.appendChild(row);
    }
  }
}
