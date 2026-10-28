'use strict';
/* IL OBD-III Monitor — controller.
 * The OBD-III concept layered on the standard OBD-II link: continuous
 * monitoring, instant fault-event capture with freeze frame + context,
 * I/M readiness with a pre-inspection verdict, and share-sheet reporting.
 * Everything unlocked, every make, simulation always labelled. */
(function () {
  const Cap = window.Capacitor || null;
  const ElmBridge = Cap && Cap.registerPlugin ? Cap.registerPlugin('ElmBridge') : null;
  const SharePlugin = Cap && Cap.registerPlugin ? Cap.registerPlugin('Share') : null;
  const OWNER_EMAIL = 'mejiaenmanueld@gmail.com';

  const $ = (id) => document.getElementById(id);
  const state = {
    elm: null, connected: false, isSim: false,
    devices: new Map(), watching: false,
    knownCodes: null, lastMil: null, lastSince: null, lastCycle: null,
    vin: null, watchStartedAt: null, sweep: 0,
  };

  const EV_KEY = 'obd3-fault-events';
  function loadEvents() { try { return JSON.parse(localStorage.getItem(EV_KEY) || '[]'); } catch (e) { return []; } }
  function saveEvent(ev) {
    const all = loadEvents(); all.unshift(ev);
    localStorage.setItem(EV_KEY, JSON.stringify(all.slice(0, 100)));
    renderEvents();
  }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms || 3000);
  }

  document.querySelectorAll('.tab').forEach(tab => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
      document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
      tab.classList.add('active');
      $('view-' + tab.dataset.view).classList.add('active');
    });
  });

  /* ---------------- connection (same pattern as the Scanner) ---------------- */
  function setConnUI() {
    const pill = $('conn-pill');
    if (state.connected && state.isSim) { pill.textContent = 'SIMULATION'; pill.className = 'pill pill-sim'; }
    else if (state.connected) { pill.textContent = 'Connected'; pill.className = 'pill pill-on'; }
    else { pill.textContent = 'Disconnected'; pill.className = 'pill pill-off'; }
    $('sim-banner').classList.toggle('hidden', !(state.connected && state.isSim));
    $('btn-disconnect').classList.toggle('hidden', !state.connected);
    $('btn-watch').disabled = !state.connected;
    $('btn-ready-refresh').disabled = !state.connected;
  }
  function protoStatus(msg, isErr) {
    const el = $('proto-status'); el.textContent = msg || ''; el.classList.toggle('err', !!isErr);
  }
  function renderDevices() {
    const list = $('device-list');
    const devs = Array.from(state.devices.values());
    if (!devs.length) {
      list.innerHTML = '<div class="empty">No devices yet. Pair your ELM327 adapter in Android Bluetooth settings first, then scan.</div>';
      return;
    }
    list.innerHTML = '';
    devs.forEach(d => {
      const isElm = /obd|elm|v-?link|vgate|torque|scan|viecar|konnwei|bafx|lelink/i.test(d.name || '');
      const btn = document.createElement('button');
      btn.className = 'device';
      btn.innerHTML = '<span><span class="d-name">' + esc(d.name || 'Unknown device') + '</span><br>' +
        '<span class="d-meta">' + esc(d.address) + ' · ' + esc((d.transport || 'spp').toUpperCase()) +
        (d.paired ? ' · paired' : ' · found') + '</span></span>' +
        '<span class="d-tag' + (isElm ? ' elm' : '') + '">' + (isElm ? 'ELM327?' : 'Bluetooth') + '</span>';
      btn.addEventListener('click', () => connectToDevice(d));
      list.appendChild(btn);
    });
  }
  async function refreshBtState() {
    if (!ElmBridge) { $('bt-state').textContent = 'Native Bluetooth bridge unavailable in this context — demo mode still works.'; return; }
    try {
      const r = await ElmBridge.isEnabled();
      $('bt-state').textContent = r.enabled ? 'Bluetooth is ON' : 'Bluetooth is OFF — turn it on, then Refresh';
    } catch (e) { $('bt-state').textContent = 'Bluetooth state unknown'; }
  }
  async function ensurePermissions() {
    if (!ElmBridge) return false;
    try {
      let p = await ElmBridge.checkPermissions();
      if (p.bluetoothConnect !== 'granted' || p.bluetoothScan !== 'granted') p = await ElmBridge.requestPermissions();
      return p.bluetoothConnect === 'granted';
    } catch (e) { return false; }
  }
  async function loadPaired() {
    if (!ElmBridge) return;
    if (!(await ensurePermissions())) { toast('Bluetooth permission is needed to list adapters'); return; }
    try {
      const r = await ElmBridge.getPairedDevices();
      (r.devices || []).forEach(d => state.devices.set(d.address, Object.assign({}, d, { paired: true })));
      renderDevices();
    } catch (e) { toast('Could not list paired devices: ' + (e.message || e)); }
  }
  let scanListener = null;
  async function scan() {
    if (!ElmBridge) { toast('Bluetooth bridge unavailable here — try the demo'); return; }
    if (!(await ensurePermissions())) { toast('Bluetooth permission is needed to scan'); return; }
    await loadPaired();
    try {
      if (scanListener) { try { await scanListener.remove(); } catch (e) {} }
      scanListener = await ElmBridge.addListener('deviceFound', (d) => {
        const prev = state.devices.get(d.address) || {};
        state.devices.set(d.address, Object.assign({}, prev, d));
        renderDevices();
      });
      await ElmBridge.startScan();
      toast('Scanning for 12 s… tap your adapter when it appears');
      setTimeout(async () => { try { await ElmBridge.stopScan(); } catch (e) {} }, 12000);
    } catch (e) { toast('Scan failed: ' + (e.message || e)); }
  }

  async function connectWith(transport, label) {
    protoStatus('Connecting to ' + label + ' …');
    const elm = new window.Elm327(transport);
    const info = await elm.init();
    state.elm = elm; state.connected = true;
    state.knownCodes = null; state.lastMil = null;
    protoStatus('Connected · ' + info.adapterVersion + ' · ' + (info.protocolName || '') + (state.isSim ? ' · SIMULATION' : ''));
    // Baseline: read current codes + readiness once, then start the watch.
    try {
      const codes = await elm.readDtcs('03');
      state.knownCodes = new Set(codes);
      if (codes.length) {
        saveEvent({ ts: new Date().toISOString(), kind: 'baseline', codes, note: 'Already stored when monitoring connected', sim: state.isSim });
      }
      state.vin = await elm.readVin().catch(() => null);
      await refreshReadiness();
    } catch (e) { /* watch loop will keep trying */ }
    startWatch();
    setConnUI();
    updateWatchUI();
    buildReport();
  }

  async function connectToDevice(d) {
    if (state.connected) await disconnect();
    try {
      state.isSim = false;
      await connectWith(new window.NativeTransport(ElmBridge, d), d.name || d.address);
      localStorage.setItem('obd3-last-adapter', JSON.stringify({ name: d.name, address: d.address, transport: d.transport || 'spp' }));
      toast('Connected — monitoring is live');
    } catch (e) {
      protoStatus('Connection failed: ' + (e.message || e) + (e.code ? ' [' + e.code + ']' : ''), true);
      state.elm = null; state.connected = false; setConnUI();
    }
    updateReconnectCard();
  }

  async function startDemo() {
    if (state.connected) await disconnect();
    try {
      state.isSim = true;
      await connectWith(new window.Sim3Transport(), 'SIMULATED adapter');
      protoStatus('SIMULATION running — the demo vehicle sets a misfire code at ~40 s. Watch the Watch tab catch it live.');
      toast('SIMULATION demo — monitoring is live');
    } catch (e) {
      protoStatus('Demo failed: ' + (e.message || e), true);
      state.connected = false; state.isSim = false; setConnUI();
    }
  }

  async function disconnect() {
    stopWatch();
    if (state.elm) { try { await state.elm.disconnect(); } catch (e) {} }
    state.elm = null; state.connected = false; state.isSim = false;
    protoStatus('Disconnected');
    setConnUI(); updateWatchUI();
  }

  function updateReconnectCard() {
    let last = null;
    try { last = JSON.parse(localStorage.getItem('obd3-last-adapter') || 'null'); } catch (e) {}
    if (last && !state.connected) {
      $('last-adapter').classList.remove('hidden');
      $('last-adapter-text').textContent = 'Last adapter: ' + (last.name || last.address);
      $('btn-reconnect').onclick = () => connectToDevice(last);
    } else $('last-adapter').classList.add('hidden');
  }

  /* ---------------- the continuous watch ---------------- */
  function updateWatchUI() {
    $('watch-state').textContent = state.watching
      ? ('Watching since ' + new Date(state.watchStartedAt).toLocaleTimeString() + (state.isSim ? ' · SIMULATION' : ''))
      : (state.connected ? 'Connected — watch paused' : 'Not watching');
    $('btn-watch').textContent = state.watching ? 'Pause watch' : 'Start watch';
    $('w-events').textContent = loadEvents().length + ' events';
  }

  async function snapshot() {
    const snap = {};
    for (const pid of [0x0C, 0x0D, 0x05, 0x04]) {
      try {
        const r = await state.elm.readPid(pid);
        if (r) snap[r.name] = Math.round(r.value * 10) / 10;
      } catch (e) {}
    }
    return snap;
  }

  async function watchSweep() {
    if (!state.elm || !state.connected) return;
    state.sweep++;
    let since = null;
    try {
      const bytes = await state.elm._requestBytes('01', 0x01);
      since = window.obdDecodeReadiness(bytes);
    } catch (e) { /* transient */ }
    if (since) {
      state.lastSince = since;
      $('w-mil').textContent = since.mil ? 'ON' : 'Off';
      $('w-count').textContent = String(since.dtcCount);
      try {
        const cyc = await state.elm._requestBytes('01', 0x41);
        state.lastCycle = window.obdDecodeReadiness(cyc);
      } catch (e) {}
      renderReadiness();
    }
    // Poll stored codes regularly, and immediately if the DTC count moved.
    const countMoved = since && state.knownCodes !== null && since.dtcCount !== state.knownCodes.size;
    if (state.sweep % 5 === 1 || countMoved) {
      try {
        const codes = await state.elm.readDtcs('03');
        const prev = state.knownCodes;
        state.knownCodes = new Set(codes);
        if (prev !== null) {
          const fresh = codes.filter(c => !prev.has(c));
          if (fresh.length) await captureFaultEvent(fresh, codes, since);
          const cleared = Array.from(prev).filter(c => !state.knownCodes.has(c));
          if (cleared.length && !fresh.length) {
            saveEvent({ ts: new Date().toISOString(), kind: 'cleared', codes: cleared, note: 'Code(s) no longer reported (cleared or self-healed)', sim: state.isSim });
            toast('Code cleared: ' + cleared.join(', '));
          }
        }
        if (since) renderReadiness();
      } catch (e) { /* transient */ }
    }
  }

  async function captureFaultEvent(fresh, allCodes, since) {
    let ff = null;
    try { ff = await state.elm.freezeFrame(); } catch (e) {}
    const snap = await snapshot();
    saveEvent({
      ts: new Date().toISOString(), kind: 'fault', codes: fresh, allCodes,
      mil: since ? since.mil : null, freeze: ff, snapshot: snap, sim: state.isSim,
    });
    toast('FAULT captured: ' + fresh.join(', ') + ' — see Watch tab', 4500);
    buildReport();
  }

  async function watchLoop() {
    while (state.watching) {
      await watchSweep();
      await new Promise(r => setTimeout(r, 1200));
    }
  }
  function startWatch() {
    if (!state.connected || state.watching) return;
    state.watching = true;
    state.watchStartedAt = Date.now();
    updateWatchUI();
    watchLoop();
  }
  function stopWatch() { state.watching = false; updateWatchUI(); }

  /* ---------------- readiness ---------------- */
  function monitorRows(decoded) {
    if (!decoded) return '<div class="empty">No data yet.</div>';
    return decoded.monitors.map(m => {
      const stateTxt = !m.supported ? 'Not supported' : (m.complete ? 'Complete' : 'Incomplete');
      const cls = !m.supported ? 'dim' : (m.complete ? 'ok' : 'warn');
      return '<div class="pid-row"><span>' + esc(m.name) + (m.continuous ? ' · continuous' : '') +
        '</span><b class="' + cls + '">' + stateTxt + '</b></div>';
    }).join('');
  }
  function renderReadiness() {
    const since = state.lastSince, cycle = state.lastCycle;
    $('monitors-since').innerHTML = monitorRows(since);
    $('monitors-cycle').innerHTML = monitorRows(cycle);
    if (since) {
      const codes = state.knownCodes ? Array.from(state.knownCodes) : [];
      const v = window.obdVerdict(since, codes);
      $('verdict-text').textContent = v.headline;
      $('verdict-box').dataset.status = v.status;
      $('score').textContent = v.score + ' / 100';
      $('score-note').textContent = v.incomplete.length
        ? 'Unset monitors: ' + v.incomplete.map(m => m.name).join(', ') + '. Informational only — the station computer decides.'
        : 'All supported monitors have run. Informational only — the station computer decides.';
    }
  }
  async function refreshReadiness() {
    if (!state.elm) return;
    try {
      const b1 = await state.elm._requestBytes('01', 0x01);
      state.lastSince = window.obdDecodeReadiness(b1);
      const b2 = await state.elm._requestBytes('01', 0x41);
      state.lastCycle = window.obdDecodeReadiness(b2);
      const codes = await state.elm.readDtcs('03');
      state.knownCodes = new Set(codes);
      $('w-mil').textContent = state.lastSince.mil ? 'ON' : 'Off';
      $('w-count').textContent = String(state.lastSince.dtcCount);
      renderReadiness();
      buildReport();
    } catch (e) { toast('Readiness read failed: ' + (e.message || e)); }
  }

  /* ---------------- events + report ---------------- */
  function renderEvents() {
    const el = $('event-list');
    const events = loadEvents();
    $('w-events').textContent = events.length + ' events';
    if (!events.length) {
      el.innerHTML = '<div class="empty">No fault events captured yet in this app. Events stay on this device and feed the Report tab.</div>';
      return;
    }
    el.innerHTML = events.map(ev => {
      const codes = (ev.codes || []).map(c =>
        '<div class="c-desc"><strong>' + esc(c) + '</strong> — ' + esc(window.obdDtcDescription(c)) + '</div>').join('');
      let ctx = '';
      if (ev.snapshot && Object.keys(ev.snapshot).length) {
        ctx = '<div class="c-desc">Context: ' + Object.keys(ev.snapshot).map(k => esc(k) + ' ' + esc(String(ev.snapshot[k]))).join(' · ') + '</div>';
      }
      if (ev.freeze && ev.freeze.trigger) ctx += '<div class="c-desc">Freeze frame trigger: ' + esc(ev.freeze.trigger) + '</div>';
      return '<div class="code-card"><span class="c-code">' + esc(new Date(ev.ts).toLocaleString()) + '</span>' +
        '<span class="c-kind">' + esc(ev.kind) + (ev.sim ? ' · SIMULATION' : '') + '</span>' + codes +
        (ev.note ? '<div class="c-desc">' + esc(ev.note) + '</div>' : '') + ctx + '</div>';
    }).join('');
  }

  function buildReport() {
    const since = state.lastSince;
    const events = loadEvents();
    const codes = state.knownCodes ? Array.from(state.knownCodes) : [];
    const lines = [];
    lines.push('IL OBD-III MONITOR — VEHICLE FAULT REPORT');
    lines.push('Prepared for: ' + OWNER_EMAIL);
    lines.push('Generated: ' + new Date().toLocaleString());
    lines.push('Source: ' + (state.connected ? (state.isSim ? 'SIMULATED adapter (not a real vehicle)' : 'ELM327 adapter, live vehicle link') : 'not connected'));
    lines.push('VIN: ' + (state.vin || 'not read'));
    if (since) {
      lines.push('MIL (check engine): ' + (since.mil ? 'ON' : 'off') + ' · Stored confirmed codes: ' + since.dtcCount);
      const v = window.obdVerdict(since, codes);
      lines.push('Pre-inspection verdict (informational): ' + v.headline);
      lines.push('Emissions self-check score: ' + v.score + '/100');
      lines.push('Readiness — incomplete monitors: ' + (v.incomplete.map(m => m.name).join(', ') || 'none'));
    }
    lines.push('');
    lines.push('Current stored codes:');
    if (!codes.length) lines.push('  (none)');
    codes.forEach(c => lines.push('  ' + c + ' — ' + window.obdDtcDescription(c)));
    lines.push('');
    lines.push('Captured fault events (' + events.length + '):');
    events.forEach(ev => {
      lines.push('  [' + ev.ts + '] ' + ev.kind.toUpperCase() + (ev.sim ? ' (SIMULATION)' : '') + ': ' + (ev.codes || []).join(', '));
      if (ev.snapshot && Object.keys(ev.snapshot).length) lines.push('    Context: ' + Object.keys(ev.snapshot).map(k => k + ' ' + ev.snapshot[k]).join(' · '));
      if (ev.freeze && ev.freeze.trigger) lines.push('    Freeze frame trigger: ' + ev.freeze.trigger);
      if (ev.note) lines.push('    ' + ev.note);
    });
    lines.push('');
    lines.push('— Generated by IL OBD-III Monitor (Interstitium Labs). OBD-III monitoring/reporting concept on the standard OBD-II link; descriptions from the built-in SAE generic subset.');
    $('report-body').textContent = lines.join('\n');
    return lines.join('\n');
  }

  async function shareReport() {
    const text = buildReport();
    if (SharePlugin) {
      try { await SharePlugin.share({ title: 'OBD-III vehicle fault report', subject: 'OBD-III vehicle fault report — ' + new Date().toLocaleDateString(), text }); return; }
      catch (e) { return; }
    }
    try {
      const blob = new Blob([text], { type: 'text/plain' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = 'obd3-report.txt'; a.click();
    } catch (e) { toast('Share unavailable here'); }
  }

  /* ---------------- wire up ---------------- */
  $('btn-bt-refresh').addEventListener('click', async () => { await refreshBtState(); await loadPaired(); });
  $('btn-scan').addEventListener('click', scan);
  $('btn-disconnect').addEventListener('click', disconnect);
  $('btn-demo').addEventListener('click', startDemo);
  $('btn-watch').addEventListener('click', () => { state.watching ? stopWatch() : startWatch(); });
  $('btn-ready-refresh').addEventListener('click', refreshReadiness);
  $('btn-report-share').addEventListener('click', shareReport);
  $('btn-report-refresh').addEventListener('click', () => { buildReport(); toast('Report rebuilt'); });

  setConnUI(); renderEvents(); updateWatchUI(); updateReconnectCard();
  refreshBtState(); loadPaired();
})();
