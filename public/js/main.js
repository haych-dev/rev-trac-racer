/* Rev-Trac Racer — client: screens, networking, snapshot interpolation, HUD. */
(() => {
  'use strict';
  const RT = window.RT;
  const A = RT.Audio;
  // Two renderers: the 3D one (js/render3d.js, three.js), used by default,
  // and the 2D one (js/render.js), switched with V in a race and remembered.
  // The 3D one is downloaded at start-up; if WebGL fails the game stays in 2D.
  // R sends every call to whichever is active, so the rest of this file is
  // unchanged. The key is new: choices saved under the old 'rtr-view' key were
  // made while 3D was an opt-in prototype, so everyone starts in 3D once.
  const R2D = RT.Render;
  const VIEW_KEY = 'rtr-view-default3d';
  let R3 = null, want3D = true, loading3D = null;
  try { want3D = localStorage.getItem(VIEW_KEY) !== '2d'; } catch { /* private mode */ }
  const active = () => (want3D && R3 ? R3 : R2D);
  const R = {
    init: (cv) => R2D.init(cv),
    resize: () => { R2D.resize(); if (R3) R3.resize(); },
    frame: (v, dt, now) => active().frame(v, dt, now),
    resetRace: () => { R2D.resetRace(); if (R3) R3.resetRace(); },
    drawCarBody: R2D.drawCarBody,
    drawMapPreview: R2D.drawMapPreview,
    fx: new Proxy({}, { get: (_, k) => (...args) => active().fx[k](...args) }),
  };
  function applyView() {
    const on = want3D && !!R3;
    $('game-canvas').style.visibility = on ? 'hidden' : '';
    if (R3) R3.show(on);
  }
  function setView3D(on) {
    want3D = on;
    try { localStorage.setItem(VIEW_KEY, on ? '3d' : '2d'); } catch { /* private mode */ }
    if (on && !R3 && !loading3D) {
      loading3D = import('./render3d.js')
        .then((m) => { R3 = m.create($('stage-inner')); applyView(); })
        .catch((err) => { console.error('[3d] could not load:', err); want3D = false; loading3D = null; applyView(); });
    }
    applyView();
  }
  const { MAPS } = RTMaps;
  const { CARS, BODIES, statsFor } = RTCars;
  const { ITEMS, CHAOS, FLAGS: F, AWARDS, POINTS } = RTItems;

  // Not connected yet: the socket handshake is authenticated by the profile
  // cookie, and that cookie only exists once /api/profile/me has answered.
  // bootstrap() connects it.
  const socket = io({ autoConnect: false });
  const $ = (id) => document.getElementById(id);
  // The race is drawn slightly in the past, between two snapshots, so motion
  // stays smooth when packets arrive unevenly. That delay is felt directly as
  // input lag, so it adapts: as small as this connection's jitter allows.

  // ---- small utilities -----------------------------------------------------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const carById = (id) => CARS.find((c) => c.id === id) || CARS[0];
  const mapById = (id) => MAPS.find((m) => m.id === id) || MAPS[0];
  const angNorm = RTMaps.angNorm;
  function fmtTime(ms) {
    ms = Math.max(0, ms);
    const m = Math.floor(ms / 60000), s = Math.floor((ms % 60000) / 1000), t = Math.floor((ms % 1000) / 100);
    return `${m}:${String(s).padStart(2, '0')}.${t}`;
  }
  function fmtLap(ms) {
    if (!ms) return '–';
    const m = Math.floor(ms / 60000), s = (ms % 60000) / 1000;
    return m ? `${m}:${s.toFixed(2).padStart(5, '0')}` : `${s.toFixed(2)}s`;
  }
  function ordinal(n) {
    const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
  }
  // A car illustration on its own canvas. Pixel size is fixed; CSS decides
  // the displayed size. The car (about 50 units long) is scaled to fill it.
  function carCanvas(car, pxW = 150, pxH = 90) {
    const cv = document.createElement('canvas');
    cv.width = pxW; cv.height = pxH;
    const c = cv.getContext('2d');
    c.translate(pxW / 2, pxH / 2);
    const s = Math.min(pxW / 54, pxH / 31);
    c.scale(s, s);
    R.drawCarBody(c, car);
    return cv;
  }

  // ---- state ---------------------------------------------------------------
  let myId = null;
  let lobby = null;
  let race = null;      // live race view-model, see newRace()
  let lastOver = null;  // payload of the most recent raceOver
  let screen = 'home';
  const screens = { home: $('screen-home'), lobby: $('screen-lobby'), game: $('screen-game'), results: $('screen-results') };

  function showScreen(name) {
    screen = name;
    Object.entries(screens).forEach(([k, el]) => el.classList.toggle('active', k === name));
    keepAwake(name === 'game');
    if (name === 'game') {
      R.resize();
      // a focused button would otherwise swallow Space/Enter during the race
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    }
    if (name === 'home') {
      loadHallOfFame();
      if (profile.id) renderNameGate();
      heroTrack.start();
    } else {
      heroTrack.stop();
    }
    if (name !== 'game') A.engine(0, false, 0);
  }

  R.init($('game-canvas'));
  if (want3D) setView3D(true);
  window.addEventListener('resize', () => R.resize());
  socket.on('connect', () => { myId = socket.id; });

  // =========================================================================
  // HOME
  // =========================================================================
  // The driver name lives on the server profile (a signed cookie owns it), so
  // there is no local copy: only ever one answer to "who am I".
  let profile = { id: null, name: null };
  const roomParam = new URLSearchParams(location.search).get('room');
  if (roomParam) $('code-input').value = roomParam.toUpperCase().slice(0, 4);

  function setNameStatus(text, cls) {
    $('name-status').textContent = text;
    $('name-status').className = 'hint' + (cls ? ' ' + cls : '');
  }

  function renderNameGate() {
    const claimed = !!profile.name;
    $('name-input').value = profile.name || '';
    $('btn-create').disabled = !claimed;
    $('btn-join').disabled = !claimed;
    // The code field must move with the button: its Enter handler calls
    // joinRoom() directly, so a live input is a route around the whole gate.
    $('code-input').disabled = !claimed;
    setNameStatus(claimed ? `Racing as ${profile.name}` : 'Pick a name to start racing — it is yours once saved.', claimed ? 'ok' : '');
    if (claimed) $('home-error').textContent = '';
  }

  async function claimName() {
    const name = $('name-input').value.trim();
    const btn = $('btn-claim');
    if (btn.getAttribute('aria-busy') === 'true') return;
    setNameStatus('Saving…');
    btn.setAttribute('aria-busy', 'true');
    try {
      const res = await fetch('/api/profile/name', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const body = await res.json();
      if (!res.ok) { setNameStatus(body.error || 'Could not save that name', 'error'); return; }
      profile.name = body.name;
      renderNameGate();
    } catch (e) {
      setNameStatus('Network error — try again', 'error');
    } finally {
      btn.removeAttribute('aria-busy');
    }
  }
  $('btn-claim').onclick = claimName;
  $('name-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') claimName(); });

  // The server refuses every room action until a name is claimed. If that
  // happens the local profile is stale, so drop back to the gate.
  function handleRoomError(res) {
    const err = res && res.error;
    if (err === 'Claim a name first' || err === 'No profile' || err === 'Invalid profile') {
      profile.name = null;
      showScreen('home');
      renderNameGate();
      $('home-error').textContent = 'Please save a driver name first.';
      return true;
    }
    return false;
  }

  $('btn-create').onclick = () => {
    A.unlock();
    socket.emit('createRoom', {}, (res) => {
      if (res && res.ok) { $('home-error').textContent = ''; showScreen('lobby'); }
      else if (!handleRoomError(res)) $('home-error').textContent = (res && res.error) || 'Could not create room';
    });
  };
  function joinRoom() {
    A.unlock();
    const code = $('code-input').value.trim().toUpperCase();
    if (code.length !== 4) { $('home-error').textContent = 'Enter a 4-character room code'; return; }
    socket.emit('joinRoom', { code }, (res) => {
      if (res && res.ok) { $('home-error').textContent = ''; showScreen('lobby'); }
      else if (!handleRoomError(res)) $('home-error').textContent = (res && res.error) || 'Could not join';
    });
  }
  $('btn-join').onclick = joinRoom;
  $('code-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });

  function profileUnavailable(msg) {
    setNameStatus(msg, 'error');
    $('btn-claim').disabled = true;
    $('btn-create').disabled = true;
    $('btn-join').disabled = true;
    $('code-input').disabled = true;
  }

  // Fetch (or mint) the profile, then connect: only now is the cookie
  // guaranteed to exist for the socket handshake to verify.
  async function bootstrap() {
    setNameStatus('Connecting…');
    let res;
    try {
      res = await fetch('/api/profile/me');
    } catch (e) {
      profileUnavailable('Could not reach the server — reload to retry');
      return;
    }
    // Minting is rate limited, so this can be a 429 with {ok:false,error}
    // rather than {id,name}.
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      profileUnavailable(body.error || 'Could not reach the server — reload to retry');
      return;
    }
    profile = await res.json();
    socket.connect();
    renderNameGate();
  }

  $('item-list').innerHTML = Object.values(ITEMS).map((it) =>
    `<li><b><span class="ico" style="color:${it.color}">${it.icon}</span> ${esc(it.name)}</b>${esc(it.desc)}</li>`).join('');

  function loadHallOfFame() {
    fetch('/api/records').then((r) => r.json()).then((rec) => {
      $('hof-drivers').innerHTML = rec.drivers.length
        ? rec.drivers.slice(0, 6).map((d, i) =>
          `<div class="row"><span class="rank">${i + 1}</span><span class="who">${esc(d.name)}</span>` +
          `<span class="val">${d.wins} win${d.wins === 1 ? '' : 's'} · ${d.points} pts · ${d.races} races</span></div>`).join('')
        : '<div class="empty">Nobody on the board yet. Races count once two or more people are driving.</div>';
      const rows = MAPS.filter((m) => rec.tracks[m.id] && rec.tracks[m.id].lap).map((m) => {
        const lap = rec.tracks[m.id].lap;
        return `<div class="row"><span class="who">${esc(m.name)}</span><span class="val">${fmtLap(lap.time)} · ${esc(lap.name)}</span></div>`;
      });
      $('hof-tracks').innerHTML = rows.length ? rows.join('') : '<div class="empty">Every track record is up for grabs.</div>';
    }).catch(() => { /* offline: leave as is */ });
  }
  loadHallOfFame();

  // ---- the track on the front page -----------------------------------------
  // A real track, drawn by the race renderer, with a few cars lapping it. They
  // follow the centreline in a lane and ease off for corners: a moving picture
  // of the game, not a simulation of it.
  const heroTrack = (() => {
    const cv = $('hero-track');
    const ctx = cv.getContext('2d');
    const base = document.createElement('canvas');
    base.width = cv.width; base.height = cv.height;
    // cars are drawn larger than life so they read at this size; long tracks
    // live in bigger worlds, so scale the cars up with the world
    let k = 1, offY = 0, CAR_SCALE = 2.3, lane = 1;
    const LANES = [-0.42, 0.38, -0.05, 0.5], PACE = [1, 0.93, 1.07, 0.88];
    const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let map = null, cars = [], raf = 0, last = 0;
    let paused = reduceMotion.matches;         // anyone who asked for less motion starts with it still

    function setMap(m) {
      map = m;
      k = cv.width / map.world.w;
      offY = (cv.height - map.world.h * k) / 2;
      lane = Math.max(1, map.world.w / 2240);
      CAR_SCALE = 2.3 * lane;
      R.drawMapPreview(base, map);
      cars = LANES.map((l, i) => ({
        car: CARS[(map.id * 3 + i * 5) % CARS.length],
        u: 0.03 + i * 0.24, lane: l * (map.halfWidth - 30) * lane, pace: PACE[i], angle: null,
      }));
      $('hero-track-name').textContent = map.name;
      $('hero-track-desc').textContent = map.desc;
      draw();
    }

    function step(dt) {
      const total = map.path.total;
      for (const c of cars) {
        const here = RTMaps.pointAt(map.path, c.u);
        const ahead = RTMaps.pointAt(map.path, c.u + 170 / total);
        const turn = Math.abs(angNorm(Math.atan2(ahead.ty, ahead.tx) - Math.atan2(here.ty, here.tx)));
        c.u = (c.u + (520 * lane * c.pace * (1 - 0.5 * Math.min(1, turn / 1.2)) * dt) / total) % 1;
      }
    }

    function draw() {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(base, 0, 0);
      const total = map.path.total;
      for (const c of cars) {
        const p = RTMaps.pointAt(map.path, c.u);
        // heading from a short chord rather than one segment, so it turns smoothly
        const a = RTMaps.pointAt(map.path, c.u - 22 / total), b = RTMaps.pointAt(map.path, c.u + 22 / total);
        const x = p.x - p.ty * c.lane, y = p.y + p.tx * c.lane;
        ctx.setTransform(k, 0, 0, k, 0, offY);
        ctx.translate(x, y);
        ctx.rotate(Math.atan2(b.y - a.y, b.x - a.x));
        ctx.scale(CAR_SCALE, CAR_SCALE);
        R.drawCarBody(ctx, c.car);
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
    }

    function tick(t) {
      raf = requestAnimationFrame(tick);
      step(Math.min(0.05, Math.max(0, (t - last) / 1000)));
      last = t;
      draw();
    }
    function start() {
      if (raf || paused || screen !== 'home') return;
      last = performance.now();
      raf = requestAnimationFrame(tick);
    }
    function stop() { cancelAnimationFrame(raf); raf = 0; }
    function setPaused(p) {
      paused = p;
      $('hero-track-pause').textContent = paused ? 'Play' : 'Pause';
      $('hero-track-pause').setAttribute('aria-pressed', String(paused));
      if (paused) stop(); else start();
    }

    $('hero-track-pause').onclick = () => setPaused(!paused);
    $('hero-track-next').onclick = () => setMap(MAPS[(MAPS.indexOf(map) + 1) % MAPS.length]);
    setMap(MAPS[0]);
    setPaused(paused);
    return { start, stop, step, draw };
  })();

  // ---- demo request: open and close ----------------------------------------
  // Closed until asked for, so the page stays about the game.
  function openDemo(open) {
    $('demo-panel').hidden = !open;
    $('demo-toggle').setAttribute('aria-expanded', String(open));
    $('demo-toggle').textContent = open ? 'Close' : 'Request a demo';
  }
  $('demo-toggle').onclick = () => {
    const open = $('demo-panel').hidden;
    openDemo(open);
    if (open) $('demo-name').focus();
  };
  // The header link opens it too. Handled here rather than left to the #demo
  // jump, which would take the focus back off the first field.
  document.querySelectorAll('#screen-home a[href="#demo"]').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      openDemo(true);
      $('demo').scrollIntoView({ block: 'start' });
      $('demo-name').focus({ preventScroll: true });
    });
  });

  // ---- request a demo ------------------------------------------------------
  // There is no mail server behind this page, so the form writes the email and
  // hands it to the visitor's own mail app. Nothing they type leaves the
  // browser until they press send there. The address is data-to on the form.
  const demoForm = $('demo-form');
  const DEMO_FIELDS = [
    { id: 'demo-name', check: (v) => (v ? '' : 'Enter your name.') },
    { id: 'demo-email', check: (v) => (!v ? 'Enter your work email.'
      : /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? '' : 'That does not look like an email address.') },
    { id: 'demo-company', check: (v) => (v ? '' : 'Enter your company.') },
  ];
  let demoText = '';

  function checkDemoField(f) {
    const el = $(f.id);
    const msg = f.check(el.value.trim());
    if (msg) el.setAttribute('aria-invalid', 'true'); else el.removeAttribute('aria-invalid');
    $(f.id + '-msg').textContent = msg;
    return !msg;
  }
  // Complain when a filled-in field is left wrong; forgive as soon as it is fixed.
  DEMO_FIELDS.forEach((f) => {
    const el = $(f.id);
    el.addEventListener('blur', () => { if (el.value.trim() || el.hasAttribute('aria-invalid')) checkDemoField(f); });
    el.addEventListener('input', () => { if (el.hasAttribute('aria-invalid')) checkDemoField(f); });
  });

  function setDemoResult(text, state, withCopy) {
    // The address is kept on one line: broken at its hyphen it reads as two things.
    const to = demoForm.dataset.to;
    const out = $('demo-result-text');
    out.textContent = '';
    text.split(to).forEach((part, i) => {
      if (i) {
        const addr = document.createElement('span');
        addr.className = 'nowrap';
        addr.textContent = to;
        out.appendChild(addr);
      }
      out.appendChild(document.createTextNode(part));
    });
    $('demo-result').dataset.state = state || '';
    $('demo-result-actions').hidden = !withCopy;
    $('demo-copy-text').hidden = true;
  }

  demoForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const bad = DEMO_FIELDS.filter((f) => !checkDemoField(f));
    if (bad.length) {
      setDemoResult('', '', false);
      $(bad[0].id).focus();
      return;
    }
    const v = (id) => $(id).value.trim();
    const to = demoForm.dataset.to;
    const subject = `Demo request: ${v('demo-company')}`;
    const lines = [
      'Hi Rev-Trac team,', '',
      'I would like to see a demo of Rev-Trac.', '',
      `Name: ${v('demo-name')}`,
      `Work email: ${v('demo-email')}`,
      `Company: ${v('demo-company')}`,
    ];
    if (v('demo-message')) lines.push('', 'What I would like to see:', v('demo-message'));
    lines.push('', 'Sent from Rev-Trac Racer');
    const body = lines.join('\n');
    demoText = `To: ${to}\nSubject: ${subject}\n\n${body}`;
    // A link click, not a navigation: the page (and any open socket) stays put.
    const link = document.createElement('a');
    link.href = `mailto:${to}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body.replace(/\n/g, '\r\n'))}`;
    link.click();
    setDemoResult(`Your email app should now be open with the request addressed to ${to}. It is sent when you press send there. ` +
      'If nothing opened, copy the request and paste it into an email.', 'ok', true);
  });

  $('demo-copy').onclick = async () => {
    let copied = false;
    try {
      await navigator.clipboard.writeText(demoText);
      copied = true;
    } catch (e) {
      // No clipboard permission (or plain http): fall back to a selection copy.
      const ta = document.createElement('textarea');
      ta.value = demoText;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { copied = document.execCommand('copy'); } catch (e2) { copied = false; }
      ta.remove();
    }
    const to = demoForm.dataset.to;
    if (copied) {
      setDemoResult(`Copied. Paste it into an email to ${to}.`, 'ok', true);
      return;
    }
    // Last resort: put the text on the page, selected, so it can be copied by hand.
    setDemoResult(`This browser would not copy it for you. The request is below, selected: copy it and email it to ${to}.`, '', true);
    const box = $('demo-copy-text');
    box.value = demoText;
    box.hidden = false;
    box.focus();
    box.select();
  };

  // =========================================================================
  // LOBBY
  // =========================================================================
  socket.on('lobby', (data) => {
    lobby = data;
    if (screen === 'lobby') renderLobby();
  });

  function seg(options, current, onPick, disabled) {
    const div = document.createElement('div');
    div.className = 'seg';
    options.forEach(([value, label]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      if (value === current) b.classList.add('on');
      b.disabled = !!disabled;
      if (!disabled) b.onclick = () => { A.sfx('click'); onPick(value); };
      div.appendChild(b);
    });
    return div;
  }

  function renderLobby() {
    if (!lobby) return;
    const isHost = lobby.hostId === myId;
    const me = lobby.players.find((p) => p.id === myId);
    const s = lobby.settings;
    const racing = lobby.status === 'racing';
    const set = (patch) => socket.emit('settings', patch);

    $('lobby-code').textContent = lobby.code;
    $('race-no').textContent = lobby.raceNo ? `· race ${lobby.raceNo + (racing ? 0 : 1)} of the championship` : '';
    $('race-banner').hidden = !racing;

    // ---- tracks
    const mg = $('map-grid');
    mg.innerHTML = '';
    MAPS.forEach((map) => {
      const div = document.createElement('div');
      div.className = 'map-card' + (map.id === s.mapId ? ' selected' : '') + (isHost && !racing ? '' : ' readonly');
      const cv = document.createElement('canvas');
      cv.width = 320; cv.height = 200;
      R.drawMapPreview(cv, map);
      div.appendChild(cv);
      div.insertAdjacentHTML('beforeend',
        `<div class="mrow"><span class="mname">${esc(map.name)}</span>` +
        `<span class="mstars" title="Difficulty">${'●'.repeat(map.stars)}${'○'.repeat(5 - map.stars)}</span></div>` +
        `<div class="mdesc">${esc(map.desc)}</div>`);
      if (isHost && !racing) div.onclick = () => { A.sfx('click'); set({ mapId: map.id }); };
      mg.appendChild(div);
    });
    $('map-hint').textContent = isHost ? '' : `(host picks — ${mapById(s.mapId).name})`;

    // ---- cars
    const cg = $('car-grid');
    cg.innerHTML = '';
    CARS.forEach((car) => {
      const owner = lobby.players.find((p) => p.carId === car.id);
      const mine = owner && owner.id === myId;
      const div = document.createElement('div');
      div.className = 'car-card' + (mine ? ' selected' : owner ? ' taken' : '');
      div.title = `${car.name} — ${statsFor(car).label}`;
      div.appendChild(carCanvas(car));
      div.insertAdjacentHTML('beforeend', `<div class="owner">${owner ? esc(owner.name) : ''}</div>`);
      if (!owner && !racing) div.onclick = () => { A.sfx('click'); socket.emit('selectCar', { carId: car.id }); };
      cg.appendChild(div);
    });
    if (me) {
      const car = carById(me.carId), st = statsFor(car);
      const bar = (label, key) => {
        const vals = Object.values(BODIES).map((b) => b[key]);
        const lo = Math.min(...vals), hi = Math.max(...vals);
        const pct = 28 + 72 * ((st[key] - lo) / (hi - lo || 1));
        return `<span class="lbl">${label}</span><span class="bar"><i style="width:${pct.toFixed(0)}%"></i></span>`;
      };
      $('car-stats').innerHTML =
        `<div class="title">${esc(car.name)}<small>${esc(st.label)}</small></div>` +
        bar('Top speed', 'speed') + bar('Acceleration', 'accel') + bar('Handling', 'handling') +
        bar('Weight', 'weight') + bar('Off-road', 'offroad');
    }

    // ---- race setup
    const locked = !isHost || racing;
    const st = $('settings');
    st.innerHTML = '';
    const row = (label, node) => {
      const l = document.createElement('span');
      l.className = 'lbl'; l.textContent = label;
      st.appendChild(l); st.appendChild(node);
    };
    row('Mode', seg([['race', 'Grand Prix'], ['elimination', 'Elimination']], s.mode, (v) => set({ mode: v }), locked));
    row('Laps', seg(lobby.lapChoices.map((n) => [n, String(n)]), s.laps, (v) => set({ laps: v }), locked || s.mode === 'elimination'));
    row('Chaos events', seg([[true, 'On'], [false, 'Off']], s.chaos, (v) => set({ chaos: v }), locked));
    row('AI drivers', seg([0, 1, 2, 3, 4, 5, 6, 7].map((n) => [n, String(n)]), s.bots, (v) => set({ bots: v }), locked));
    row('AI skill', seg([['easy', 'Easy'], ['medium', 'Medium'], ['hard', 'Hard']], s.botSkill, (v) => set({ botSkill: v }), locked));
    const note = document.createElement('div');
    note.className = 'note';
    note.textContent = s.mode === 'elimination'
      ? 'Elimination: every 14 seconds the car in last place is decommissioned. Last one running wins.'
      : `Grand Prix: ${s.laps} lap${s.laps === 1 ? '' : 's'}, points for every finisher, +1 for fastest lap.` +
        (s.chaos ? ' Expect outages, freezes and surprise audits.' : '');
    st.appendChild(note);
    $('setup-hint').textContent = isHost ? '' : '(host decides)';

    // ---- drivers
    const total = lobby.players.length + lobby.botCount;
    $('player-count').textContent = `${total}/8 on the grid`;
    const pl = $('player-list');
    pl.innerHTML = '';
    lobby.players.forEach((p) => {
      const li = document.createElement('li');
      li.appendChild(carCanvas(carById(p.carId)));
      const tags = [];
      if (p.id === lobby.hostId) tags.push('<span class="tag host">HOST</span>');
      else tags.push(p.ready ? '<span class="tag ready">READY</span>' : '<span class="tag">NOT READY</span>');
      li.insertAdjacentHTML('beforeend', `<span class="pname">${esc(p.name)}${p.id === myId ? ' (you)' : ''}</span>${tags.join('')}`);
      pl.appendChild(li);
    });
    lobby.botNames.forEach((name) => {
      const li = document.createElement('li');
      li.className = 'bot';
      li.innerHTML = `<span style="font-size:20px;width:46px;text-align:center">🤖</span><span class="pname">${esc(name)}</span><span class="tag">${esc(s.botSkill.toUpperCase())} AI</span>`;
      pl.appendChild(li);
    });

    // ---- championship
    $('standings').innerHTML = standingsHtml(lobby.standings) ||
      `<div class="empty">No races yet. Points: ${POINTS.join(' · ')}, +1 for fastest lap. The points leader starts at the back.</div>`;
    $('btn-reset-standings').hidden = !(isHost && lobby.standings.length && !racing);

    // ---- actions
    const othersReady = lobby.players.filter((p) => p.id !== lobby.hostId).every((p) => p.ready);
    $('btn-ready').hidden = isHost;
    $('btn-ready').textContent = me && me.ready ? 'Not Ready' : 'Ready Up';
    $('btn-ready').disabled = racing;
    $('btn-start').hidden = !isHost;
    $('btn-start').disabled = racing || !othersReady;
    $('lobby-hint').textContent = racing ? 'Race in progress…'
      : isHost ? (othersReady ? (total === 1 ? 'Just you — add some AI drivers or share the invite link.' : 'Everyone is ready. Start when you are.') : 'Waiting for everyone to ready up…')
      : (me && me.ready ? 'Ready. Waiting for the host to start…' : 'Pick a car and ready up.');
  }

  function standingsHtml(list) {
    return (list || []).map((d, i) =>
      `<div class="row"><span class="rank">${i + 1}</span><span class="who">${d.bot ? '🤖 ' : ''}${esc(d.name)}</span>` +
      `<span class="wins">${d.wins ? d.wins + ' win' + (d.wins === 1 ? '' : 's') : ''}</span><span class="pts">${d.points}</span></div>`).join('');
  }

  $('btn-ready').onclick = () => { A.unlock(); A.sfx('click'); socket.emit('toggleReady'); };
  $('btn-start').onclick = () => { A.unlock(); socket.emit('startRace'); };
  $('btn-leave').onclick = () => {
    socket.emit('leaveRoom');
    lobby = null; race = null;
    A.music(false);
    showScreen('home');
  };
  $('btn-reset-standings').onclick = () => socket.emit('resetStandings');
  $('btn-watch').onclick = () => { A.unlock(); if (race) showScreen('game'); };
  $('btn-copy').onclick = () => {
    const url = `${location.origin}/?room=${lobby.code}`;
    const done = () => { $('btn-copy').textContent = 'Copied!'; setTimeout(() => { $('btn-copy').textContent = 'Copy invite link'; }, 1500); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done, () => window.prompt('Invite link', url));
    else window.prompt('Invite link', url);
  };
  $('btn-back-lobby').onclick = () => { showScreen('lobby'); renderLobby(); };

  // =========================================================================
  // RACE: networking
  // =========================================================================
  function newRace(info) {
    const roster = info.roster.map((r) => ({ ...r, car: carById(r.carId) }));
    return {
      info,
      map: mapById(info.mapId),
      roster,
      meIdx: roster.findIndex((r) => r.id === myId),
      snaps: [],
      clock: RTClock.create(),   // race time + adaptive render delay (js/clock.js)
      status: 'countdown',
      chaos: null,
      ink: null,
      boxesOff: new Set(),
      elimAt: 0,
      lastCount: null,
      feed: [],
      center: null,
      banner: null,
      hudAt: 0,
      boardKey: '',
    };
  }

  socket.on('raceStart', (info) => {
    race = newRace(info);
    R.resetRace();
    $('hud-feed').innerHTML = '';
    $('hud-banner').innerHTML = '';
    $('hud-center').innerHTML = '';
    if (info.spectate) {
      if (screen === 'lobby') renderLobby();
    } else {
      showScreen('game');
    }
  });

  socket.on('state', (snap) => {
    if (!race) return;
    race.clock.onSnapshot(snap.t, performance.now());
    race.snaps.push(snap);
    if (race.snaps.length > 40) race.snaps.shift();
    race.status = snap.st;
    race.boxesOff = new Set(snap.bx);
    race.elimAt = snap.el;
    if (snap.ch) {
      if (!race.chaos || race.chaos.k !== snap.ch[0] || race.chaos.until !== snap.ch[1]) {
        race.chaos = { k: snap.ch[0], until: snap.ch[1], start: snap.t };
      }
    } else if (race.chaos && snap.t > race.chaos.until) {
      race.chaos = null;
    }
    for (const e of snap.ev) onEvent(e, snap);
  });

  socket.on('raceOver', (data) => {
    lastOver = data;
    A.music(false);
    const delay = screen === 'game' ? 2400 : 200;
    setTimeout(() => {
      race = null;
      A.engine(0, false, 0);
      if (!lobby) return;
      renderResults();
      if (screen === 'game' || screen === 'lobby' || screen === 'results') showScreen('results');
      if (data.records && data.records.length) A.sfx('record');
    }, delay);
  });

  socket.on('disconnect', () => {
    lobby = null; race = null;
    A.music(false);
    showScreen('home');
    $('home-error').textContent = 'Disconnected from the server.';
  });
  // The handshake itself can be refused (too many connections from one address).
  socket.on('connect_error', (err) => {
    $('home-error').textContent = err && err.message === 'Too many connections'
      ? 'Too many connections from your network — close a tab and reload.'
      : 'Cannot reach the server — retrying…';
  });
  socket.on('connect', () => {
    if ($('home-error').textContent.startsWith('Cannot reach')) $('home-error').textContent = '';
  });

  // ---- events → sound, particles, feed --------------------------------------
  const nm = (i) => (race.roster[i] ? esc(race.roster[i].name) : '?');
  const isMe = (i) => i === race.meIdx;

  // Feed lines are appended (never re-rendered) so only the new one animates in.
  function addFeed(html, mine) {
    const el = document.createElement('div');
    el.className = 'line' + (mine ? ' me' : '');
    el.innerHTML = html;
    $('hud-feed').appendChild(el);
    race.feed.push({ el, until: performance.now() + 9000 });
    while (race.feed.length > 8) race.feed.shift().el.remove();
  }
  function setCenter(html, ms) {
    race.center = { html, until: performance.now() + ms };
    $('hud-center').innerHTML = html;
  }

  const SPIN_VERBS = { cab: 'sent to CAB review', oops: "OOPS'd", missile: 'rolled back', giant: 'flattened' };

  function onEvent(e, snap) {
    const P = (i) => snap.p[i] || { x: race.map.world.w / 2, y: race.map.world.h / 2 };
    const loud = (i) => (isMe(i) ? 1 : 0.35);
    switch (e.k) {
      case 'go':
        A.sfx('go');
        A.music(true);
        setCenter('<div class="big">GO!</div>', 900);
        break;
      case 'pickup': {
        const p = P(e.i);
        R.fx.ring(p.x, p.y, '#ffd60a');
        if (isMe(e.i)) { A.sfx('pickup'); R.fx.text(p.x, p.y - 34, `${ITEMS[e.it].icon} ${ITEMS[e.it].name}`, '#ffd60a'); }
        break;
      }
      case 'use': {
        const it = ITEMS[e.it], p = P(e.i);
        const hitMe = e.on.includes(race.meIdx);
        A.sfx(e.it, isMe(e.i) || hitMe ? 1 : 0.4);
        R.fx.text(p.x, p.y - 36, it.icon, '#fff', 22);
        let line = `<b>${nm(e.i)}</b> used ${it.icon} ${esc(it.name)}`;
        if (e.it === 'swap' && e.on.length) {
          line = `<b>${nm(e.i)}</b> 🔄 swapped places with <b>${nm(e.on[0])}</b>`;
          for (const i of [e.i, e.on[0]]) { R.fx.ring(P(i).x, P(i).y, '#22d3ee'); R.fx.puff(P(i).x, P(i).y, '#22d3ee', 14); }
        } else if (e.it === 'lock' && e.on.length) {
          line = `<b>${nm(e.i)}</b> 🔒 locked <b>${nm(e.on[0])}</b>`;
        } else if (e.it === 'missile' && e.on.length) {
          line = `<b>${nm(e.i)}</b> 🚀 launched a rollback at <b>${nm(e.on[0])}</b>`;
        } else if (e.it === 'oops' && e.on.length) {
          line = `<b>${nm(e.i)}</b> 💥 OOPS'd ${e.on.length} car${e.on.length === 1 ? '' : 's'}`;
        }
        if (e.it === 'freeze') for (const i of e.on) R.fx.puff(P(i).x, P(i).y, '#bfe8ff', 8);
        if (e.it === 'ink' && hitMe) race.ink = { seed: snap.t | 0, start: snap.t, until: snap.t + 5000 };
        if (e.it === 'shield' || e.it === 'giant' || e.it === 'auto') R.fx.ring(p.x, p.y, it.color);
        addFeed(line, isMe(e.i) || hitMe);
        if (hitMe && !isMe(e.i)) {
          const msg = { freeze: 'You are on ice!', ink: 'Ink on your screen!', swap: 'You got retrofitted!' }[e.it];
          if (msg) setCenter(`<div class="mid bad">${it.icon}</div><div class="sub">${msg}</div>`, 1400);
        }
        break;
      }
      case 'spin': {
        const p = P(e.i);
        R.fx.sparks(p.x, p.y, 16, '#ffd60a');
        R.fx.puff(p.x, p.y, '#d0d0d8', 8);
        A.sfx('spin', loud(e.i));
        if (isMe(e.i)) R.fx.shake(10);
        if (e.by >= 0 && e.by !== e.i) addFeed(`<b>${nm(e.i)}</b> was ${SPIN_VERBS[e.c] || 'spun'} by <b>${nm(e.by)}</b>`, isMe(e.i) || isMe(e.by));
        else if (e.c === 'cab') addFeed(`<b>${nm(e.i)}</b> walked into a CAB meeting`, isMe(e.i));
        break;
      }
      case 'locked': {
        const p = P(e.i);
        R.fx.ring(p.x, p.y, '#7ab5ff');
        A.sfx('lock', loud(e.i));
        if (e.by < 0) addFeed(`🔍 <b>${nm(e.i)}</b> is being audited`, isMe(e.i));
        break;
      }
      case 'rail': {
        R.fx.sparks(e.x, e.y, 6, '#e6e9ee');
        const mine = isMe(e.i);
        A.sfx('bump', mine ? Math.min(1, e.f / 300) : 0.15);
        if (mine) R.fx.shake(Math.min(8, e.f / 50));
        break;
      }
      case 'bump': {
        const a = P(e.a), b = P(e.b);
        R.fx.sparks((a.x + b.x) / 2, (a.y + b.y) / 2, 8, '#ffe9a8');
        const mine = isMe(e.a) || isMe(e.b);
        A.sfx('bump', mine ? Math.min(1, e.f / 300) : 0.2);
        if (mine) R.fx.shake(Math.min(9, e.f / 45));
        break;
      }
      case 'mini': {
        const p = P(e.i);
        R.fx.sparks(p.x, p.y, 14, e.l === 2 ? '#ff9a1f' : '#58c7ff');
        if (isMe(e.i)) A.sfx(e.l === 2 ? 'mini2' : 'mini1');
        break;
      }
      case 'pad': {
        const p = P(e.i);
        R.fx.sparks(p.x, p.y, 10, '#ef4d57');
        if (isMe(e.i)) A.sfx('pad');
        break;
      }
      case 'oil':
        if (isMe(e.i)) { A.sfx('oil'); setCenter('<div class="sub">Oil!</div>', 700); }
        break;
      case 'block': {
        const p = P(e.i);
        R.fx.ring(p.x, p.y, '#ffffff');
        A.sfx('block', loud(e.i));
        break;
      }
      case 'boom':
        R.fx.boom(e.x, e.y);
        A.sfx('boom', 0.6);
        break;
      case 'honk': {
        const p = P(e.i);
        A.sfx('honk', isMe(e.i) ? 0.8 : 0.5, 0.8 + (e.i % 5) * 0.09);
        R.fx.text(p.x, p.y - 36, '📣', '#fff', 20);
        break;
      }
      case 'reset':
        R.fx.puff(P(e.i).x, P(e.i).y, '#ffffff', 10);
        if (isMe(e.i)) A.sfx('reset');
        break;
      case 'lap':
        if (isMe(e.i)) {
          A.sfx(e.best && e.lap > 1 ? 'best' : 'lap');
          R.fx.text(P(e.i).x, P(e.i).y - 40, fmtLap(e.t) + (e.best && e.lap > 1 ? ' ★' : ''), e.best ? '#57cc3f' : '#fff', 18);
        }
        break;
      case 'final':
        if (isMe(e.i)) { A.sfx('final'); setCenter('<div class="mid warn">FINAL LAP</div>', 1600); }
        break;
      case 'finish': {
        const p = P(e.i);
        R.fx.confetti(p.x, p.y);
        addFeed(`🏁 <b>${nm(e.i)}</b> finished ${ordinal(e.pos)} — ${fmtTime(e.t)}`, isMe(e.i));
        if (isMe(e.i)) {
          A.sfx('finish');
          setCenter(`<div class="big">${ordinal(e.pos)}</div><div class="sub">${e.pos === 1 ? 'Change delivered to PROD!' : 'Across the line!'}</div>`, 4000);
        } else {
          A.sfx('lap', 0.4);
        }
        break;
      }
      case 'elim': {
        R.fx.boom(e.x, e.y, true);
        A.sfx('elim', isMe(e.i) ? 1 : 0.6);
        addFeed(`☠️ <b>${nm(e.i)}</b> was decommissioned`, isMe(e.i));
        if (isMe(e.i)) setCenter('<div class="mid bad">DECOMMISSIONED</div><div class="sub">You can keep watching.</div>', 3200);
        break;
      }
      case 'out':
        R.fx.puff(e.x, e.y, '#ffffff', 12);
        addFeed(`<b>${nm(e.i)}</b> left the race`, false);
        break;
      case 'chaos': {
        const c = CHAOS[e.c];
        A.sfx('chaos');
        R.fx.shake(8);
        race.banner = { until: performance.now() + Math.max(3200, Math.min(e.d, 5000)) };
        $('hud-banner').innerHTML = `<div class="chaos"><div class="t">${c.icon} ${esc(c.title)}</div><div class="s">${esc(c.sub)}</div></div>`;
        addFeed(`${c.icon} <b>${esc(c.title)}</b> — ${esc(c.sub)}`, false);
        break;
      }
      default:
        break;
    }
  }

  // ---- snapshot interpolation ----------------------------------------------
  function getView(now) {
    const sn = race.snaps;
    if (!sn.length) return null;
    const rt = race.clock.renderTime(now);
    let j = sn.length - 1;
    while (j > 0 && sn[j].t > rt) j--;
    const s0 = sn[j], s1 = sn[Math.min(sn.length - 1, j + 1)];
    const span = s1.t - s0.t;
    const f = span > 0 ? clamp((rt - s0.t) / span, 0, 1) : 0;

    const cars = race.roster.map((r, i) => {
      const a = s0.p[i], b = s1.p[i];
      let x = b.x, y = b.y, ang = b.a;
      if (Math.hypot(b.x - a.x, b.y - a.y) < 220) {
        x = a.x + (b.x - a.x) * f;
        y = a.y + (b.y - a.y) * f;
        ang = a.a + angNorm(b.a - a.a) * f;
      }
      return { i, x, y, a: ang, v: b.v, f: b.f, it: b.it, lap: b.lap, rk: b.rk, d: b.d, name: r.name, car: r.car, bot: r.bot, me: i === race.meIdx };
    });
    const missiles = s1.ms.map((m) => {
      const p = s0.ms.find((q) => q[0] === m[0]);
      return p ? [m[0], p[1] + (m[1] - p[1]) * f, p[2] + (m[2] - p[2]) * f, m[3]] : m;
    });

    let chaos = null;
    if (race.chaos) {
      const a = clamp(Math.min((rt - race.chaos.start) / 400, (race.chaos.until - rt) / 500), 0, 1);
      chaos = { k: race.chaos.k, a };
    }
    let ink = null;
    if (race.ink) {
      const a = clamp(Math.min((rt - race.ink.start) / 200, (race.ink.until - rt) / 900), 0, 1);
      if (rt > race.ink.until) race.ink = null; else ink = { seed: race.ink.seed, a };
    }
    return {
      map: race.map, cars, me: cars[race.meIdx] || null, boxesOff: race.boxesOff,
      hazards: s1.hz, missiles, chaos, ink, rt, status: s1.st,
    };
  }

  // ---- HUD -----------------------------------------------------------------
  function updateHud(view, now) {
    const info = race.info;
    const me = view.me;
    const racing = view.status === 'racing';
    const elim = info.mode === 'elimination';
    const n = view.cars.length;

    // countdown beeps + digits
    if (view.status === 'countdown') {
      const left = Math.ceil((info.t0 - view.rt) / 1000);
      if (left !== race.lastCount && left >= 1 && left <= 3) {
        race.lastCount = left;
        A.sfx('count');
        setCenter(`<div class="big">${left}</div>`, 1100);
      }
    }
    if (race.center && now > race.center.until) { race.center = null; $('hud-center').innerHTML = ''; }
    if (race.banner && now > race.banner.until) { race.banner = null; $('hud-banner').innerHTML = ''; }
    while (race.feed.length && now > race.feed[0].until) race.feed.shift().el.remove();

    // engine + tyre noise follow my car
    const driving = !!me && racing && !(me.f & (F.OUT | F.FINISHED));
    A.engine(me ? me.v : 0, driving, me && (me.d >= 1 || (me.f & F.SPIN)) ? 1 : 0, input.u ? 1 : input.d ? -1 : 0);

    if (now < race.hudAt) return;
    race.hudAt = now + 90;

    $('hud-time').textContent = fmtTime(racing || view.status === 'finished' ? view.rt - info.t0 : 0);
    if (me) {
      $('hud-lap').textContent = elim ? String(me.lap + 1) : `${Math.min(me.lap + 1, info.laps)}/${info.laps}`;
      $('hud-pos').textContent = `${ordinal(me.rk)} / ${n}`;
      const it = me.it ? ITEMS[me.it] : null;
      $('hud-item').textContent = it ? `${it.icon} ${it.name}` : '–';
      $('hud-item').style.color = it ? it.color : '';
      $('hud-item-pill').classList.toggle('has', !!it);
      $('t-item').classList.toggle('has', !!it);
    } else {
      $('hud-lap').textContent = elim ? '–' : String(info.laps);
      $('hud-pos').textContent = '–';
      $('hud-item').textContent = '–';
      $('hud-item-pill').classList.remove('has');
      $('t-item').classList.remove('has');
    }

    // leaderboard (rebuilt only when something visible changes)
    const order = view.cars.slice().sort((a, b) => a.rk - b.rk);
    const active = order.filter((c) => !(c.f & (F.OUT | F.FINISHED)));
    const dangerIdx = elim && racing && active.length > 1 ? active[active.length - 1].i : -1;
    const key = order.map((c) => `${c.i}:${c.f & (F.OUT | F.FINISHED)}:${c.it || ''}:${c.lap}:${c.i === dangerIdx}`).join('|');
    if (key !== race.boardKey) {
      race.boardKey = key;
      $('hud-board').innerHTML = order.map((c) => {
        const cls = ['row'];
        if (c.me) cls.push('me');
        if (c.f & F.OUT) cls.push('out');
        if (c.i === dangerIdx) cls.push('danger');
        const extra = (c.f & F.FINISHED) ? '🏁' : (c.f & F.OUT) ? '' : (c.it ? ITEMS[c.it].icon : '');
        return `<div class="${cls.join(' ')}"><span class="rk">${c.rk}</span>` +
          `<span class="dot" style="background:${c.car.color}"></span>` +
          `<span class="nm">${c.bot ? '🤖 ' : ''}${esc(c.name)}</span><span class="ex">${extra}</span></div>`;
      }).join('');
    }

    $('hud-elim').textContent = elim && racing && active.length > 1
      ? `☠️ Last place decommissioned in ${Math.max(0, Math.ceil((race.elimAt - view.rt) / 1000))}s` : '';

    let status = '';
    if (!me) status = '👀 Spectating';
    else if (me.f & F.OUT) status = '👀 You are out — spectating';
    else if (me.f & F.FINISHED) status = '🏁 Finished — waiting for the others';
    else if (me.f & F.WRONG) status = '↩️ WRONG WAY';
    else if (me.f & F.LOCKED) status = '🔒 Locked!';
    else if (me.f & F.OFF) status = touchMode ? 'Off track — tap ↺ to reset' : 'Off track — press R to reset';
    $('hud-status').textContent = status;

    const canExit = !!me && !(me.f & (F.OUT | F.FINISHED));
    $('btn-exit-race').textContent = canExit ? '✕ Exit' : '← Lobby';
  }

  // =========================================================================
  // RESULTS
  // =========================================================================
  function renderResults() {
    const d = lastOver;
    if (!d) return;
    const map = mapById(d.mapId);
    const mine = (r) => r.id === myId;
    $('results-title').textContent = `🏁 Race ${d.raceNo} — ${map.name}` + (d.mode === 'elimination' ? ' (Elimination)' : '');

    $('results-records').innerHTML = (d.records || []).map((r) =>
      `<div class="record">🏆 NEW ${r.type === 'lap' ? 'LAP' : `${r.laps}-LAP RACE`} RECORD — ${esc(r.name)} · ${r.type === 'lap' ? fmtLap(r.time) : fmtTime(r.time)}` +
      (r.prev ? ` <span style="font-weight:500">(was ${r.type === 'lap' ? fmtLap(r.prev) : fmtTime(r.prev)})</span>` : '') + '</div>').join('');
    // All-time standings need two or more people who actually drove.
    if (d.counted === false) {
      $('results-records').insertAdjacentHTML('beforeend',
        '<div class="soft-note">This race did not count toward the all-time Hall of Fame standings: that takes ' +
        'two or more people actually racing. Lap records still count, and so do the points in this room\'s championship.</div>');
    }

    const pod = $('podium');
    pod.innerHTML = '';
    [1, 0, 2].forEach((idx) => {
      const r = d.results[idx];
      if (!r) return;
      const step = document.createElement('div');
      step.className = `step p${idx + 1}`;
      step.appendChild(carCanvas(carById(r.carId), 240, 144));
      step.insertAdjacentHTML('beforeend', `<div class="who">${r.bot ? '🤖 ' : ''}${esc(r.name)}</div><div class="block">${idx + 1}</div>`);
      pod.appendChild(step);
    });

    const winner = d.results[0];
    const tbody = $('results-table').querySelector('tbody');
    tbody.innerHTML = d.results.map((r) => {
      const car = carById(r.carId);
      let time;
      if (r.finished && d.mode === 'race') time = r === winner ? fmtTime(r.time) : `+${((r.time - winner.time) / 1000).toFixed(1)}s`;
      else if (r.finished) time = 'Survivor';
      else if (r.out === 'elim') time = 'Decommissioned';
      else if (r.out === 'retired') time = 'Retired';
      else time = `Still on lap ${Math.min(r.laps + 1, d.laps)}`;
      return `<tr class="${mine(r) ? 'me' : ''}${r.pos === 1 ? ' first' : ''}">` +
        `<td>${r.pos}</td><td>${r.bot ? '🤖 ' : ''}${esc(r.name)}</td>` +
        `<td><span class="res-swatch" style="background:${car.color}"></span>${esc(car.name)}</td>` +
        `<td class="num">${time}</td><td class="num">${fmtLap(r.bestLap)}${r.fastest ? ' ★' : ''}</td>` +
        `<td class="num pts">${r.points ? '+' + r.points : '0'}</td></tr>`;
    }).join('');

    $('awards').innerHTML = (d.awards || []).map((a) => {
      const def = AWARDS[a.key];
      return def ? `<div class="award"><b>${def.icon} ${esc(def.title)}</b><span>${esc(a.name)} · ${esc(a.value)}</span></div>` : '';
    }).join('');
    $('results-standings').innerHTML = standingsHtml(d.standings);
  }

  // =========================================================================
  // INPUT
  // =========================================================================
  const input = { u: false, d: false, l: false, r: false, dr: false };
  const KEYMAP = {
    ArrowUp: 'u', KeyW: 'u', ArrowDown: 'd', KeyS: 'd',
    ArrowLeft: 'l', KeyA: 'l', ArrowRight: 'r', KeyD: 'r',
    ShiftLeft: 'dr', ShiftRight: 'dr', KeyX: 'dr',
  };
  const inRace = () => screen === 'game' && race && race.meIdx >= 0;

  // ---- touch controls ---------------------------------------------------------
  // Phones and tablets get on-screen controls that drive the same `input`
  // switches as the keyboard: a joystick for the left thumb (up = gas,
  // down = brake, left/right = steer, diagonals do both) and Drift, powerup
  // and horn for the right. ?touch=1 forces it on for testing.
  const touchMode = (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) || /[?&]touch=1\b/.test(location.search);
  function setInput(key, on) {
    if (input[key] === on) return;
    input[key] = on;
    socket.emit('input', input);
  }
  if (touchMode) {
    document.documentElement.classList.add('touch');
    const grab = (el, e) => { e.preventDefault(); A.unlock(); try { el.setPointerCapture(e.pointerId); } catch (err) { /* older browsers */ } };
    // hold button
    const drift = $('t-drift');
    const setDrift = (on) => { drift.classList.toggle('on', on); if (inRace() || !on) setInput('dr', on); };
    drift.addEventListener('pointerdown', (e) => { grab(drift, e); setDrift(true); });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) drift.addEventListener(ev, () => setDrift(false));
    // joystick: the knob follows the thumb, clamped to the ring. Each
    // direction switches on past a threshold of the ring's radius; gas
    // needs only a light push forward, brake a firmer pull back.
    const stick = $('t-stick'), knob = $('t-knob');
    const arrows = { u: stick.querySelector('.t-up'), d: stick.querySelector('.t-down'), l: stick.querySelector('.t-left'), r: stick.querySelector('.t-right') };
    const STEER_AT = 0.3, GAS_AT = 0.25, BRAKE_AT = 0.5;
    let stickId = null;
    const applyStick = (x, y) => {   // x, y in -1..1 (y down)
      knob.style.transform = `translate(${x * 40}px, ${y * 40}px)`;
      const want = { u: y < -GAS_AT, d: y > BRAKE_AT, l: x < -STEER_AT, r: x > STEER_AT };
      for (const k of ['u', 'd', 'l', 'r']) {
        arrows[k].classList.toggle('on', want[k]);
        if (inRace() || !want[k]) setInput(k, want[k]);
      }
    };
    const moveStick = (e) => {
      const r = stick.getBoundingClientRect();
      const rad = r.width / 2;
      let x = (e.clientX - (r.left + rad)) / rad, y = (e.clientY - (r.top + rad)) / rad;
      const m = Math.hypot(x, y);
      if (m > 1) { x /= m; y /= m; }
      applyStick(x, y);
    };
    stick.addEventListener('pointerdown', (e) => { grab(stick, e); stickId = e.pointerId; stick.classList.add('active'); moveStick(e); });
    stick.addEventListener('pointermove', (e) => { if (e.pointerId === stickId) moveStick(e); });
    for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      stick.addEventListener(ev, (e) => { if (e.pointerId !== stickId) return; stickId = null; stick.classList.remove('active'); applyStick(0, 0); });
    }
    // tap buttons
    const tap = (id, fn) => $(id).addEventListener('pointerdown', (e) => { e.preventDefault(); A.unlock(); if (inRace()) fn(); });
    tap('t-item', () => socket.emit('useItem'));
    tap('t-horn', () => socket.emit('honk'));
    tap('t-reset', () => socket.emit('resetCar'));
    tap('hud-item-pill', () => socket.emit('useItem'));
    $('hud-item-pill').querySelector('small').textContent = 'POWERUP · TAP';
    // no page scroll, pinch zoom or edge-swipe "back" while racing
    const stage = $('stage');
    stage.addEventListener('touchstart', (e) => { if (screen === 'game') e.preventDefault(); }, { passive: false });
    document.addEventListener('gesturestart', (e) => { if (screen === 'game') e.preventDefault(); });
  }
  // A phone reports stale sizes for a moment after it is turned, so measure
  // again a few times; and keep the screen awake during a race.
  window.addEventListener('orientationchange', () => { for (const ms of [0, 100, 300, 600, 1000, 2000]) setTimeout(() => R.resize(), ms); });
  if (window.visualViewport) window.visualViewport.addEventListener('resize', () => R.resize());
  function keepAwake(on) {
    if (!navigator.wakeLock) return;
    let wakeLock = keepAwake.lock || null;
    if (on && !wakeLock) navigator.wakeLock.request('screen').then((w) => { keepAwake.lock = w; w.addEventListener('release', () => { if (keepAwake.lock === w) keepAwake.lock = null; }); }).catch(() => { /* not allowed right now */ });
    if (!on && wakeLock) { wakeLock.release().catch(() => {}); keepAwake.lock = null; }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && screen === 'game') keepAwake(true); });

  function exitRace() {
    if (screen !== 'game') return;
    if (inRace()) {
      socket.emit('exitRace');
      Object.keys(input).forEach((k2) => { input[k2] = false; });
    }
    showScreen('lobby');
    renderLobby();
  }
  $('btn-exit-race').onclick = exitRace;

  function refreshSoundButton() {
    $('btn-sound').textContent = A.icon();
    $('btn-sound').title = `${A.label()} (M)`;
  }
  $('btn-sound').onclick = () => { A.unlock(); A.cycleMode(); refreshSoundButton(); $('btn-sound').blur(); };
  refreshSoundButton();

  window.addEventListener('keydown', (e) => {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (e.code === 'KeyM') { A.unlock(); A.cycleMode(); refreshSoundButton(); return; }
    if (screen !== 'game') return;
    if (e.code === 'Escape') { e.preventDefault(); exitRace(); return; }
    if (e.code === 'KeyV') { if (!e.repeat) setView3D(!want3D); return; }
    if (!inRace()) return;
    A.unlock();
    if (e.code === 'Space' || e.code === 'Enter') { e.preventDefault(); if (!e.repeat) socket.emit('useItem'); return; }
    if (e.code === 'KeyH') { if (!e.repeat) socket.emit('honk'); return; }
    if (e.code === 'KeyR') { if (!e.repeat) socket.emit('resetCar'); return; }
    const k2 = KEYMAP[e.code];
    if (!k2) return;
    e.preventDefault();
    if (!input[k2]) { input[k2] = true; socket.emit('input', input); }
  });
  window.addEventListener('keyup', (e) => {
    if (screen === 'game' && (e.code === 'Space' || e.code === 'Enter')) e.preventDefault();
    const k2 = KEYMAP[e.code];
    if (k2 && input[k2]) { input[k2] = false; socket.emit('input', input); }
  });
  window.addEventListener('blur', () => {
    if (Object.values(input).some(Boolean)) {
      Object.keys(input).forEach((k2) => { input[k2] = false; });
      socket.emit('input', input);
    }
  });

  // =========================================================================
  // MAIN LOOP
  // =========================================================================
  let last = performance.now();
  function frame(now) {
    const dt = Math.min(250, now - last);
    last = now;
    if (screen === 'game' && race) {
      const view = getView(now);
      if (view) {
        R.frame(view, dt, now);
        updateHud(view, now);
      }
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
  bootstrap();

  // Dev/test hooks (headless browsers never fire requestAnimationFrame).
  window.__rt = {
    frame: () => { const now = performance.now(); const dt = Math.min(250, now - last); last = now; if (screen === 'game' && race) { const v = getView(now); if (v) { R.frame(v, dt || 16, now); updateHud(v, now); } } },
    race: () => race,
    view3d: () => R3,
    lobby: () => lobby,
    screen: () => screen,
    heroTrack: (seconds) => { for (let t = 0; t < seconds; t += 1 / 60) heroTrack.step(1 / 60); heroTrack.draw(); },
  };
})();
