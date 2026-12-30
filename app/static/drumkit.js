/* Drum kit view: each drum or cymbal lights up as it is hit. It has no data or
 * clock of its own; it reads both from the drum tab (window.DRUMTAB, set by
 * drumtab.js), so the kit and the tab can never disagree.
 * Laid out as a right-handed drummer sees it: hi-hat left, ride right. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const box = $('drumkit'), openBtn = $('dkopen'), body = $('dkbody'), stage = $('dkstage'), closeBtn = $('dkclose');
  if (!box) return;
  const FADE = 0.22;                       // seconds a hit stays visible
  let parts = null;                        // [{hits, els, shown}]

  // ---- artwork (viewBox 960 x 440) ----
  const glow = (cx, cy, rx, ry, id) => `<ellipse class="dk-glow" cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="url(#dkg-${id})"/>`;
  const label = (x, y, text) => `<text class="dk-label" x="${x}" y="${y}">${text}</text>`;
  const piece = (id, inner) => `<g class="dk-piece" data-piece="${id}">${inner}</g>`;

  function drum(id, name, cx, cy, rx, ry, h) {
    const shell = `M${cx - rx} ${cy}v${h}a${rx} ${ry} 0 0 0 ${2 * rx} 0v${-h}`;
    const lugs = [-0.72, -0.26, 0.26, 0.72].map(f => {
      const x = cx + f * rx, y = cy + ry * Math.sqrt(1 - f * f);
      return `<path class="dk-lug" d="M${x} ${y + 7}v${h - 12}"/>`;
    }).join('');
    return piece(id, glow(cx, cy + h / 2, rx * 1.75, h * 0.9 + ry * 3, id) + `<g class="dk-bounce">
      <path class="dk-shell" d="${shell}"/><path class="dk-lit" d="${shell}" opacity=".45"/>${lugs}
      <path class="dk-hoop" d="M${cx - rx} ${cy + h}a${rx} ${ry} 0 0 0 ${2 * rx} 0"/>
      <ellipse class="dk-head" cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}"/>
      <ellipse class="dk-lit" cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}"/></g>`
      + label(cx, cy + h / 2 + ry + 5, name));
  }

  function cymbal(id, name, cx, cy, rx, ry, tilt, labelY) {
    const plate = `<ellipse class="dk-plate" cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}"/>
      <ellipse class="dk-groove" cx="${cx}" cy="${cy}" rx="${rx * 0.68}" ry="${ry * 0.66}"/>
      <ellipse class="dk-lit" cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}"/>
      <ellipse class="dk-bell" cx="${cx}" cy="${cy - ry * 0.3}" rx="${rx * 0.2}" ry="${ry * 0.5}"/>`;
    return piece(id, glow(cx, cy, rx * 1.45, ry * 4.6, id)
      + `<g transform="rotate(${tilt} ${cx} ${cy})"><g class="dk-swing">${plate}</g></g>` + label(cx, labelY, name));
  }

  function artwork(colors) {
    const gradients = Object.entries(colors).map(([id, c]) =>
      `<radialGradient id="dkg-${id}"><stop offset="0" stop-color="${c}" stop-opacity=".6"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></radialGradient>`).join('');
    const kick = piece('kick', glow(480, 296, 190, 180, 'kick') + `
      <path class="dk-stand" d="M392 368l-30 42M568 368l30 42"/>
      <g class="dk-bounce"><circle class="dk-shell" cx="480" cy="296" r="112"/>
      <circle class="dk-head" cx="480" cy="296" r="98"/><circle class="dk-lit" cx="480" cy="296" r="98"/>
      <circle class="dk-groove" cx="480" cy="296" r="62"/></g>` + label(480, 302, 'Kick'));
    return `<svg viewBox="0 0 960 440" role="img" aria-label="Drum kit that lights up as each part is hit">
      <defs>${gradients}</defs>
      <ellipse class="dk-floor" cx="480" cy="412" rx="440" ry="22"/>
      <path class="dk-stand" d="M250 74L300 408M276 408h48M762 100L818 408M794 408h48M118 190V410M94 410l24-34 24 34M262 300v108M232 410l30-34 30 34M480 190v-40M440 150h80"/>
      ${cymbal('crash', 'Crash', 250, 72, 94, 15, -9, 40)}
      ${cymbal('ride', 'Ride', 762, 98, 108, 17, 9, 62)}
      ${drum('toms', 'Tom', 404, 118, 62, 16, 56)}
      ${drum('toms', 'Tom', 556, 118, 62, 16, 56)}
      ${kick}
      ${piece('hihat', glow(118, 204, 118, 66, 'hihat') + `<g class="dk-swing">
        <ellipse class="dk-plate" cx="118" cy="211" rx="78" ry="12"/>
        <ellipse class="dk-plate" cx="118" cy="199" rx="78" ry="12"/><ellipse class="dk-groove" cx="118" cy="199" rx="52" ry="8"/>
        <ellipse class="dk-lit" cx="118" cy="211" rx="78" ry="12"/><ellipse class="dk-lit" cx="118" cy="199" rx="78" ry="12"/>
        <ellipse class="dk-bell" cx="118" cy="195" rx="15" ry="6"/></g>` + label(118, 170, 'Hi-hat'))}
      ${drum('snare', 'Snare', 262, 262, 78, 20, 46)}
      ${drum('toms', 'Floor tom', 704, 244, 80, 21, 112)}
      <path class="dk-stand" d="M630 330v80M778 330v80"/>
    </svg>`;
  }

  // ---- lighting ----
  function brightness(hits, now) {
    let lo = 0, hi = hits.length;                       // last hit at or before now
    while (lo < hi) { const mid = (lo + hi) >> 1; if (hits[mid][0] <= now) lo = mid + 1; else hi = mid; }
    if (!lo) return 0;
    const [time, strength] = hits[lo - 1], age = now - time;
    return age >= FADE ? 0 : (0.55 + 0.45 * strength) * Math.pow(1 - age / FADE, 1.4);
  }

  function draw() {
    if (!parts || body.style.display === 'none') return;
    const now = window.DRUMTAB.songTime();
    for (const p of parts) {
      const level = brightness(p.hits, now).toFixed(3);
      if (level === p.shown) continue;
      p.shown = level;
      p.els.forEach(el => el.style.setProperty('--hit', level));
    }
  }

  // Fill the space left under the pinned header (tempo, lyrics, tab) so the tab and
  // the whole kit are visible together. In a window too short for both, unpin the
  // header so the kit can still be scrolled into view.
  const header = document.querySelector('.studio-top'), scroller = document.querySelector('.studio-scroll');
  function fit() {
    const open = parts && body.style.display !== 'none';
    const chrome = box.offsetHeight - stage.offsetHeight + 24;        // panel head, padding, margins
    const room = scroller.clientHeight - header.offsetHeight - chrome;
    header.classList.toggle('dk-unpinned', !!open && room < 200);
    if (open) stage.style.height = Math.round(room < 200 ? 260 : Math.min(room, 480)) + 'px';
  }
  if (window.ResizeObserver) { const ro = new ResizeObserver(fit); ro.observe(header); ro.observe(scroller); }

  function show(open) {
    body.style.display = open ? 'block' : 'none';
    closeBtn.style.display = open ? 'inline-block' : 'none';
    openBtn.style.display = open ? 'none' : 'flex';
    fit();
    if (open) draw();
  }
  function setOpen(open) {
    try { localStorage.setItem('stemmy.drumkit.open', open ? '1' : '0'); } catch (_) {}
    show(open);
  }
  openBtn.addEventListener('click', () => setOpen(true));
  closeBtn.addEventListener('click', () => setOpen(false));

  document.addEventListener('drumtab:ready', () => {
    const { pieces, colors } = window.DRUMTAB;
    if (!pieces.length) { box.style.display = 'none'; parts = null; return; }
    stage.innerHTML = artwork(colors);
    parts = Object.keys(colors).map(id => {
      const row = pieces.find(p => p.id === id), els = [...stage.querySelectorAll(`[data-piece="${id}"]`)];
      els.forEach(el => { el.style.setProperty('--c', colors[id]); el.classList.toggle('dk-absent', !row); });
      return { id, hits: row ? row.hits : [], els, shown: '' };
    });
    box.style.display = 'flex';
    let open = true;
    try { open = localStorage.getItem('stemmy.drumkit.open') !== '0'; } catch (_) {}
    show(open);
  });

  window.updateDrumKit = draw;
})();
