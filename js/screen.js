// Bildschirm live im Touchpad (folgt dem Mauszeiger), Bildschirm wechseln, Zoom.
// Im WLAN holt das iPhone Bild für Bild ab, über das Internet schickt der PC die Bilder von selbst (Strom).

const PREF_KEY = 'idock.screen';
const MAX_FPS = 20;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function loadPrefs() {
  try { return { on: false, zoom: 2, ...JSON.parse(localStorage.getItem(PREF_KEY) || '{}') }; }
  catch { return { on: false, zoom: 2 }; }
}

export function initScreen({ panel, conn }) {
  const $ = (s) => panel.querySelector(s);
  const toggle = $('#screen-toggle');
  const chips = $('#screen-chips');
  const zoomBtn = $('#screen-zoom');
  const view = $('#screen-view');
  const img = $('#screen-img');
  const msg = $('.screen-msg');
  const diag = $('#screen-diag');
  const video = $('#screen-video');
  const fullBtn = $('#screen-full');
  const fullBar = $('#full-bar');
  const fullZoom = $('#full-zoom');
  const fullExit = $('#full-exit');

  const prefs = loadPrefs();
  let screens = [];
  let current = -1;
  let running = false;
  let prevUrl = null;
  let shown = false;   // schon ein Bild da?
  let full = false;    // Vollbild (wie bei Videos): nur das Live-Bild, ganze Fläche, Touchpad bleibt aktiv
  let fadeTimer = null;

  const save = () => { try { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); } catch { } };
  const token = () => encodeURIComponent(conn.token || '');
  const active = () => prefs.on && !panel.hidden && conn.state === 'online' && document.visibilityState === 'visible';

  function setMsg(text) { msg.textContent = text || ''; msg.hidden = !text; }

  function render() {
    panel.classList.toggle('screen-on', prefs.on);
    toggle.classList.toggle('on', prefs.on);
    toggle.setAttribute('aria-pressed', String(prefs.on));
    view.hidden = !prefs.on;
    zoomBtn.hidden = !prefs.on;
    zoomBtn.textContent = `${prefs.zoom}×`;
    fullZoom.textContent = `${prefs.zoom}×`;
    fullBtn.hidden = !prefs.on;
    if (full && (!prefs.on || panel.hidden)) setFull(false);
    chips.hidden = !prefs.on || screens.length < 2;
    chips.querySelectorAll('button').forEach(b => b.classList.toggle('active', +b.dataset.i === current));
    const s = screens[current];
    if (s) view.style.setProperty('--ratio', `${s.w} / ${s.h}`);
  }

  function renderChips() {
    chips.innerHTML = '';
    for (const s of screens) {
      const b = document.createElement('button');
      b.dataset.i = s.i;
      b.textContent = String(s.i + 1);
      b.title = s.name + (s.primary ? ' (Hauptbildschirm)' : '');
      b.setAttribute('aria-label', b.title);
      b.addEventListener('click', () => {
        current = s.i;
        render();
        conn.send({ t: 'screen.select', i: s.i });
      });
      chips.appendChild(b);
    }
    render();
  }

  conn.on('screens', (m) => {
    screens = m.items || [];
    current = m.current ?? 0;
    renderChips();
  });

  // Technikzeile (nur über das Internet): Messwerte der letzten 3 Sekunden + Werte vom PC.
  let samples = [];   // { at, gap, kb, pcMs }
  let net = null;
  let stalls = 0;     // Pausen > 1 s zwischen zwei Bildern (seit Einschalten)
  let lastFrameAt = 0;
  let quality = null;   // vom PC gewählte Stufe (Größe, JPEG-Qualität, Ø Bestätigungszeit)
  conn.on('netstat', (m) => { net = m; });
  let vstat = null;     // Werte vom PC zum Videostrom
  let vin = null;       // Werte des iPhones zum Videostrom (getStats)
  let vPrev = null;
  let vstatAt = 0;
  conn.on('screen.vstat', (m) => { vstat = m; vstatAt = performance.now(); });

  // Wächter (alle 0,25 s): Der Browser meldet Verluste/Schlüsselbild-Wünsche zwar per RTCP, doch dort gehen sie beim PC
  // oft unter (SIPSorcery behält nur die letzte Rückmeldung je Paket). Darum zusätzlich über den sicheren Datenkanal:
  // 1. Will der Videodecoder ein Schlüsselbild (pliCount steigt) → sofort „screen.key“.
  // 2. Kommen trotz Senden des PCs keine neuen Bilder (0,7 s) → „screen.key“, nach 4 s Videostrom neu starten,
  //    hängt es dreimal in einer Minute → Einzelbilder.
  let lastDecoded = -1, decodedAt = 0, frozenSince = 0, keyAskedAt = 0, restarts = [], lastPli = -1, watching = false;
  async function watchVideo() {
    const pc = conn.ws && conn.ws.pc;
    if (watching) return;
    if (!videoMode() || !active() || !pc || !pc.getStats || !video.videoWidth) { frozenSince = 0; lastDecoded = -1; lastPli = -1; return; }
    if (video.paused) video.play().catch(() => { });   // iOS hält Videos manchmal an (z. B. nach dem Wechsel aus dem Hintergrund)
    let decoded = -1, pli = -1;
    watching = true;
    try {
      const r = await pc.getStats();
      r.forEach((s) => {
        if (s.type !== 'inbound-rtp' || (s.kind || s.mediaType) !== 'video') return;
        decoded = s.framesDecoded || 0;
        pli = (s.pliCount || 0) + (s.firCount || 0);
      });
    } catch { return; } finally { watching = false; }
    if (decoded < 0) return;
    const now = performance.now();
    const askKey = (gap) => { if (now - keyAskedAt > gap) { keyAskedAt = now; conn.send({ t: 'screen.key' }); } };
    if (lastPli >= 0 && pli > lastPli) askKey(200);
    lastPli = pli;
    if (decoded !== lastDecoded) { lastDecoded = decoded; decodedAt = now; frozenSince = 0; return; }
    const pcSending = vstat && now - vstatAt < 2500 && vstat.fps >= 1;
    if (!pcSending || now - decodedAt < 700) return;
    if (!frozenSince) frozenSince = decodedAt;
    askKey(700);
    if (now - frozenSince > 4000) {
      restarts = restarts.filter(t => now - t < 60000);
      restarts.push(now);
      frozenSince = 0; decodedAt = now;
      if (restarts.length >= 3) videoFailed = true;     // hängt immer wieder → Einzelbilder (laufen über den sicheren Kanal)
      conn.send({ t: 'screen.stream', on: false });
      streamKey = '';
      syncStream();
    }
  }
  setInterval(watchVideo, 250);
  async function readVideoStats() {
    const pc = conn.ws && conn.ws.pc;
    if (!videoMode() || !pc || !pc.getStats) { vin = null; return; }
    try {
      const r = await pc.getStats();
      r.forEach((s) => {
        if (s.type !== 'inbound-rtp' || (s.kind || s.mediaType) !== 'video') return;
        const now = s.timestamp;
        let kbps = 0;
        if (vPrev && now > vPrev.t) kbps = (s.bytesReceived - vPrev.b) * 8 / (now - vPrev.t);
        const bufMs = s.jitterBufferEmittedCount ? 1000 * s.jitterBufferDelay / s.jitterBufferEmittedCount : 0;
        vin = { fps: s.framesPerSecond || 0, w: s.frameWidth || 0, h: s.frameHeight || 0, kbps, lost: s.packetsLost || 0, dropped: s.framesDropped || 0, buf: bufMs, pli: s.pliCount || 0,
                freezes: s.freezeCount, decoded: s.framesDecoded || 0 };
        vPrev = { t: now, b: s.bytesReceived };
      });
    } catch { }
  }
  // Leistungsanzeige an/aus (Einstellungen → Live-Bild), Standard: aus.
  const DIAG_KEY = 'idock.diag';
  let diagWanted = false;
  try { diagWanted = localStorage.getItem(DIAG_KEY) === '1'; } catch { }
  const diagBox = document.querySelector('#set-diag');
  if (diagBox) {
    diagBox.checked = diagWanted;
    diagBox.addEventListener('change', () => {
      diagWanted = diagBox.checked;
      try { localStorage.setItem(DIAG_KEY, diagWanted ? '1' : '0'); } catch { }
      updateDiag();
    });
  }
  function updateDiag() {
    const on = diagWanted && active() && conn.tunneled;
    diag.hidden = !on;
    if (!on) return;
    const now = performance.now();
    samples = samples.filter(x => now - x.at < 3000);
    const n = samples.length;
    const avg = (f) => n ? samples.reduce((a, x) => a + f(x), 0) / n : 0;
    const max = (f) => n ? Math.max(...samples.map(f)) : 0;
    let line;
    if (videoMode()) {
      line = vin ? `Video ${vin.fps.toFixed(0)}/s · ${vin.w}×${vin.h} · ${vin.kbps.toFixed(0)} kbit/s · verloren ${vin.lost} · Puffer ${vin.buf.toFixed(0)} ms · verworfen ${vin.dropped}${vin.freezes != null ? ` · Hänger ${vin.freezes}` : ''}` : 'Video startet …';
      if (vstat) line += `\nPC ${vstat.fps}/s · Ziel ${vstat.target} kbit/s · Verlust ${vstat.loss} % · Schlüsselbilder ${vstat.key} (${vstat.req} erbeten${vstat.nack != null ? `, ${vstat.nack} nach Verlust, ${vstat.page} Wächter` : ''}${vstat.resent != null ? ` · nachgesendet ${vstat.resent}` : ''}${vstat.dup ? ` · doppelt ${vstat.dup}` : ''}) · Neustarts ${restarts.length} · Aufnahme ${vstat.cap} ms · Kodieren ${vstat.enc} ms`;
    } else {
      line = `Bild ${(n / 3).toFixed(1)}/s · ${avg(x => x.kb).toFixed(1)} KB · Abstand max ${max(x => x.gap).toFixed(0)} ms · PC ${avg(x => x.pcMs).toFixed(0)} ms · Hänger ${stalls}`;
    }
    if (quality && !videoMode()) line += `
Stufe ${quality.level} · ${quality.w}×${quality.h} q${quality.q} · Bestätigung Ø${quality.ack} ms`;
    if (net && net.s) line += `\nLeitung ${net.s.rtt} ms · RTO ${net.s.rto} · Fenster ${net.s.cwnd} KB · offen ${net.s.outKb} KB · Wdh ${net.s.timeouts}+${net.s.fast} · ${net.path || ''}`;
    diag.textContent = line.replace(/(\d)\.(\d)/g, '$1,$2');
  }
  setInterval(async () => {
    checkVideo();
    if (diagWanted) await readVideoStats();
    updateDiag();
    if (diagWanted && active() && conn.tunneled) conn.send({ t: 'netstat' });
  }, 1000);

  // Bild anzeigen: immer nur das neueste; während eins dekodiert wird, wartet höchstens eins.
  let pending = null;   // { blob, idx, count }
  let drawing = false;
  async function show(item) {
    pending = item;
    if (drawing) return;
    drawing = true;
    try {
      while (pending) {
        const { blob, idx, count } = pending;
        pending = null;
        const url = URL.createObjectURL(blob);
        await new Promise((resolve) => { img.onload = img.onerror = resolve; img.src = url; });
        if (prevUrl) URL.revokeObjectURL(prevUrl);
        prevUrl = url;
        if (!shown) { shown = true; view.classList.add('ready'); }
        setMsg('');
        if (count !== screens.length) conn.send({ t: 'screen.list' });
        if (idx !== current) { current = idx; render(); }
      }
    } finally { drawing = false; }
  }

  // --- Über das Internet: der PC schickt die Bilder von selbst (Strom), das iPhone bestätigt jedes. ---
  let streamKey = '';   // zuletzt gesendete Einstellungen ('' = Strom aus)
  function streamParams() {
    // Größe in Gerätepixeln (volle Schärfe). Wie viel davon tatsächlich kommt, passt der PC der Leitung an.
    // Video: volle Pixeldichte des iPhones (3×), Einzelbilder: höchstens 2× (sonst zu groß für die Leitung).
    const dpr = Math.min(window.devicePixelRatio || 1, wantVideo() ? 3 : 2);
    const w = Math.round(Math.min(1920, Math.max(160, view.clientWidth * dpr)));
    const h = Math.round(Math.min(1920, Math.max(120, view.clientHeight * dpr)));
    return { w, h, z: prefs.zoom, v: 2, video: wantVideo() };   // v 2 = Bildkopf mit Größe/Qualität/Stufe (20 Bytes)
  }

  // --- Live-Bild als echtes Video (neuere PC-Version): viel schärfer und flüssiger als Einzelbilder. ---
  let videoFailed = false;     // kam nach dem Start kein Video → zurück zu Einzelbildern
  let videoAskedAt = 0;
  const remoteVideo = () => (conn.tunneled && conn.ws && conn.ws.videoStream) || null;
  const wantVideo = () => !!remoteVideo() && !videoFailed;
  const videoMode = () => streamKey !== '' && JSON.parse(streamKey).video === true;
  function attachVideo() {
    const s = remoteVideo();
    if (s && video.srcObject !== s) { video.srcObject = s; }
  }
  function checkVideo() {
    videoShown();   // nach Aus/Ein läuft das Video weiter, ohne neue Ereignisse
    // Video gewünscht, aber nach 5 s noch kein Bild → Einzelbilder (z. B. Netz lässt Video nicht durch).
    if (videoMode() && !video.videoWidth && videoAskedAt && performance.now() - videoAskedAt > 5000) {
      videoFailed = true;
      syncStream();
    }
  }
  function videoShown() {
    if (!videoMode() || !video.videoWidth) return;
    view.classList.add('video-on');
    if (!shown) { shown = true; view.classList.add('ready'); }
    setMsg('');
  }
  video.addEventListener('resize', videoShown);
  video.addEventListener('playing', videoShown);
  video.addEventListener('loadeddata', videoShown);
  conn.addEventListener('video', () => { videoFailed = false; attachVideo(); kick(); });
  conn.on('screen.at', (m) => {
    if (m.n !== screens.length) conn.send({ t: 'screen.list' });
    if (m.i !== current) { current = m.i; render(); }
  });
  conn.on('screen.ok', () => setMsg(''));
  function syncStream() {
    const want = active() && conn.tunneled;
    if (want) {
      const p = streamParams();
      const key = JSON.stringify(p);
      if (key !== streamKey) {
        // Wechsel zwischen Video und Einzelbildern: alten Strom erst beenden.
        if (streamKey && JSON.parse(streamKey).video !== p.video) conn.send({ t: 'screen.stream', on: false });
        conn.send({ t: 'screen.stream', on: true, ...p });
        streamKey = key; lastFrameAt = 0;
        if (p.video) { videoAskedAt = performance.now(); attachVideo(); video.hidden = false; video.play().catch(() => { }); videoShown(); }
        else { video.hidden = true; view.classList.remove('video-on'); }
      }
    } else if (streamKey) {
      if (conn.state === 'online') conn.send({ t: 'screen.stream', on: false });
      streamKey = '';
      video.hidden = true; view.classList.remove('video-on');
    }
  }
  conn.on('screen.frame', ({ buf }) => {
    if (!streamKey || videoMode()) return;
    const dv = new DataView(buf);
    const n = dv.getUint32(4);
    conn.send({ t: 'screen.ack', n });
    const now = performance.now();
    const gap = lastFrameAt ? now - lastFrameAt : 0;
    if (gap > 1000) stalls++;
    lastFrameAt = now;
    // Das JPEG beginnt mit FF D8 – daran erkennen, ob der Kopf 20 oder (ältere PC-Version) 12 Bytes lang ist.
    const u8 = new Uint8Array(buf);
    const head = buf.byteLength > 21 && u8[20] === 0xFF && u8[21] === 0xD8 ? 20 : 12;
    const blob = new Blob([new Uint8Array(buf, head)], { type: 'image/jpeg' });
    samples.push({ at: now, gap, kb: blob.size / 1024, pcMs: dv.getUint16(10) });
    if (head === 20) quality = { w: dv.getUint16(12), h: dv.getUint16(14), q: dv.getUint8(16), level: dv.getUint8(17), ack: dv.getUint16(18) };
    show({ blob, idx: dv.getUint8(8), count: dv.getUint8(9) });
  });
  conn.on('screen.err', () => setMsg('Der Bildschirm ist gerade gesperrt oder geschützt (z. B. Sperrbildschirm oder Windows-Sicherheitsabfrage).'));

  // --- Im WLAN: Bild für Bild abholen (dort schnell genug und einfach). ---
  async function loop() {
    if (running) return;
    running = true;
    try {
      while (active() && !conn.tunneled) {
        const t0 = performance.now();
        try {
          const dpr = Math.min(window.devicePixelRatio || 1, 2);
          const w = Math.round(Math.min(2560, Math.max(160, view.clientWidth * dpr)));
          const h = Math.round(Math.min(2560, Math.max(120, view.clientHeight * dpr)));
          const res = await conn.apiFetch(`api/screen/frame?t=${token()}&w=${w}&h=${h}&z=${prefs.zoom}&q=60`, { cache: 'no-store' });
          if (res.status === 401) { setMsg('Nicht angemeldet.'); break; }
          if (!res.ok) {
            setMsg('Der Bildschirm ist gerade gesperrt oder geschützt (z. B. Sperrbildschirm oder Windows-Sicherheitsabfrage).');
            await sleep(1000);
            continue;
          }
          const idx = +(res.headers.get('X-Screen-Index') ?? 0);
          const count = +(res.headers.get('X-Screen-Count') ?? 1);
          await show({ blob: await res.blob(), idx, count });
        } catch {
          await sleep(800); // Verbindung kurz weg → gleich wieder versuchen
        }
        const wait = 1000 / MAX_FPS - (performance.now() - t0);
        if (wait > 0) await sleep(wait);
      }
    } finally {
      running = false;
    }
  }

  const kick = () => {
    render();
    syncStream();
    if (active() && !conn.tunneled) loop();
  };
  window.addEventListener('resize', () => setTimeout(kick, 300));

  toggle.addEventListener('click', () => {
    prefs.on = !prefs.on;
    save();
    if (prefs.on) conn.send({ t: 'screen.list' });
    kick();
  });
  const nextZoom = () => {
    prefs.zoom = prefs.zoom >= 4 ? 1 : prefs.zoom + 1;
    save();
    kick();
  };
  zoomBtn.addEventListener('click', nextZoom);

  // --- Vollbild: Live-Bild über den ganzen Bildschirm (am besten quer halten). ---
  // iPhone: Die Home-Bildschirm-App hat ohnehin keine Safari-Leisten → alles außer dem Bild wird ausgeblendet.
  // iPad/andere Browser: zusätzlich echtes Vollbild über die Fullscreen-API (falls erlaubt).
  function wake() {
    fullBar.classList.remove('faded');
    clearTimeout(fadeTimer);
    fadeTimer = setTimeout(() => fullBar.classList.add('faded'), 3000);
  }
  function setFull(on) {
    if (full === on) return;
    full = on;
    document.body.classList.toggle('screen-full', on);
    fullBar.hidden = !on;
    const root = document.documentElement;
    try {
      if (on) {
        const req = root.requestFullscreen || root.webkitRequestFullscreen;
        if (req) { const p = req.call(root); if (p && p.catch) p.catch(() => { }); }
      } else if (document.fullscreenElement || document.webkitFullscreenElement) {
        const exit = document.exitFullscreen || document.webkitExitFullscreen;
        if (exit) { const p = exit.call(document); if (p && p.catch) p.catch(() => { }); }
      }
    } catch { }
    if (on) wake(); else clearTimeout(fadeTimer);
    setTimeout(kick, 300);   // neue Bildgröße beim PC anfordern
  }
  fullBtn.addEventListener('click', () => setFull(true));
  fullExit.addEventListener('click', () => setFull(false));
  fullZoom.addEventListener('click', () => { nextZoom(); wake(); });
  fullBar.addEventListener('touchstart', wake, { passive: true });
  // Leiste nach 3 s abblenden; Berühren der Fläche holt sie kurz zurück.
  $('#pad').addEventListener('touchstart', () => { if (full) wake(); }, { passive: true });
  const fsChange = () => { if (full && !(document.fullscreenElement || document.webkitFullscreenElement) && fsWasOn) setFull(false); fsWasOn = !!(document.fullscreenElement || document.webkitFullscreenElement); };
  let fsWasOn = false;
  document.addEventListener('fullscreenchange', fsChange);
  document.addEventListener('webkitfullscreenchange', fsChange);

  // Starten/stoppen, wenn der Reiter gewechselt wird, die App in den Hintergrund geht oder die Verbindung kommt.
  new MutationObserver(kick).observe(panel, { attributes: true, attributeFilter: ['hidden'] });
  document.addEventListener('visibilitychange', kick);
  conn.addEventListener('state', (e) => {
    if (e.detail.state !== 'online') { streamKey = ''; videoFailed = false; video.hidden = true; view.classList.remove('video-on'); } // neue Verbindung = neuer Strom
    if (e.detail.state === 'online' && prefs.on) conn.send({ t: 'screen.list' });
    kick();
  });

  setMsg('');
  render();
}
