/* =============================================================================
 * rest-timer.js — one timer, visible from anywhere
 * =============================================================================
 *
 * WHY THIS EXISTS
 *
 * The Cronómetro used to be a SECTION (`client_clock`). Timing a rest set meant
 * navigating to it, which unmounted the program the client was reading — and
 * `initClockModule()` reset mode to CLOCK and zeroed the counters on every open,
 * so even coming back lost the count. A rest timer you cannot look away from is
 * not a rest timer.
 *
 * So the timer state moved OUT of the view. This file owns it; views subscribe.
 * The full Cronómetro section and the floating pill are two windows onto the same
 * state, and the program view can start a rest without navigating at all.
 *
 * THE ONE DESIGN DECISION THAT MATTERS: an ANCHOR, not a counter.
 *
 * The old code accumulated elapsed time inside a setInterval. That is wrong in
 * three ways that all bite a phone in a gym:
 *   - a backgrounded tab throttles timers to once a minute, or stops them, so the
 *     count silently falls behind the wall clock;
 *   - unmounting the view killed the interval and the count with it;
 *   - any missed tick is lost time, permanently.
 * Here the state stores `anchor` — an absolute epoch timestamp — and elapsed time
 * is DERIVED: `accum + (now - anchor)`. The interval only drives repainting, so a
 * dropped tick costs a frame, never a second. Lock the phone mid-set, come back
 * two minutes later, and the number is right because it was never being counted.
 *
 * That same property is what lets the state survive a page reload: an absolute
 * anchor is still meaningful after the JS context is gone.
 * ========================================================================== */
