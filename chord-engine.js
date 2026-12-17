/* Piano chord detection engine (no dependencies).
   Multi-resolution FFT (CQT-like), harmonic suppression, bass detection,
   onset-gated decisions with new-note emphasis, template matching. */
(function (root) {
  'use strict';

  const PC_NAMES = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'];
  const NOTE_NAMES = PC_NAMES;

  const MODES = {
    quick:    { win: [0.04, 0.07, 0.12], supp: 1.0, hold: 1, ema: 0, bassMin: 48, bassForName: false, set: 'quick',    settle: 0.05, topN: 1 },
    standard: { win: [0.05, 0.10, 0.20], supp: 0.8, hold: 2, ema: 0.3, bassMin: 36, bassForName: true,  set: 'standard', settle: 0.08, topN: 1 },
    precise:  { win: [0.08, 0.17, 0.35], supp: 0.5, hold: 3, ema: 0.6, bassMin: 33, bassForName: true,  set: 'precise',  settle: 0.14, topN: 3 }
  };

  const CHORDS_QUICK = [
    ['', [0, 4, 7]], ['m', [0, 3, 7]], ['dim', [0, 3, 6]], ['aug', [0, 4, 8]],
    ['7', [0, 4, 7, 10]], ['M7', [0, 4, 7, 11]], ['m7', [0, 3, 7, 10]]
  ];
  const CHORDS_STANDARD = CHORDS_QUICK.concat([
    ['m7(♭5)', [0, 3, 6, 10]], ['dim7', [0, 3, 6, 9]], ['mM7', [0, 3, 7, 11]],
    ['sus4', [0, 5, 7]], ['7sus4', [0, 5, 7, 10]], ['add9', [0, 2, 4, 7]]
  ]);
  const CHORDS_PRECISE = CHORDS_STANDARD.concat([
    ['6', [0, 4, 7, 9]], ['m6', [0, 3, 7, 9]], ['sus2', [0, 2, 7]], ['6/9', [0, 2, 4, 7, 9]],
    ['9', [0, 2, 4, 7, 10]], ['M9', [0, 2, 4, 7, 11]], ['m9', [0, 2, 3, 7, 10]],
    ['7(♭9)', [0, 1, 4, 7, 10]], ['7(♯9)', [0, 3, 4, 7, 10]], ['7(♯11)', [0, 4, 6, 7, 10]],
    ['7(♭13)', [0, 4, 7, 8, 10]], ['13', [0, 2, 4, 7, 9, 10]], ['m11', [0, 2, 3, 5, 7, 10]]
  ]);
  const CHORD_SETS = { quick: CHORDS_QUICK, standard: CHORDS_STANDARD, precise: CHORDS_PRECISE };

  function buildTemplates(list) {
    const out = [];
    for (const [suffix, ivs] of list) {
      for (let r = 0; r < 12; r++) {
        const v = new Float64Array(12);
        ivs.forEach((iv, i) => {
          const w = iv === 0 ? 1.0 : (iv === 7 && i === 2 ? 0.8 : 1.0);
          v[(r + iv) % 12] = w;
        });
        let n = 0; for (let k = 0; k < 12; k++) n += v[k] * v[k];
        n = Math.sqrt(n);
        for (let k = 0; k < 12; k++) v[k] /= n;
        out.push({ root: r, suffix, size: ivs.length, pcs: ivs.map(iv => (r + iv) % 12), v });
      }
    }
    return out;
  }

  /* ---------- FFT ---------- */
  const fftCache = new Map();
  function getFFT(n) {
    let c = fftCache.get(n);
    if (c) return c;
    const rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0, x = i;
      for (let b = 0; b < bits; b++) { r = (r << 1) | (x & 1); x >>= 1; }
      rev[i] = r;
    }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = -Math.sin(2 * Math.PI * i / n); }
    c = { n, rev, cos, sin, re: new Float64Array(n), im: new Float64Array(n) };
    fftCache.set(n, c);
    return c;
  }
  function fftInPlace(c) {
    const { n, rev, cos, sin, re, im } = c;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const a = i + j, b = a + half;
          const tr = re[b] * cos[k] - im[b] * sin[k];
          const ti = re[b] * sin[k] + im[b] * cos[k];
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  }
  const hannCache = new Map();
  function getHann(N) {
    let h = hannCache.get(N);
    if (!h) {
      h = new Float64Array(N);
      for (let i = 0; i < N; i++) h[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
      hannCache.set(N, h);
    }
    return h;
  }
  /* Magnitude spectrum of the last N samples; amplitude-normalised so a sine of amplitude A peaks at ~A. */
  function spectrum(buf, N) {
    let size = Math.pow(2, Math.ceil(Math.log2(N)));
    if (size < 8192) size *= 2;
    const c = getFFT(size), h = getHann(N);
    const off = buf.length - N;
    c.re.fill(0); c.im.fill(0);
    for (let i = 0; i < N; i++) c.re[i] = buf[off + i] * h[i];
    fftInPlace(c);
    const mag = new Float32Array(size / 2);
    const norm = 4 / N; // 2 / (sum of hann ≈ N/2)
    for (let i = 0; i < size / 2; i++) mag[i] = Math.hypot(c.re[i], c.im[i]) * norm;
    return { mag, size, N };
  }
  function peakAt(spec, sr, f, cents) {
    const binHz = sr / spec.size;
    const lo = Math.max(1, Math.floor(f * Math.pow(2, -cents / 1200) / binHz));
    const hi = Math.min(spec.mag.length - 1, Math.ceil(f * Math.pow(2, cents / 1200) / binHz));
    let m = 0;
    for (let k = lo; k <= hi; k++) if (spec.mag[k] > m) m = spec.mag[k];
    return m;
  }

  const midiFreq = m => 440 * Math.pow(2, (m - 69) / 12);
  const toDb = x => 20 * Math.log10(x + 1e-12);

  const HARM_OFF = [12, 19, 24, 28, 31];
  const HARM_RATIO = [0.7, 0.45, 0.35, 0.25, 0.2];

  class ChordEngine {
    constructor(opts) {
      opts = opts || {};
      this.gateDb = opts.gateDb != null ? opts.gateDb : -50;
      this.setMode(opts.mode || 'standard');
    }
    setMode(name) {
      this.modeName = MODES[name] ? name : 'standard';
      this.mode = MODES[this.modeName];
      this.templates = buildTemplates(CHORD_SETS[this.mode.set]);
      this.reset();
    }
    setGate(db) { this.gateDb = db; }
    reset() {
      this.prevFluxSpec = null;
      this.fluxMean = 0;
      this.prevRmsDb = -120;
      this.lastOnset = -10;
      this.eHist = [];
      this.base = null;
      this.pending = null; this.pendingCount = 0;
      this.shown = null;
      this.silentSince = null;
      this.chromaS = null;
      this.changedSinceOnset = false;
    }

    /* buf: Float32Array of the most recent samples (must cover the longest window). t: seconds. */
    process(buf, sr, t) {
      const M = this.mode;
      const Ns = M.win.map(w => Math.min(buf.length, Math.round(w * sr)));
      const specs = Ns.map(N => spectrum(buf, N));

      // level of the most recent short window
      let s = 0; const Nr = Ns[0];
      for (let i = buf.length - Nr; i < buf.length; i++) s += buf[i] * buf[i];
      const rmsDb = toDb(Math.sqrt(s / Nr));

      // ---- onset: spectral flux on the short window + level jump
      const sm = specs[0].mag, kMax = Math.min(sm.length, Math.floor(5000 / (sr / specs[0].size)));
      const cur = new Float32Array(kMax);
      let flux = 0;
      for (let k = 1; k < kMax; k++) {
        cur[k] = Math.log1p(1000 * sm[k]);
        if (this.prevFluxSpec) { const d = cur[k] - this.prevFluxSpec[k]; if (d > 0) flux += d; }
      }
      flux /= kMax;
      this.prevFluxSpec = cur;
      let onset = false;
      const loud = rmsDb > this.gateDb;
      if (loud && t - this.lastOnset > 0.08) {
        if ((flux > this.fluxMean * 2.0 + 0.02) || (rmsDb - this.prevRmsDb > 6)) onset = true;
      }
      this.fluxMean = this.fluxMean * 0.9 + flux * 0.1;
      this.prevRmsDb = rmsDb;

      // ---- per-note magnitudes, choosing the shortest window that resolves a semitone
      const Tlong = M.win[2];
      const noteMag = new Float64Array(110);
      const poor = new Uint8Array(110);
      for (let m = 21; m <= 108; m++) {
        const f = midiFreq(m), gap = f * 0.0595;
        let wi = 2;
        for (let i = 0; i < 3; i++) if (gap >= 1.5 / M.win[i]) { wi = i; break; }
        noteMag[m] = peakAt(specs[wi], sr, f, 20);
        poor[m] = gap < 2 / M.win[wi] ? 1 : 0;
      }
      let chromaLow = 108;
      for (let m = 21; m <= 108; m++) if (midiFreq(m) * 0.0595 >= 1.2 / Tlong) { chromaLow = m; break; }

      // neighbour leakage: soft subtraction, and poorly resolved notes must be local peaks
      const lin = new Float64Array(110);
      for (let m = 22; m < 108; m++) {
        const nb = Math.max(noteMag[m - 1], noteMag[m + 1]);
        lin[m] = (poor[m] && noteMag[m] < nb) ? 0 : Math.max(0, noteMag[m] - 0.25 * nb);
      }
      // harmonic suppression (ascending so a harmonic's own harmonics are not double-counted)
      for (let m = 21; m <= 108; m++) {
        if (lin[m] <= 0) continue;
        for (let h = 0; h < HARM_OFF.length; h++) {
          const j = m + HARM_OFF[h];
          if (j > 108) break;
          lin[j] = Math.max(0, lin[j] - M.supp * HARM_RATIO[h] * lin[m]);
        }
      }

      let maxDb = -120;
      for (let m = chromaLow; m <= 96; m++) { const d = toDb(lin[m]); if (d > maxDb) maxDb = d; }
      const thr = Math.max(this.gateDb - 6, maxDb - 30);
      const tau = Math.pow(10, thr / 20);

      // ---- bass: lowest note whose fundamental is a clear peak in the long window
      const B0 = M.bassMin, B1 = 64;
      const S = new Float64Array(B1 + 2);
      const P = new Float64Array(B1 + 2);
      const valid = new Uint8Array(B1 + 2);
      for (let m = B0 - 1; m <= B1 + 1; m++) {
        const f = midiFreq(m);
        const h1 = peakAt(specs[2], sr, f, 20);
        S[m] = h1;
        // harmonics 2 and 3 sit where the long window resolves semitones better than at the fundamental
        P[m] = h1 + peakAt(specs[2], sr, 2 * f, 20) + 0.7 * peakAt(specs[2], sr, 3 * f, 20);
      }
      for (let m = B0; m <= B1; m++) {
        const f = midiFreq(m);
        // fundamental must be audible (phone mics attenuate it below ~90 Hz) and the note a local peak
        valid[m] = (S[m] >= tau * (f < 90 ? 0.3 : 1) && P[m] >= P[m - 1] && P[m] >= P[m + 1]) ? 1 : 0;
      }

      // ---- onset bookkeeping and new-note emphasis (pedal / sustained notes count less)
      this.eHist.push({ lin, S });
      if (this.eHist.length > 5) this.eHist.shift();
      if (onset) {
        this.base = this.eHist.length >= 4 ? this.eHist[this.eHist.length - 4] : null;
        this.lastOnset = t; this.pending = null; this.pendingCount = 0; this.chromaS = null; this.changedSinceOnset = false;
      }
      const sinceOnset = t - this.lastOnset;
      const useBase = this.base && sinceOnset < 3;
      const OLD = 0.4;
      const w = new Float64Array(110);
      let maxW = 0;
      for (let m = chromaLow; m <= 96; m++) {
        const d = toDb(lin[m]);
        const e = d > thr ? (d - thr) / 30 : 0;
        let v = e;
        if (useBase) {
          const inc = Math.max(0, lin[m] - this.base.lin[m]);
          const di = toDb(inc);
          const en = di > thr ? (di - thr) / 30 : 0;
          v = Math.max(en, OLD * e);
        }
        w[m] = v; if (v > maxW) maxW = v;
      }
      const Se = new Float64Array(B1 + 2);
      let maxS = 0;
      for (let m = B0; m <= B1; m++) {
        Se[m] = useBase ? Math.max(S[m] - this.base.S[m], OLD * S[m]) : S[m];
        if (valid[m] && Se[m] > maxS) maxS = Se[m];
      }
      let bassMidi = null;
      let maxLin = 0; for (let m = chromaLow; m <= 84; m++) if (noteMag[m] > maxLin) maxLin = noteMag[m];
      if (maxS > 0.1 * maxLin) {
        // prefer the lowest freshly struck bass; fall back to the lowest sounding one
        if (useBase) for (let m = B0; m <= B1; m++) {
          if (valid[m] && Se[m] >= 0.1 * maxS && S[m] - this.base.S[m] > 0.5 * S[m]) { bassMidi = m; break; }
        }
        if (bassMidi === null) for (let m = B0; m <= B1; m++) if (valid[m] && Se[m] >= 0.1 * maxS) { bassMidi = m; break; }
      }

      // ---- chroma
      let chroma = new Float64Array(12);
      const active = [];
      for (let m = chromaLow; m <= 96; m++) {
        if (w[m] <= 0) continue;
        const reg = m <= 84 ? 1 : 1 - 0.4 * (m - 84) / 12;
        chroma[m % 12] += w[m] * reg;
        if (w[m] >= 0.3 * maxW) active.push(m);
      }
      let cMax = 0; for (let k = 0; k < 12; k++) if (chroma[k] > cMax) cMax = chroma[k];
      if (bassMidi !== null && bassMidi < chromaLow && cMax > 0) { chroma[bassMidi % 12] += cMax * 0.6; active.unshift(bassMidi); }
      cMax = 0; for (let k = 0; k < 12; k++) if (chroma[k] > cMax) cMax = chroma[k];
      if (cMax > 0) for (let k = 0; k < 12; k++) chroma[k] /= cMax;
      for (let k = 0; k < 12; k++) if (chroma[k] < 0.12) chroma[k] = 0;
      if (M.ema > 0 && cMax > 0) {
        if (this.chromaS) for (let k = 0; k < 12; k++) chroma[k] = M.ema * this.chromaS[k] + (1 - M.ema) * chroma[k];
        this.chromaS = chroma;
      }

      // ---- silence handling
      const silent = !loud || cMax === 0;
      if (silent) { if (this.silentSince === null) this.silentSince = t; } else this.silentSince = null;

      // ---- template scores
      const bassPc = bassMidi === null ? null : bassMidi % 12;
      let cn = 0; for (let k = 0; k < 12; k++) cn += chroma[k] * chroma[k]; cn = Math.sqrt(cn) || 1;
      const scored = [];
      if (!silent) {
        for (const tp of this.templates) {
          let d = 0; for (let k = 0; k < 12; k++) d += chroma[k] * tp.v[k];
          let sc = d / cn - 0.015 * (tp.size - 3);
          if (M.bassForName && bassPc !== null) {
            if (bassPc === tp.root) sc += 0.04;
            else if (tp.pcs.indexOf(bassPc) < 0) sc -= 0.02;
          }
          scored.push({ tp, sc });
        }
        scored.sort((a, b) => b.sc - a.sc);
      }
      const label = it => {
        const tp = it.tp;
        let s = PC_NAMES[tp.root] + tp.suffix;
        let slash = null;
        if (M.bassForName && bassPc !== null && bassPc !== tp.root && tp.pcs.indexOf(bassPc) >= 0) slash = PC_NAMES[bassPc];
        return { text: slash ? s + '/' + slash : s, root: PC_NAMES[tp.root], suffix: tp.suffix, slash, score: it.sc };
      };
      const candidates = [];
      if (scored.length) {
        const seen = new Set();
        const temp = 0.025;
        const top = scored[0].sc;
        let z = 0;
        for (const it of scored.slice(0, 12)) z += Math.exp((it.sc - top) / temp);
        for (const it of scored) {
          const L = label(it);
          if (seen.has(L.text)) continue;
          seen.add(L.text);
          L.prob = Math.exp((it.sc - top) / temp) / z;
          candidates.push(L);
          if (candidates.length >= 3) break;
        }
      }

      // ---- decision with settle + hold
      let best = candidates[0] || null;
      const lowConf = best && best.score < 0.8;
      const key = silent ? null : (lowConf ? '?' : best.text);
      if (!silent && sinceOnset >= M.settle) {
        if (key === this.pending) this.pendingCount++;
        else { this.pending = key; this.pendingCount = 1; }
        const need = this.changedSinceOnset ? M.hold * 4 : M.hold;
        if (this.pendingCount >= need) {
          if (!this.shown || this.shown.text !== key) this.changedSinceOnset = true;
          if (key === '?') { if (!this.shown || sinceOnset < 0.6) this.shown = { text: '?', root: '?', suffix: '', slash: null, score: best.score, prob: 0 }; }
          else this.shown = best;
        }
      }
      const fading = this.silentSince !== null && t - this.silentSince > 0.4;

      return {
        t, rmsDb, onset, silent, fading,
        chroma: Array.from(chroma),
        bassMidi, bassPc, bassName: bassPc === null ? null : PC_NAMES[bassPc], bassForName: M.bassForName,
        active, chord: this.shown, candidates, mode: this.modeName
      };
    }
  }

  const api = { ChordEngine, MODES, PC_NAMES, NOTE_NAMES, midiFreq, maxWindow: name => MODES[name].win[2] };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ChordKit = api;
})(typeof self !== 'undefined' ? self : this);
