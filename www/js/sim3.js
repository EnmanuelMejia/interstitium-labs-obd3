'use strict';
/*
 * SIMULATED ELM327 + vehicle for the OBD-III Monitor demo.
 * Same transport interface as the real link. The demo story: the vehicle
 * connects healthy (MIL off, no codes) with several readiness monitors not
 * yet run; monitors complete one by one as the "drive" progresses; at ~40 s
 * a cylinder-1 misfire sets P0301, the MIL lights and a freeze frame is
 * stored — the event the Monitor exists to catch. Clearing codes (Mode 04)
 * resets readiness to incomplete, exactly like a real car. Always labelled
 * SIMULATION in the UI; never presented as vehicle data.
 */
class Sim3Transport {
  constructor() {
    this.kind = 'sim';
    this.name = 'SIMULATED ELM327 v1.5';
    this.address = 'SIM-00-00-03';
    this._data = null; this._close = null;
    this._buf = '';
    this._t0 = Date.now();
    this._faultAt = 40;          // seconds after connect when the misfire sets
    this._faultSet = false;
    this._clearedAt = null;
    this._refaultAt = null;
  }
  setDataHandler(fn) { this._data = fn; }
  setCloseHandler(fn) { this._close = fn; }
  async open() {}
  async close() { if (this._close) this._close(); }

  async write(str) {
    this._buf += str;
    if (!this._buf.includes('\r')) return;
    const cmd = this._buf.replace(/[\r\n]/g, '').trim().toUpperCase();
    this._buf = '';
    setTimeout(() => this._respond(cmd), 40 + Math.random() * 150);
  }

  _emit(text) {
    if (!this._data) return;
    let i = 0;
    const step = () => {
      if (i >= text.length) return;
      const chunk = text.slice(i, i + 7);
      i += chunk.length;
      this._data(chunk);
      if (i < text.length) setTimeout(step, 6);
    };
    step();
  }

  _hex(n, w) { return Math.round(n).toString(16).toUpperCase().padStart(w, '0'); }
  _elapsed() { return (Date.now() - this._t0) / 1000; }

  _updateFault() {
    const t = this._elapsed();
    if (!this._faultSet && t >= this._faultAt) this._faultSet = true;
    if (this._faultSet && this._refaultAt !== null && t < this._refaultAt) this._faultSet = false;
    if (this._refaultAt !== null && t >= this._refaultAt) this._faultSet = true;
  }

  /* Monitor completion schedule (seconds of driving). Order matches the
   * readiness bit order: catalyst, heated cat, evap, secondary air, A/C
   * (unsupported), O2 sensor, O2 heater, EGR. */
  _monitorState() {
    this._updateFault();
    const t = this._elapsed();
    const sinceClearBase = this._clearedAt !== null ? (t - this._clearedAt) : null;
    const sched = [95, 130, 160, 30, -1, 60, 20, 110];
    const supported = [1, 1, 1, 1, 0, 1, 1, 1];
    // "Since cleared" state: some monitors were already complete at connect
    // (from earlier trips) unless a clear happened during this session.
    const preCompleted = [0, 0, 0, 1, 0, 1, 1, 0];
    const completeSince = supported.map((sup, i) => {
      if (!sup) return 0;
      if (sinceClearBase !== null) return (sinceClearBase * 1 >= sched[i] && sched[i] > 0) ? 1 : 0;
      return (preCompleted[i] || (sched[i] > 0 && t >= sched[i])) ? 1 : 0;
    });
    const completeCycle = supported.map((sup, i) => (sup && sched[i] > 0 && t >= sched[i] * 0.8) ? 1 : 0);
    const pack = (complete) => {
      let C = 0, D = 0;
      for (let i = 0; i < 8; i++) {
        if (supported[i]) {
          C |= (1 << i);
          if (!complete[i]) D |= (1 << i);
        }
      }
      return [C, D];
    };
    const A = (this._faultSet ? 0x80 : 0x00) | (this._faultSet ? 1 : 0);
    const B = 0x07; // continuous supported, all complete, spark naming
    const [Cs, Ds] = pack(completeSince);
    const [Cc, Dc] = pack(completeCycle);
    return { since: [A, B, Cs, Ds], cycle: [A, B, Cc, Dc] };
  }

  _vehicle() {
    const t = this._elapsed();
    const throttle = Math.max(0, Math.min(78, 16 + 13 * Math.sin(t / 7.3) + 5 * Math.sin(t / 2.1)));
    const speed = Math.max(0, 34 + 31 * Math.sin(t / 17) - 6);
    const rpm = Math.round(Math.max(760, Math.min(4300, 790 + speed * 33 + throttle * 7 + 22 * Math.sin(t / 1.7))));
    const warm = Math.min(1, t / 170);
    const coolant = Math.round(21 + (90 - 21) * warm + Math.sin(t / 23));
    const load = Math.round(Math.max(12, Math.min(94, 18 + throttle * 0.7 + speed * 0.18)));
    const voltage = 14.1 + 0.25 * Math.sin(t / 5.5);
    return { t, throttle, speed, rpm, coolant, load, voltage };
  }