(function () {
  'use strict';

  var LS_KEY  = 'fbs_timer';
  var LS_POS  = 'fbs_timer_pos';
  var TICK_MS = 200;              // 5x finer than a MM:SS display needs; see below
  var GOLD    = '#FFDB89';

  // ── State ────────────────────────────────────────────────────────────────
  // mode:    'stopwatch' counts up, 'timer' counts down
  // running: whether `anchor` is live
  // anchor:  epoch ms of the last resume (meaningless when paused)
  // accum:   ms banked by previous runs (what a pause freezes)
  // totalMs: countdown length, 'timer' only
  // mode: 'stopwatch' | 'timer' | 'interval'
  var s = { mode: 'stopwatch', running: false, anchor: 0, accum: 0, totalMs: 60000 };

  // ── Interval ("do or die") configuration ─────────────────────────────────
  // A round is: activeSec of work, then activeRestSec, repeated `exercises`
  // times — with the final activeRest replaced by fullRestSec before the next
  // round starts. totalSec caps the whole session (0 = no cap).
  var cfg = { totalSec: 1800, activeSec: 30, activeRestSec: 15, fullRestSec: 60, exercises: 4 };

  // The phase is DERIVED from elapsed time, never stored. Same reason as the
  // anchor: a phase machine that advances on interval ticks drifts and breaks
  // when the phone sleeps, while arithmetic over an absolute elapsed value is
  // correct no matter how many ticks were missed.
  function roundDurSec() {
    return cfg.exercises * cfg.activeSec
         + Math.max(0, cfg.exercises - 1) * cfg.activeRestSec
         + cfg.fullRestSec;
  }

  // -> { phase, left, round, exercise, totalLeft, done }
  //    phase: 'active' | 'activeRest' | 'fullRest' | 'done'
  function phaseAt(ms) {
    var el = Math.floor(ms / 1000);
    var totalLeft = cfg.totalSec > 0 ? Math.max(0, cfg.totalSec - el) : null;
    if (cfg.totalSec > 0 && el >= cfg.totalSec) {
      return { phase: 'done', left: 0, round: 0, exercise: 0, totalLeft: 0, done: true };
    }
    var rd = roundDurSec();
    // A config with no duration at all would loop forever on zero — treat as done
    // rather than dividing by zero.
    if (rd <= 0) return { phase: 'done', left: 0, round: 0, exercise: 0, totalLeft: totalLeft, done: true };

    var round  = Math.floor(el / rd) + 1;
    var within = el % rd;
    for (var i = 1; i <= cfg.exercises; i++) {
      if (within < cfg.activeSec) {
        return { phase: 'active', left: cfg.activeSec - within, round: round, exercise: i, totalLeft: totalLeft, done: false };
      }
      within -= cfg.activeSec;
      if (i < cfg.exercises) {
        if (within < cfg.activeRestSec) {
          return { phase: 'activeRest', left: cfg.activeRestSec - within, round: round, exercise: i, totalLeft: totalLeft, done: false };
        }
        within -= cfg.activeRestSec;
      }
    }
    return { phase: 'fullRest', left: cfg.fullRestSec - within, round: round, exercise: cfg.exercises, totalLeft: totalLeft, done: false };
  }

  var PHASE_LABEL = { active: 'TRABAJA', activeRest: 'Descanso corto', fullRest: 'Descanso de ronda', done: 'Terminado' };

  var subs = [];
  var tickId = null;

  // localStorage can throw (Safari private mode) and can come back empty. The
  // timer must work regardless, so every access is guarded and failure is silent.
  function save() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(s)); } catch (e) { /* no-op */ }
  }
  function load() {
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (!raw) return;
      var o = JSON.parse(raw);
      if (!o || typeof o !== 'object') return;
      s.mode    = o.mode === 'timer' ? 'timer' : 'stopwatch';
      s.running = !!o.running;
      s.anchor  = Number(o.anchor)  || 0;
      s.accum   = Number(o.accum)   || 0;
      s.totalMs = Number(o.totalMs) || 60000;
      // A reload while running leaves a live anchor in the past, which is exactly
      // right — the elapsed value picks up where the wall clock says it should.
      // But an anchor in the FUTURE (clock change, restored backup) would read as
      // negative elapsed, so distrust it.
      if (s.running && (!s.anchor || s.anchor > Date.now())) { s.running = false; s.anchor = 0; }
    } catch (e) { /* corrupt blob — start clean */ }
  }

  function elapsed() {
    return s.accum + (s.running ? Math.max(0, Date.now() - s.anchor) : 0);
  }
  function remaining() { return Math.max(0, s.totalMs - elapsed()); }
  // What a display should show, whichever mode is active.
  function value() {
    if (s.mode === 'timer')    return remaining();
    if (s.mode === 'interval') return phaseAt(elapsed()).left * 1000;
    return elapsed();
  }

  function emit() {
    for (var i = 0; i < subs.length; i++) {
      try { subs[i](api); } catch (e) { console.error('timer subscriber failed:', e); }
    }
  }

  // The interval runs ONLY while the timer does. An idle pill costs nothing.
  function startTick() {
    if (tickId) return;
    tickId = setInterval(function () {
      // Countdown completion has to be detected HERE, not in a view: the whole
      // point is that the client is looking at their program when it fires.
      if (s.mode === 'timer' && remaining() <= 0) { complete(); return; }
      if (s.mode === 'interval') {
        var p = phaseAt(elapsed());
        if (p.done) { completeInterval(); return; }
        // A cue on entering each phase — the client is mid-burpee and is not
        // looking at the screen, which is the entire point of an interval timer.
        var key = p.round + ':' + p.exercise + ':' + p.phase;
        if (key !== lastPhaseKey) {
          if (lastPhaseKey !== null) cue(p.phase);
          lastPhaseKey = key;
        }
      }
      emit();
      // The pill is not a subscriber — it is rendered imperatively — so the tick
      // has to repaint it too. Without this the readout froze at its start value
      // while the timer underneath counted on correctly.
      render();
    }, TICK_MS);
  }
  function stopTick() { if (tickId) { clearInterval(tickId); tickId = null; } }

  // ── Completion: a sound, a buzz and a toast, in that order of reliability ──
  var audioCtx = null;
  var lastPhaseKey = null;

  // One tone generator for every cue, so phases are distinguishable by ear:
  // work starts high and double, rest is a single lower note, the end is a triple.
  function tone(freq, count, gap) {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var t0 = audioCtx.currentTime;
      for (var i = 0; i < count; i++) {
        var at = t0 + i * (gap || 0.18);
        var osc = audioCtx.createOscillator(), g = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        g.gain.setValueAtTime(0.0001, at);
        g.gain.exponentialRampToValueAtTime(0.25, at + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, at + 0.14);
        osc.connect(g); g.connect(audioCtx.destination);
        osc.start(at); osc.stop(at + 0.15);
      }
    } catch (e) { /* audio is a nicety, never a failure */ }
  }

  function cue(phase) {
    if (phase === 'active') { tone(1046, 2, 0.14); vibrate([90, 60, 90]); }
    else                    { tone(660, 1);        vibrate([140]); }
  }
  function vibrate(pattern) {
    try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (e) { /* no-op */ }
  }

  function beep() {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      // Created on a user gesture (start is always a tap) so iOS lets it play.
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var t = audioCtx.currentTime;
      [0, 0.18, 0.36].forEach(function (offset) {
        var osc = audioCtx.createOscillator(), g = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = 880;
        g.gain.setValueAtTime(0.0001, t + offset);
        g.gain.exponentialRampToValueAtTime(0.25, t + offset + 0.01);
        g.gain.exponentialRampToValueAtTime(0.0001, t + offset + 0.14);
        osc.connect(g); g.connect(audioCtx.destination);
        osc.start(t + offset); osc.stop(t + offset + 0.15);
      });
    } catch (e) { /* audio is a nicety, never a failure */ }
  }

  function complete() {
    s.running = false;
    s.accum   = s.totalMs;   // park exactly on zero remaining
    s.anchor  = 0;
    stopTick(); save(); emit();
    beep();
    try { if (navigator.vibrate) navigator.vibrate([120, 80, 120]); } catch (e) { /* no-op */ }
    // showToast lives in app.js and may not exist yet on a cold load.
    if (typeof window.showToast === 'function') window.showToast('¡Descanso terminado!', 'info');
    render();
  }

  function completeInterval() {
    stopTick();
    s.running = false;
    s.accum   = cfg.totalSec > 0 ? cfg.totalSec * 1000 : elapsed();
    s.anchor  = 0;
    lastPhaseKey = null;
    save(); emit();
    tone(880, 5, 0.22);
    vibrate([200, 100, 200, 100, 200]);
    if (typeof window.showToast === 'function') window.showToast('¡Entrenamiento completado!', 'success');
    render();
  }

  // ── Commands ─────────────────────────────────────────────────────────────
  function start(mode, totalMs) {
    if (mode && mode !== s.mode) { s.mode = mode; s.accum = 0; }
    if (typeof totalMs === 'number' && totalMs > 0) { s.totalMs = totalMs; s.accum = 0; }
    // Restarting a finished countdown should begin again, not sit on zero.
    if (s.mode === 'timer' && remaining() <= 0) s.accum = 0;
    s.running = true;
    s.anchor  = Date.now();
    startTick(); save(); emit(); render();
    if (!audioCtx) beepUnlock();
  }
  // Touch the AudioContext on the starting gesture so the completion beep is
  // allowed to play later, when there is no gesture to borrow.
  function beepUnlock() {
    try {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (AC && !audioCtx) { audioCtx = new AC(); if (audioCtx.state === 'suspended') audioCtx.resume(); }
    } catch (e) { /* no-op */ }
  }
  function pause() {
    if (!s.running) return;
    s.accum   = elapsed();   // bank it before dropping the anchor
    s.running = false;
    s.anchor  = 0;
    stopTick(); save(); emit(); render();
  }
  function toggle() { s.running ? pause() : start(); }
  function reset() {
    s.running = false; s.anchor = 0; s.accum = 0;
    stopTick(); save(); emit(); render();
  }
  function setTotal(ms) {
    s.totalMs = Math.max(1000, Number(ms) || 0);
    if (s.mode === 'timer') s.accum = 0;
    save(); emit(); render();
  }
  function setMode(mode) {
    s.mode = mode === 'timer' ? 'timer' : 'stopwatch';
    reset();
  }

  function fmt(ms) {
    var total = Math.max(0, Math.floor(ms / 1000));
    var h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = total % 60;
    var p = function (n) { return String(n).padStart(2, '0'); };
    return h > 0 ? h + ':' + p(m) + ':' + p(sec) : p(m) + ':' + p(sec);
  }

  // ── The floating pill ────────────────────────────────────────────────────
  // Built once, parked on <body> — NOT inside the content container, because
  // updateContent() replaces that container's innerHTML on every navigation and
  // would take the pill with it.
  var el = null, collapsed = false;

  function injectStyles() {
    if (document.getElementById('fbs-timer-styles')) return;
    var st = document.createElement('style');
    st.id = 'fbs-timer-styles';
    st.textContent = [
      '#fbs-timer-pill{position:fixed;z-index:9000;right:16px;bottom:calc(16px + env(safe-area-inset-bottom));',
      'display:none;align-items:center;gap:8px;padding:8px 10px;border-radius:9999px;',
      'background:rgba(3,3,3,.92);border:1px solid rgba(255,219,137,.35);color:' + GOLD + ';',
      'box-shadow:0 8px 24px rgba(0,0,0,.55);backdrop-filter:blur(8px);',
      'font-family:inherit;touch-action:none;user-select:none;cursor:grab;max-width:calc(100vw - 32px)}',
      '#fbs-timer-pill.on{display:flex}',
      '#fbs-timer-pill.dragging{cursor:grabbing}',
      '#fbs-timer-pill .t{font-weight:800;font-variant-numeric:tabular-nums;font-size:17px;letter-spacing:.5px;min-width:62px;text-align:center}',
      '#fbs-timer-pill button{background:transparent;border:0;color:' + GOLD + ';padding:6px;line-height:1;',
      'cursor:pointer;border-radius:9999px;font-size:13px;min-width:30px;min-height:30px}',
      '#fbs-timer-pill button:hover{background:rgba(255,219,137,.14)}',
      // Apple asks for a 44px touch target, but a 44px BUTTON would make the
      // pill 290px wide on a small phone — and the whole point of the pill is
      // that it does not obstruct the workout underneath. So the target grows
      // without the pill growing: an invisible 44x44 box centred on each
      // button, which is the CSS equivalent of React Native's hitSlop. The
      // pill itself keeps `touch-action:none` for dragging, and these boxes
      // sit inside it, so they do not steal the drag.
      '#fbs-timer-pill button{position:relative}',
      // Vertically it takes the full 44px; horizontally it grows only into the
      // 8px gap between buttons, because two 44px-wide boxes on 30px buttons
      // would OVERLAP and a tap on the right edge of Pause would land on
      // Reset. Half the gap each way is the most that is safe.
      '#fbs-timer-pill button::after{content:"";position:absolute;top:50%;left:50%;',
      'width:calc(100% + 8px);height:44px;transform:translate(-50%,-50%)}',
      '#fbs-timer-pill .col{display:flex;flex-direction:column;align-items:center;line-height:1.05}',
      '#fbs-timer-pill .ph{font-size:9px;font-weight:800;letter-spacing:1px;text-transform:uppercase;opacity:.75;display:none}',
      '#fbs-timer-pill.interval .ph{display:block}',
      // Work is loud, rest is quiet — readable at a glance from the floor.
      '#fbs-timer-pill.work{border-color:rgba(255,219,137,.9);box-shadow:0 0 0 2px rgba(255,219,137,.18),0 8px 24px rgba(0,0,0,.55)}',
      '#fbs-timer-pill.rest{border-color:rgba(125,211,252,.55)}',
      '#fbs-timer-pill.rest .ph,#fbs-timer-pill.rest .t{color:#7DD3FC}',
      '#fbs-timer-pill.mini .col,#fbs-timer-pill.mini .hide-mini{display:none}',
      '#fbs-timer-pill.mini{padding:8px}',
      // The pill floats over the scroll area, so give the content room to scroll
      // clear of it. Without this the last exercise row sits under the pill and
      // cannot be read — which is the obstruction this feature exists to avoid.
      'body.fbs-timer-on #main-content{padding-bottom:76px}',
      '@media (max-width:640px){#fbs-timer-pill{right:12px;bottom:calc(76px + env(safe-area-inset-bottom))}}',
    ].join('');
    document.head.appendChild(st);
  }

  function build() {
    if (el) return el;
    injectStyles();
    el = document.createElement('div');
    el.id = 'fbs-timer-pill';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'off');     // a value changing 5x/second must not be announced
    el.innerHTML =
      '<button class="grip hide-mini" title="Contraer" aria-label="Contraer">' +
        '<i class="fas fa-chevron-right"></i></button>' +
      '<span class="col"><span class="ph"></span><span class="t">00:00</span></span>' +
      '<button class="pp" title="Pausar / continuar" aria-label="Pausar o continuar"><i class="fas fa-pause"></i></button>' +
      '<button class="rs hide-mini" title="Reiniciar" aria-label="Reiniciar"><i class="fas fa-rotate-left"></i></button>' +
      '<button class="xx hide-mini" title="Cerrar" aria-label="Cerrar"><i class="fas fa-xmark"></i></button>';
    document.body.appendChild(el);

    el.querySelector('.pp').addEventListener('click', function (e) { e.stopPropagation(); toggle(); });
    el.querySelector('.rs').addEventListener('click', function (e) { e.stopPropagation(); reset(); });
    el.querySelector('.xx').addEventListener('click', function (e) { e.stopPropagation(); reset(); });
    el.querySelector('.grip').addEventListener('click', function (e) {
      e.stopPropagation(); collapsed = !collapsed; render();
    });
    // Tapping the readout opens the full Cronómetro, for mode switching and presets.
    el.querySelector('.t').addEventListener('click', function () {
      if (collapsed) { collapsed = false; render(); return; }
      location.hash = '#/client_clock';
    });
    el.addEventListener('click', function () { if (collapsed) { collapsed = false; render(); } });

    makeDraggable(el);
    restorePos(el);
    return el;
  }

  // Dragging: a client holding a phone one-handed needs to move the pill off
  // whatever it happens to be covering. Position is kept in px from the bottom-
  // right and clamped on restore, so a window resize can never strand it.
  function makeDraggable(node) {
    var sx = 0, sy = 0, sr = 0, sb = 0, drag = false, moved = false;
    node.addEventListener('pointerdown', function (e) {
      if (e.target.closest('button')) return;
      drag = true; moved = false;
      sx = e.clientX; sy = e.clientY;
      var r = node.getBoundingClientRect();
      sr = window.innerWidth  - r.right;
      sb = window.innerHeight - r.bottom;
      node.classList.add('dragging');
      try { node.setPointerCapture(e.pointerId); } catch (err) { /* no-op */ }
    });
    node.addEventListener('pointermove', function (e) {
      if (!drag) return;
      var dx = e.clientX - sx, dy = e.clientY - sy;
      if (Math.abs(dx) > 3 || Math.abs(dy) > 3) moved = true;
      var right  = Math.min(Math.max(4, sr - dx), window.innerWidth  - 60);
      var bottom = Math.min(Math.max(4, sb - dy), window.innerHeight - 60);
      node.style.right  = right + 'px';
      node.style.bottom = bottom + 'px';
    });
    function end() {
      if (!drag) return;
      drag = false;
      node.classList.remove('dragging');
      if (moved) { try { localStorage.setItem(LS_POS, JSON.stringify({ r: node.style.right, b: node.style.bottom })); } catch (e) {} }
    }
    node.addEventListener('pointerup', end);
    node.addEventListener('pointercancel', end);
  }

  function restorePos(node) {
    try {
      var o = JSON.parse(localStorage.getItem(LS_POS) || 'null');
      if (!o) return;
      var r = parseInt(o.r, 10), b = parseInt(o.b, 10);
      if (isFinite(r)) node.style.right  = Math.min(r, Math.max(4, window.innerWidth  - 60)) + 'px';
      if (isFinite(b)) node.style.bottom = Math.min(b, Math.max(4, window.innerHeight - 60)) + 'px';
    } catch (e) { /* no-op */ }
  }

  // Show the pill whenever the timer has something to say, EXCEPT on the full
  // Cronómetro section — two readouts of the same number on one screen is noise.
  function shouldShow() {
    if ((location.hash || '').indexOf('client_clock') !== -1) return false;
    return s.running || elapsed() > 0;
  }

  function render() {
    var on = shouldShow();
    document.body.classList.toggle('fbs-timer-on', on);
    if (!on) { if (el) el.classList.remove('on'); return; }
    var node = build();
    node.classList.toggle('on', true);
    node.classList.toggle('mini', collapsed);
    var isInterval = s.mode === 'interval';
    node.classList.toggle('interval', isInterval);
    if (isInterval) {
      var p = phaseAt(elapsed());
      node.classList.toggle('work', p.phase === 'active');
      node.classList.toggle('rest', p.phase !== 'active');
      var ph = node.querySelector('.ph');
      ph.textContent = p.phase === 'active'
        ? 'R' + p.round + ' · ' + p.exercise + '/' + cfg.exercises
        : (p.phase === 'fullRest' ? 'RONDA ' + p.round : 'DESCANSO');
      node.querySelector('.t').textContent = fmt(p.left * 1000);
    } else {
      node.classList.remove('work', 'rest');
      node.querySelector('.t').textContent = fmt(value());
    }
    node.querySelector('.pp').innerHTML  = '<i class="fas fa-' + (s.running ? 'pause' : 'play') + '"></i>';
    node.querySelector('.grip').innerHTML = '<i class="fas fa-chevron-' + (collapsed ? 'left' : 'right') + '"></i>';
  }

  // ── Boot ─────────────────────────────────────────────────────────────────
  load();
  try {
    var savedCfg = JSON.parse(localStorage.getItem('fbs_timer_cfg') || 'null');
    if (savedCfg) cfg = sanitiseCfgBoot(savedCfg);
  } catch (e) { /* keep defaults */ }
  // sanitiseCfg is defined below this point in source order; this thin wrapper
  // exists so boot-time restore does not depend on hoisting a function
  // expression that has not been assigned yet.
  function sanitiseCfgBoot(c) { return sanitiseCfg(c); }

  var api = {
    get state() { return { mode: s.mode, running: s.running, totalMs: s.totalMs }; },
    elapsed: elapsed, remaining: remaining, value: value, fmt: fmt,
    isRunning: function () { return s.running; },
    mode: function () { return s.mode; },
    total: function () { return s.totalMs; },
    start: start, pause: pause, toggle: toggle, reset: reset,
    setTotal: setTotal, setMode: setMode,
    render: render,
    // Interval mode
    startInterval: startInterval,
    setConfig: setConfig,
    getConfig: getConfig,
    phase: function () { return phaseAt(elapsed()); },
    phaseLabel: function (p) { return PHASE_LABEL[p] || ''; },
    roundDurSec: roundDurSec,
    plannedSec: plannedSec,
    subscribe: function (fn) { subs.push(fn); return function () { subs = subs.filter(function (f) { return f !== fn; }); }; },
  };
  // ── Interval commands & config ───────────────────────────────────────────
  function sanitiseCfg(c) {
    var snap5 = function (v, lo, hi, d) {
      var n = Number(v);
      if (!isFinite(n)) return d;
      return Math.min(hi, Math.max(lo, Math.round(n / 5) * 5));
    };
    return {
      totalSec:      Number(c && c.totalSec) === 0 ? 0 : snap5(c && c.totalSec, 60, 10800, 1800),
      activeSec:     snap5(c && c.activeSec,     5, 3600, 30),
      activeRestSec: snap5(c && c.activeRestSec, 0, 3600, 15),
      fullRestSec:   snap5(c && c.fullRestSec,   0, 3600, 60),
      exercises:     Math.min(30, Math.max(1, Math.round(Number(c && c.exercises) || 4))),
    };
  }
  function setConfig(c) { cfg = sanitiseCfg(c); try { localStorage.setItem('fbs_timer_cfg', JSON.stringify(cfg)); } catch (e) {} emit(); render(); }
  function getConfig() { return { totalSec: cfg.totalSec, activeSec: cfg.activeSec, activeRestSec: cfg.activeRestSec, fullRestSec: cfg.fullRestSec, exercises: cfg.exercises }; }
  function startInterval(c) {
    if (c) cfg = sanitiseCfg(c);
    try { localStorage.setItem('fbs_timer_cfg', JSON.stringify(cfg)); } catch (e) {}
    s.mode = 'interval';
    s.accum = 0;
    lastPhaseKey = null;
    beepUnlock();
    s.running = true;
    s.anchor = Date.now();
    startTick(); save(); emit(); render();
    cue('active');           // the first work phase starts immediately
    lastPhaseKey = null;     // let the tick establish the baseline key
  }
  // Total planned length, for showing the client what they just signed up for.
  function plannedSec() {
    var rd = roundDurSec();
    if (cfg.totalSec > 0) return cfg.totalSec;
    return rd;
  }

  window.FbsTimer = api;

  function boot() {
    render();
    if (s.running) startTick();
    // The pill hides itself on the Cronómetro section, so it re-evaluates on
    // every navigation.
    window.addEventListener('hashchange', render);
    // Coming back from a locked screen: repaint immediately rather than waiting
    // for the next tick, so the number is never visibly stale.
    document.addEventListener('visibilitychange', function () { if (!document.hidden) { emit(); render(); } });
    window.addEventListener('resize', function () { if (el) restorePos(el); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
