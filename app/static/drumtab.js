/* Synced drum tab: notes scroll right-to-left and are played as they cross the
 * fixed line, on the same clock as the audio. Loaded after the studio script and
 * driven by its place(), so play, seek, A-B loop and tempo changes all just work.
 * Uses the studio's globals: PROJECT, REAL, AUDIO, t, TEMPO, METER, DBOFFSET. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const box = $('drumtab'), openBtn = $('dtopen'), openLabel = $('dtopenlabel'),
        statusEl = $('dtstatus'), body = $('dtbody'), canvas = $('dtcanvas'), closeBtn = $('dtclose');
  if (!box) return;
  if (!REAL) { box.style.display = 'none'; return; }

  const URL_ = '/api/drumtab/' + encodeURIComponent(PROJECT.id);
  const COLORS = { crash: '#ff9d5c', ride: '#f0d04a', hihat: '#5eead4', toms: '#9b8cff', snare: '#36e27e', kick: '#ff6b8a' };
  const CYMBAL = { crash: 1, ride: 1, hihat: 1 };          // drawn as x, drums as o
  const ROW = 24, TOP = 18, GUTTER = 64, FLASH = 0.14;     // px, px, px, seconds
  let tab = null, spacing = 170, timer = 0;

  function remember(key, value) { try { localStorage.setItem('stemmy.drumtab.' + key, value); } catch (_) {} }
  function recall(key) { try { return localStorage.getItem('stemmy.drumtab.' + key); } catch (_) { return null; } }
  spacing = Math.max(80, Math.min(420, +recall('spacing') || spacing));

  // ---- panel states: button | status line | tab ----
  function show(state, message, busy) {
    openBtn.style.display = state === 'button' ? 'flex' : 'none';
    statusEl.style.display = state === 'status' ? 'flex' : 'none';
    body.style.display = state === 'tab' ? 'block' : 'none';
    closeBtn.style.display = state === 'tab' || (state === 'status' && !busy) ? 'inline-block' : 'none';
    openLabel.textContent = tab ? 'Show drum tab' : 'Create drum tab';
    if (state === 'status') {
      statusEl.textContent = '';
      if (busy) { const s = document.createElement('span'); s.className = 'spin'; statusEl.appendChild(s); }
      statusEl.appendChild(document.createTextNode(message));
    }
    if (state === 'tab') { resize(); draw(); }
  }

  function receive(j, wanted) {
    clearTimeout(timer);
    if (j.state === 'ready') {
      tab = j;
      window.DRUMTAB = { pieces: tab.pieces, colors: COLORS, songTime };   // read by drumkit.js
      document.dispatchEvent(new CustomEvent('drumtab:ready'));
      if (!tab.pieces.length) show('status', 'No drum hits were found in this song.');
      else show(wanted ? 'tab' : 'button');
    } else if (j.state === 'working') {
      show('status', j.message, true);
      timer = setTimeout(() => ask('GET', true), 1000);
    } else if (j.state === 'error') {
      show('status', 'Could not create the drum tab: ' + j.message);
    } else show('button');
  }

  async function ask(method, wanted) {
    try {
      const r = await fetch(URL_, { method });
      if (!r.ok) throw new Error('server said ' + r.status);
      receive(await r.json(), wanted);
    } catch (e) { show('status', 'Could not create the drum tab: ' + e.message); }
  }

  openBtn.addEventListener('click', () => {
    remember('open', '1');
    if (tab) show('tab'); else { show('status', 'Starting…', true); ask('POST', true); }
  });
  closeBtn.addEventListener('click', () => { remember('open', '0'); show('button'); });
  function space(factor) {
    spacing = Math.max(80, Math.min(420, spacing * factor)); remember('spacing', Math.round(spacing)); draw();
  }
  $('dttight').addEventListener('click', () => space(1 / 1.25));
  $('dtwide').addEventListener('click', () => space(1.25));

  // ---- drawing ----
  let W = 0, H = 0;
  const ctx = canvas.getContext('2d');
  function resize() {
    if (!tab || body.style.display === 'none') return;
    const dpr = window.devicePixelRatio || 1;
    W = canvas.clientWidth; H = TOP + tab.pieces.length * ROW + 6;
    canvas.style.height = H + 'px';
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  // Song time of the sound leaving the speakers right now: undo the tempo change,
  // and allow for output delay (large on Bluetooth) so notes land when heard.
  function songTime() {
    let now = t;
    if (AUDIO && AUDIO.playing) now -= Math.min(0.5, AUDIO.ctx.outputLatency || AUDIO.ctx.baseLatency || 0);
    return Math.max(0, now) * (TEMPO / 100);
  }

  function firstAtOrAfter(hits, time) {
    let lo = 0, hi = hits.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (hits[mid][0] < time) lo = mid + 1; else hi = mid; }
    return lo;
  }

  function note(x, y, size, color, cymbal) {
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.beginPath();
    if (cymbal) {
      ctx.lineWidth = 2.4; ctx.lineCap = 'round';
      ctx.moveTo(x - size, y - size); ctx.lineTo(x + size, y + size);
      ctx.moveTo(x + size, y - size); ctx.lineTo(x - size, y + size);
      ctx.stroke();
    } else { ctx.arc(x, y, size * 1.15, 0, 7); ctx.fill(); }
  }

  function drawGrid(now, line, from, to) {
    const g = tab.grid; if (!g) return;
    ctx.font = '10px ' + getComputedStyle(document.body).getPropertyValue('--mono');
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    for (let k = Math.max(0, Math.ceil((from - g.first) / g.period)); ; k++) {
      const time = g.first + k * g.period; if (time > Math.min(to, tab.duration)) break;
      const beat = (((k - DBOFFSET) % METER) + METER) % METER, x = line + (time - now) * spacing;
      ctx.fillStyle = beat ? 'rgba(255,255,255,.07)' : 'rgba(255,255,255,.30)';
      ctx.fillRect(Math.round(x), TOP - 4, 1, H);
      ctx.fillStyle = beat ? 'rgba(255,255,255,.30)' : 'rgba(255,255,255,.75)';
      ctx.fillText(beat + 1, x + 3, 8);
    }
  }

  function draw() {
    if (!tab || body.style.display === 'none') return;
    if (canvas.clientWidth !== W) resize();
    if (!W) return;
    const now = songTime(), line = GUTTER + Math.round((W - GUTTER) * 0.2);
    const from = now - (line - GUTTER) / spacing - 0.1, to = now + (W - line) / spacing + 0.1;
    ctx.clearRect(0, 0, W, H);

    ctx.save();
    ctx.beginPath(); ctx.rect(GUTTER, 0, W - GUTTER, H); ctx.clip();
    drawGrid(now, line, from, to);
    const lit = {};
    tab.pieces.forEach((p, row) => {
      const y = TOP + row * ROW + ROW / 2, color = COLORS[p.id] || '#dcecde', hits = p.hits;
      ctx.fillStyle = 'rgba(255,255,255,.10)'; ctx.fillRect(GUTTER, Math.round(y), W - GUTTER, 1);
      for (let i = firstAtOrAfter(hits, from); i < hits.length && hits[i][0] < to; i++) {
        const age = now - hits[i][0], x = line - age * spacing, size = 3 + 3.6 * hits[i][1];
        const hot = age >= 0 && age < FLASH;
        if (hot) {
          lit[p.id] = true;
          ctx.globalAlpha = 0.5 * (1 - age / FLASH); note(x, y, size + 7, color, false);
        }
        ctx.globalAlpha = age >= FLASH ? 0.25 : 1;
        note(x, y, hot ? size + 1.5 : size, hot ? '#ffffff' : color, CYMBAL[p.id]);
      }
      ctx.globalAlpha = 1;
    });
    ctx.restore();

    ctx.fillStyle = '#36e27e'; ctx.fillRect(line - 1, TOP - 4, 2, H);

    // row labels light up with the drum being hit
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    tab.pieces.forEach((p, row) => {
      const y = TOP + row * ROW + ROW / 2, color = COLORS[p.id] || '#dcecde';
      if (lit[p.id]) { ctx.fillStyle = color; ctx.beginPath(); ctx.roundRect(0, y - 9, GUTTER - 10, 18, 5); ctx.fill(); }
      ctx.font = (lit[p.id] ? '700 ' : '500 ') + '12px ' + getComputedStyle(document.body).fontFamily;
      ctx.fillStyle = lit[p.id] ? '#04140b' : color;
      ctx.fillText(p.name, 6, y + 0.5);
    });
  }

  window.updateDrumTab = draw;
  window.addEventListener('resize', () => { resize(); draw(); });
  document.querySelectorAll('[data-db]').forEach(b => b.addEventListener('click', draw));
  if ($('meter')) $('meter').addEventListener('change', draw);
  ask('GET', recall('open') !== '0');
})();