  _pidBytes(pid) {
    const v = this._vehicle();
    switch (pid) {
      case 0x04: return [Math.round(v.load * 255 / 100)];
      case 0x05: return [v.coolant + 40];
      case 0x0C: { const r = v.rpm * 4; return [Math.floor(r / 256), r % 256]; }
      case 0x0D: return [Math.round(v.speed)];
      case 0x11: return [Math.round(v.throttle * 255 / 100)];
      case 0x2F: return [Math.round(64 * 255 / 100)];
      case 0x42: { const mv = Math.round(v.voltage * 1000); return [Math.floor(mv / 256), mv % 256]; }
      default: return null;
    }
  }

  _respond(cmd) {
    const H = (n, w) => this._hex(n, w);
    const out = (s) => this._emit(s + '\r>');
    this._updateFault();
    if (cmd === '') { this._emit('>'); return; }
    if (cmd.startsWith('AT')) {
      const at = cmd.slice(2);
      if (at === 'Z') { setTimeout(() => this._emit('\rELM327 v1.5\r\r>'), 420); return; }
      if (at === 'I' || at === '@1') { out('\rELM327 v1.5 (SIMULATED)'); return; }
      if (at === 'RV') { out('\r' + this._vehicle().voltage.toFixed(1) + 'V'); return; }
      if (at === 'DPN') { out('\rA6'); return; }
      if (at === 'DP') { out('\rAUTO, CAN (11 bit ID, 500 kbaud)'); return; }
      if (/^(E0|E1|L0|L1|S0|S1|H0|H1|SP0|SP6|AT1|AT2|ST|D|RD|WS|PC|CV|PP|IGN|V)/.test(at) || at.length <= 3) { out('\rOK'); return; }
      out('\r?'); return;
    }
    if (!/^[0-9A-F]+$/.test(cmd) || cmd.length % 2 !== 0) { out('\r?'); return; }
    const mode = cmd.slice(0, 2);
    if (mode === '01' || mode === '02') {
      const pid = parseInt(cmd.slice(2, 4), 16);
      if (mode === '01') {
        if (pid === 0x00) { out('\r41 00 9F BF 80 03'); return; }
        if (pid === 0x20) { out('\r41 20 80 02 20 01'); return; }
        if (pid === 0x40) { out('\r41 40 C4 00 00 14'); return; }
        if (pid === 0x01) { const b = this._monitorState().since; out('\r41 01 ' + b.map(x => H(x, 2)).join(' ')); return; }
        if (pid === 0x41) { const b = this._monitorState().cycle; out('\r41 41 ' + b.map(x => H(x, 2)).join(' ')); return; }
        const b = this._pidBytes(pid);
        if (!b) { out('\rNO DATA'); return; }
        out('\r41 ' + H(pid, 2) + ' ' + b.map(x => H(x, 2)).join(' '));
        return;
      }
      if (pid === 0x02) { out(this._faultSet ? '\r42 02 00 03 01' : '\rNO DATA'); return; }
      const b = this._pidBytes(pid);
      if (!b || !this._faultSet) { out('\rNO DATA'); return; }
      out('\r42 ' + H(pid, 2) + ' ' + b.map(x => H(x, 2)).join(' '));
      return;
    }
    if (mode === '03') { out(this._faultSet ? '\r43 03 01 00 00 00 00' : '\r43 00 00 00 00 00 00'); return; }
    if (mode === '07') { out('\r47 00 00 00 00 00 00'); return; }
    if (mode === '04') {
      if (this._faultSet) {
        this._faultSet = false;
        this._clearedAt = this._elapsed();
        this._refaultAt = this._clearedAt + 150;
      }
      out('\r44'); return;
    }
    if (mode === '09') {
      const pid = parseInt(cmd.slice(2, 4), 16);
      if (pid === 0x02) {
        const vin = 'SIMVIN00000000002';
        const bytes = Array.from(vin).map(c => H(c.charCodeAt(0), 2));
        const lines = [];
        for (let i = 0; i < bytes.length; i += 6) lines.push('49 02 ' + H(lines.length + 1, 2) + ' ' + bytes.slice(i, i + 6).join(' '));
        out('\r' + lines.join('\r'));
        return;
      }
      out('\rNO DATA'); return;
    }
    out('\rNO DATA');
  }
}
window.Sim3Transport = Sim3Transport;
