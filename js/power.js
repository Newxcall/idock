// PC ausschalten (Einstellungen → „PC ausschalten“): Herunterfahren / Neu starten / Energie sparen, mit Abbrechen.
// PC meldet {t:'power.pending', a:'shutdown'|'restart'|'sleep'|null, s:Sekunden}.

const LABELS = {
  shutdown: { ask: 'PC herunterfahren? Ungespeicherte Arbeit am PC geht verloren.', run: 'Fährt herunter in' },
  restart: { ask: 'PC neu starten? Ungespeicherte Arbeit am PC geht verloren.', run: 'Startet neu in' },
  sleep: { ask: 'PC in den Energiesparmodus schicken?', run: '' },
};

export function initPower({ conn, toast, buttons, pendingEl, textEl, cancelBtn }) {
  let until = 0;
  let action = null;
  let timer = null;

  function render() {
    const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    if (!action || action === 'sleep' || left <= 0) {
      pendingEl.hidden = true;
      clearInterval(timer);
      timer = null;
      return;
    }
    pendingEl.hidden = false;
    textEl.textContent = `${LABELS[action].run} ${left} s`;
  }

  conn.on('power.pending', (msg) => {
    action = msg.a || null;
    until = Date.now() + (msg.s || 0) * 1000;
    if (action === 'sleep') toast('Der PC geht in den Energiesparmodus.');
    render();
    if (action && action !== 'sleep' && !timer) timer = setInterval(render, 500);
  });
  conn.on('power.error', (msg) => toast(msg.text || 'Das hat nicht geklappt.'));

  for (const btn of buttons) {
    btn.addEventListener('click', () => {
      const a = btn.dataset.power;
      if (!LABELS[a] || !confirm(LABELS[a].ask)) return;
      conn.send({ t: 'power.run', a });
    });
  }
  cancelBtn.addEventListener('click', () => conn.send({ t: 'power.cancel' }));
}
