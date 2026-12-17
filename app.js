{
  const { ChordEngine, PC_NAMES } = window.ChordKit;
  const $ = id => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem('pcd.' + k); return v === null ? d : v; } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('pcd.' + k, v); } catch (e) { /* storage unavailable */ } }
  };

  const MODE_INFO = {
    quick: '三和音と基本の7th。反応が最も速く、C3より下の音は参考表示です。',
    standard: '7th系、sus4、add9、転回形（C/E など）まで。普段使いにおすすめです。',
    precise: '9th・11th・13th などのテンションまで判定し、候補を3つ表示します。反応はゆっくりです。'
  };
  const HOP = { quick: 25, standard: 25, precise: 40 };

  let mode = store.get('mode', 'standard');
  if (!MODE_INFO[mode]) mode = 'standard';
  const sensInit = +store.get('sens', 50);
  const gateFromSens = v => -30 - v * 0.4;
  const engine = new ChordEngine({ mode, gateDb: gateFromSens(sensInit) });

  let ctx = null, analyser = null, buf = null, stream = null, src = null, timer = null, running = false, wakeLock = null;
  let lastText = null, history = [];

  /* ---------- keyboard C2..C7 ---------- */
  const LOW = 36, HIGH = 96;
  const kbd = $('kbd');
  const keyEls = {};
  {
    const isBlack = m => [1, 3, 6, 8, 10].includes(m % 12);
    const whites = []; for (let m = LOW; m <= HIGH; m++) if (!isBlack(m)) whites.push(m);
    const W = 720 / whites.length, H = 96;
    let svg = '';
    whites.forEach((m, i) => { svg += `<rect id="k${m}" class="w" x="${(i * W).toFixed(2)}" y="0" width="${W.toFixed(2)}" height="${H}" rx="2"/>`; });
    svg += `<circle class="c4" cx="${(whites.indexOf(60) * W + W / 2).toFixed(2)}" cy="86" r="2.5"/>`;
    for (let m = LOW; m <= HIGH; m++) {
      if (!isBlack(m)) continue;
      const i = whites.indexOf(m - 1);
      svg += `<rect id="k${m}" class="k" x="${((i + 1) * W - W * 0.3).toFixed(2)}" y="0" width="${(W * 0.6).toFixed(2)}" height="${H * 0.62}" rx="1.5"/>`;
    }
    kbd.innerHTML = svg;
    for (let m = LOW; m <= HIGH; m++) keyEls[m] = document.getElementById('k' + m);
  }
  let litKeys = [];
  function lightKeys(active, bass) {
    litKeys.forEach(m => keyEls[m] && keyEls[m].classList.remove('on', 'bs'));
    litKeys = [];
    active.forEach(m => {
      const el = keyEls[m]; if (!el) return;
      el.classList.add(m === bass ? 'bs' : 'on'); litKeys.push(m);
    });
  }

  /* ---------- chroma bars ---------- */
  const chromaEl = $('chroma');
  chromaEl.innerHTML = PC_NAMES.map(n => `<div><i></i><span>${n}</span></div>`).join('');
  const bars = Array.from(chromaEl.children);
  function drawChroma(ch, pcs) {
    bars.forEach((d, k) => {
      d.firstChild.style.height = Math.round(Math.max(0.03, ch[k]) * 100) + '%';
      d.classList.toggle('hit', pcs.has(k));
    });
  }

  /* ---------- UI helpers ---------- */
  const chordEl = $('chord'), metaEl = $('meta'), bassEl = $('bass'), candsEl = $('cands');
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function setStatus(text, on) { const s = $('status'); s.textContent = text; s.classList.toggle('on', !!on); }
  function showMsg(text) { const m = $('msg'); m.hidden = !text; m.textContent = text || ''; }
  function idle(text) {
    chordEl.className = 'chord idle'; chordEl.textContent = text; metaEl.hidden = true; candsEl.hidden = true;
    lightKeys([], null); drawChroma(new Array(12).fill(0), new Set()); $('lvl').style.width = '0';
  }
  function renderChord(c) {
    if (!c) return;
    const text = c.text;
    if (text === lastText) return;
    lastText = text;
    chordEl.className = 'chord pop';
    if (text === '?') chordEl.innerHTML = '<span class="q">？</span>';
    else {
      const [main, slash] = text.split('/');
      chordEl.innerHTML = esc(main) + (slash ? `<span class="sl">/${esc(slash)}</span>` : '');
    }
    if (text !== '?' && history[0] !== text) {
      history.unshift(text); history = history.slice(0, 12);
      $('hist').innerHTML = history.map(t => `<span>${esc(t)}</span>`).join('');
    }
  }
  function renderCands(list) {
    if (mode !== 'precise' || !list.length) { candsEl.hidden = true; return; }
    candsEl.hidden = false;
    candsEl.innerHTML = list.map(c => `<div class="cand"><span class="n">${esc(c.text)}</span><span class="b"><i style="width:${Math.round(c.prob * 100)}%"></i></span><span class="p">${Math.round(c.prob * 100)}%</span></div>`).join('');
  }

  /* ---------- analysis loop ---------- */
  function tick() {
    if (!running) return;
    const t0 = performance.now();
    analyser.getFloatTimeDomainData(buf);
    const r = engine.process(buf, ctx.sampleRate, ctx.currentTime);
    const lvl = Math.max(0, Math.min(1, (r.rmsDb + 80) / 70));
    const l = $('lvl'); l.style.width = Math.round(lvl * 100) + '%'; l.classList.toggle('ok', !r.silent);
    if (r.chord) {
      renderChord(r.chord);
      chordEl.classList.toggle('dim', r.fading);
      const pcs = new Set(r.chord.text === '?' ? [] : (engine.templates.find(tp => PC_NAMES[tp.root] === r.chord.root && tp.suffix === r.chord.suffix) || { pcs: [] }).pcs);
      if (!r.silent) drawChroma(r.chroma, pcs);
    } else if (!r.silent) drawChroma(r.chroma, new Set());
    if (!r.silent) {
      lightKeys(r.active, r.bassMidi);
      if (r.bassName) {
        metaEl.hidden = false;
        metaEl.firstChild.nodeValue = r.bassForName ? 'ベース' : 'ベース（参考）';
        bassEl.textContent = r.bassName; bassEl.classList.toggle('ref', !r.bassForName);
      }
      renderCands(r.candidates);
    } else if (r.fading) lightKeys([], null);
    const spent = performance.now() - t0;
    timer = setTimeout(tick, Math.max(HOP[mode], spent * 1.5));
  }

  function ensureCtx() {
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      ctx = new AC({ latencyHint: 'interactive' });
      analyser = ctx.createAnalyser();
      analyser.fftSize = 32768;
      analyser.smoothingTimeConstant = 0;
      buf = new Float32Array(analyser.fftSize);
      const mute = ctx.createGain(); mute.gain.value = 0;
      analyser.connect(mute); mute.connect(ctx.destination); // keeps the analyser pulled on every browser
    }
    return ctx.resume();
  }

  async function startMic() {
    showMsg('');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showMsg('このブラウザではマイクを使えません。Chrome か Safari の最新版で開いてください。');
      return;
    }
    stopSource();
    try {
      await ensureCtx();
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    } catch (e) {
      const framed = window.top !== window;
      if (framed) showMsg('この表示画面ではマイクが使えません。アプリを公開したURLをブラウザで直接開いてください。「録音で試す」なら、ここでも動作を確認できます。');
      else if (e && e.name === 'NotAllowedError') showMsg('マイクの使用が許可されていません。ブラウザのサイト設定でマイクを許可してから、もう一度押してください。');
      else showMsg('マイクを開始できませんでした（' + (e && e.name ? e.name : 'エラー') + '）。');
      return;
    }
    src = ctx.createMediaStreamSource(stream);
    src.connect(analyser);
    begin('聴いています');
  }

  async function startFile(file) {
    showMsg('');
    try {
      await ensureCtx();
      const data = await file.arrayBuffer();
      const audio = await ctx.decodeAudioData(data);
      stopSource();
      src = ctx.createBufferSource();
      src.buffer = audio;
      src.connect(analyser);
      src.connect(ctx.destination);
      src.onended = () => { if (src && src.buffer === audio) stop('再生が終わりました'); };
      src.start();
      begin('再生中');
    } catch (e) {
      showMsg('このファイルは読み込めませんでした。MP3、WAV、M4A などの音声ファイルを選んでください。');
    }
  }

  function begin(label) {
    engine.reset(); lastText = null;
    running = true;
    $('go').textContent = '停止'; $('go').classList.add('stop');
    setStatus(label, true);
    chordEl.className = 'chord idle'; chordEl.textContent = '音を待っています…';
    requestWake();
    clearTimeout(timer); tick();
  }

  function stopSource() {
    if (src) {
      try { if (src.stop) src.stop(); } catch (e) { /* already stopped */ }
      try { src.disconnect(); } catch (e) { /* not connected */ }
      src = null;
    }
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  }

  function stop(label) {
    running = false; clearTimeout(timer);
    stopSource();
    $('go').textContent = 'マイクで開始'; $('go').classList.remove('stop');
    setStatus(label || '待機中', false);
    if (!lastText) idle('マイクで開始を押してください');
    else { chordEl.classList.add('dim'); lightKeys([], null); }
    releaseWake();
  }

  async function requestWake() {
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { wakeLock = null; }
  }
  function releaseWake() { try { wakeLock && wakeLock.release(); } catch (e) { /* ignore */ } wakeLock = null; }
  document.addEventListener('visibilitychange', () => { if (running && document.visibilityState === 'visible') requestWake(); });

  /* ---------- controls ---------- */
  $('go').addEventListener('click', () => { running ? stop() : startMic(); });
  $('file').addEventListener('change', e => { const f = e.target.files && e.target.files[0]; if (f) startFile(f); e.target.value = ''; });

  const sens = $('sens');
  sens.value = sensInit;
  sens.addEventListener('input', () => { engine.setGate(gateFromSens(+sens.value)); store.set('sens', sens.value); });

  function applyMode(m) {
    mode = m; store.set('mode', m);
    engine.setMode(m); lastText = null;
    $('modeinfo').textContent = MODE_INFO[m];
    if (m !== 'precise') candsEl.hidden = true;
    if (running) { chordEl.className = 'chord idle'; chordEl.textContent = '音を待っています…'; }
  }
  document.querySelectorAll('input[name=mode]').forEach(r => {
    r.checked = r.value === mode;
    r.addEventListener('change', () => r.checked && applyMode(r.value));
  });
  $('modeinfo').textContent = MODE_INFO[mode];
  idle('マイクで開始を押してください');

  /* ---------- PWA ---------- */
  let deferred = null;
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferred = e; $('install').hidden = false; });
  $('install').addEventListener('click', async () => {
    if (!deferred) return;
    deferred.prompt();
    try { await deferred.userChoice; } catch (e) { /* dismissed */ }
    deferred = null; $('install').hidden = true;
  });
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => { /* not available here */ }); });
  }
}
