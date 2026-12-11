/*
 * PTZ control for Micro VMS
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * A tile shows its PTZ button (in the tab with snapshot and sound) only if
 *   1. the device supports PTZ (Properties.PTZ.PTZ=yes),
 *   2. the logged-in user may control PTZ (group "ptz" or admin), and
 *   3. the tile's channel offers PTZ commands (ptz.cgi?info=1&camera=N).
 * The button opens the PTZ card above that tab. Keys, the wheel and a USB
 * joystick steer the selected tile even without the card; a click into the
 * picture and the frame drag additionally need the open card.
 *
 * Control: /axis-cgi/com/ptz.cgi (VAPIX PTZ API) on the selected channel
 *   - pad / W A S D / arrow keys / joystick -> continuouspantiltmove (hold)
 *   - zoom buttons / Q E / joystick twist  -> continuouszoommove (hold)
 *   - click in live image   -> center=x,y (with imagewidth/imageheight)
 *   - wheel in live image   -> areazoom=x,y,z
 *   - frame dragged in the picture -> areazoom onto that area
 *   - home, presets         -> move=home, gotoserverpresetname
 * Without a selected tile nothing steers. Disabled during playback.
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const { t } = window.I18N;
  const ui = () => window.MicroVms;
  // Without a login no credentials: a refused request must not open the login dialog.
  const credentials = () => ui()?.credentials?.() || 'same-origin';

  const ptz = {
    allowed: null,          // Promise<boolean>: device + user rights
    enabled: false,         // PTZ usable on the current channel
    live: true,
    camera: null,           // VAPIX camera number currently controlled
    commands: new Set(),
    applySeq: 0,
    openTile: null,         // tile index whose tab holds the open card
    cache: new Map(),       // camera -> Promise<Set> of its PTZ commands
    tilesSeq: 0,
  };

  // Held pan/zoom keys, and the frame drag a mode or tile change has to cancel.
  const panKeys = new Set();
  const zoomKeys = new Set();
  let lastPan = '';
  let lastZoom = 0;
  let cancelDrag = null;

  const tileEl = (index, name) => $(index === 0 ? name : name + (index + 1));
  const USABLE = ['continuouspantiltmove', 'continuouszoommove', 'center', 'areazoom', 'gotoserverpresetname'];
  const usable = (cmds) => USABLE.some((c) => cmds.has(c));

  // ------------------------------------------------------------ Requests

  async function ptzRequest(params, camera = ptz.camera) {
    const p = new URLSearchParams(Object.assign({ camera: String(camera || 1) }, params));
    const res = await fetch(`/axis-cgi/com/ptz.cgi?${p}`, { credentials: credentials(), cache: 'no-store' });
    const text = res.status === 204 ? '' : await res.text();
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
    if (/^\s*Error/i.test(text)) throw new Error(text.trim());
    return text;
  }

  function send(params, { force = false, camera = ptz.camera } = {}) {
    if ((!ptz.enabled && !force) || (!ptz.live && !force)) return Promise.resolve();
    // A stop on release is not input; only a real command lights the tile icon.
    if (params.continuouspantiltmove !== '0,0' && params.continuouszoommove !== '0') touchTile();
    return ptzRequest(params, camera).catch((e) => ui() && ui().toast(t('ptz.error', { msg: e.message }), true));
  }

  // ------------------------------------------------------------ Rights

  async function deviceHasPtz() {
    try {
      const res = await fetch('/axis-cgi/param.cgi?action=list&group=Properties.PTZ.PTZ',
        { credentials: credentials(), cache: 'no-store' });
      if (!res.ok) return false;
      return /Properties\.PTZ\.PTZ=yes/i.test(await res.text());
    } catch (e) { return false; }
  }

  /** Groups of the logged-in user, e.g. "root\nadmin operator viewer ptz". null = unknown. */
  async function userGroups() {
    try {
      const res = await fetch('/axis-cgi/usergroup.cgi', { credentials: credentials(), cache: 'no-store' });
      if (!res.ok) return null;
      const lines = (await res.text()).trim().split(/\r?\n/);
      if (lines.length < 2) return null;
      return new Set(lines.slice(1).join(' ').toLowerCase().split(/[\s,]+/).filter(Boolean));
    } catch (e) { return null; }
  }

  async function checkAccess() {
    // Ask only once it is known whether to send the login (ADR 0025).
    await ui()?.access?.();
    if (!(await deviceHasPtz())) return false;
    const groups = await userGroups();
    if (groups) return groups.has('ptz') || groups.has('admin');
    // Fallback: harmless query that only works with PTZ rights
    try { return /pan=|zoom=/i.test(await ptzRequest({ query: 'position' }, 1)); } catch (e) { return false; }
  }

  /** Commands available on a channel; empty set = no PTZ on this channel. */
  async function channelCommands(camera) {
    const cmds = new Set();
    try {
      const text = await ptzRequest({ info: '1' }, camera);
      text.split(/\r?\n/).forEach((l) => {
        const m = l.trim().match(/^([a-z]+)/i);
        if (m) cmds.add(m[1].toLowerCase());
      });
    } catch (e) { /* error -> no PTZ on this channel */ }
    return cmds;
  }

  /** Asked once per channel; a failed query is not cached. */
  function commandsOf(camera) {
    if (!ptz.cache.has(camera)) {
      const query = channelCommands(camera);
      ptz.cache.set(camera, query);
      query.then((cmds) => { if (!cmds.size) ptz.cache.delete(camera); });
    }
    return ptz.cache.get(camera);
  }

  const supports = (cmd) => ptz.commands.has(cmd);

  async function loadPresets() {
    const sel = $('ptzPreset');
    sel.innerHTML = '';
    const camera = ptz.camera;
    try {
      const text = await ptzRequest({ query: 'presetposall' }, camera);
      if (camera !== ptz.camera) return;
      const presets = [];
      // Response may contain several cameras; take the block of ours (or the only one)
      let current = null;
      text.split(/\r?\n/).forEach((l) => {
        const h = l.match(/camera\s+(\d+)/i);
        if (h) { current = Number(h[1]); return; }
        const m = l.match(/^presetposno(\d+)=(.*)$/);
        if (m && (current == null || current === camera)) presets.push({ no: Number(m[1]), name: m[2].trim() });
      });
      presets.sort((a, b) => a.no - b.no);
      if (!presets.length) {
        sel.innerHTML = `<option value="">${t('ptz.noPresets')}</option>`;
        return;
      }
      for (const p of presets) {
        const o = document.createElement('option');
        o.value = p.name;
        o.textContent = `${p.no}: ${p.name}`;
        sel.appendChild(o);
      }
    } catch (e) {
      sel.innerHTML = `<option value="">${t('ptz.presetsUnavailable')}</option>`;
    }
  }

  // ------------------------------------------------------------ Movement

  const speed = () => Number($('ptzSpeed').value) || 50;
  /** Pan and zoom move independently, so one stop never cuts the other axis. */
  const moving = { pan: false, zoom: false };

  function startPanTilt(dx, dy) {
    const s = speed();
    const len = Math.hypot(dx, dy);
    const scale = len > 1 ? 1 / len : 1;   // a diagonal keeps the same speed
    moving.pan = true;
    touchIndicator(dx, dy);
    send({ continuouspantiltmove: `${Math.round(dx * scale * s)},${Math.round(dy * scale * s)}` });
  }
  function startZoom(dir) {
    moving.zoom = true;
    touchIndicator(0, 0, Math.sign(dir));
    send({ continuouszoommove: String(Math.round(dir * speed())) });
  }
  /** Always sends the stop, even when PTZ was just disabled (mode/channel change). */
  function stopPan() {
    if (!moving.pan) return;
    moving.pan = false;
    send({ continuouspantiltmove: '0,0' }, { force: true });
    armIndicators();                 // the 500 ms tail starts when the input ends
  }
  function stopZoom() {
    if (!moving.zoom) return;
    moving.zoom = false;
    send({ continuouszoommove: '0' }, { force: true });
    armIndicators();
  }
  function stopAll() {
    if (ptz.camera == null) return;
    stopPan();
    stopZoom();
  }

  function bindHold(el, start, stop) {
    let down = false;
    el.addEventListener('pointerdown', (ev) => {
      ev.preventDefault();
      el.setPointerCapture(ev.pointerId);
      if (down) return;
      down = true;
      litHolds++;
      start();
    });
    const end = () => {
      if (!down) return;
      down = false;
      litHolds = Math.max(0, litHolds - 1);
      stop();
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('lostpointercapture', end);
  }

  // Click position in the video element -> pixel in the stream (object-fit: contain)
  function videoPoint(ev, clamp = false) {
    const v = ev.currentTarget;
    const vw = v.videoWidth; const vh = v.videoHeight;
    if (!vw || !vh) return null;
    const r = v.getBoundingClientRect();
    const scale = Math.min(r.width / vw, r.height / vh);
    const ox = (r.width - vw * scale) / 2;
    const oy = (r.height - vh * scale) / 2;
    const x = (ev.clientX - r.left - ox) / scale;
    const y = (ev.clientY - r.top - oy) / scale;
    if (clamp) return { x: Math.round(Math.max(0, Math.min(vw, x))), y: Math.round(Math.max(0, Math.min(vh, y))), w: vw, h: vh };
    if (x < 0 || y < 0 || x > vw || y > vh) return null;
    return { x: Math.round(x), y: Math.round(y), w: vw, h: vh };
  }

  // ------------------------------------------------------------ UI

  const active = () => ptz.enabled && ptz.live;
  /** The selected tile is the PTZ target; with no selection the keys stay quiet. */
  const selected = () => Boolean(ui() && ui().selected && ui().selected());
  /** Keys, wheel and joystick steer the selected tile; the card is not needed. */
  const keyControl = () => active() && selected();
  /** Picture clicks and the frame drag need the open card (a click also selects). */
  const steering = () => keyControl() && ptz.openTile != null;
  const activeIndex = () => (ui() && ui().activeTile ? ui().activeTile() : 0);

  function setLive(live) {
    ptz.live = live;
    if (!live) stopAll();
    $('ptzCard').classList.toggle('disabled', !live);
    $('ptzHint').textContent = live ? '' : t('ptz.onlyLive');
    const videos = (ui() && ui().videos && ui().videos()) || [$('video')];
    for (const video of videos) video.classList.remove('ptz-active');
    const current = (ui() && ui().activeVideo && ui().activeVideo()) || $('video');
    if (current) current.classList.toggle('ptz-active', steering() && $('ptzClickCenter').checked);
    startPad();
  }

  function setButton(index, open) {
    const btn = tileEl(index, 'tilePtz');
    if (!btn) return;
    btn.setAttribute('aria-expanded', String(open));
    const text = t(open ? 'ptz.hide' : 'ptz.show');
    btn.dataset.tip = text;
    btn.setAttribute('aria-label', text);
  }

  // ------------------------------------------------------------ Indicators

  // Blue marks stay on while inputs keep coming and fade 500 ms after the last one.
  const LIT_MS = 500;
  const lit = { x: 0, y: 0, zoom: 0, any: false, home: false };
  let litTimer = null;
  let litHolds = 0;                  // pad/zoom buttons held with the pointer

  /** Any input still held keeps the marks from fading. */
  function inputHeld() {
    return panKeys.size > 0 || zoomKeys.size > 0 || litHolds > 0
      || Boolean(pad.x || pad.y || pad.z);
  }

  /** The pad button that matches a direction best (cardinals and diagonals). */
  function nearestPad(x, y) {
    const len = Math.hypot(x, y);
    if (!len) return null;
    let best = null;
    let bestDot = -Infinity;
    document.querySelectorAll('#ptzPad [data-dir]').forEach((btn) => {
      const [bx, by] = btn.dataset.dir.split(',').map(Number);
      const dot = (x * bx + y * by) / (len * Math.hypot(bx, by));
      if (dot > bestDot) { bestDot = dot; best = btn; }
    });
    return best;
  }

  function paintIndicators() {
    const index = ptz.openTile != null ? ptz.openTile : activeIndex();
    const icon = index == null ? null : tileEl(index, 'tilePtz');
    icon?.classList.toggle('ptz-lit', lit.any);
    const pad = nearestPad(lit.x, lit.y);
    document.querySelectorAll('#ptzPad [data-dir]').forEach((btn) => {
      btn.classList.toggle('ptz-lit', btn === pad);
    });
    $('ptzZoomIn')?.classList.toggle('ptz-lit', lit.zoom > 0);
    $('ptzZoomOut')?.classList.toggle('ptz-lit', lit.zoom < 0);
    $('ptzHome')?.classList.toggle('ptz-lit', lit.home);
  }

  function armIndicators() {
    clearTimeout(litTimer);
    litTimer = setTimeout(fadeIndicators, LIT_MS);
  }

  function fadeIndicators() {
    litTimer = null;
    if (inputHeld()) { armIndicators(); return; }
    lit.x = 0; lit.y = 0; lit.zoom = 0; lit.any = false; lit.home = false;
    paintIndicators();
  }

  /** A directional input (key, stick, pad button) updates the marks. */
  function touchIndicator(x, y, zoom = 0) {
    if (x || y) { lit.x = x; lit.y = y; }
    if (zoom) lit.zoom = zoom;
    lit.any = true;
    paintIndicators();
    armIndicators();
  }

  /** A command without a direction (center, preset) still lights the tile icon. */
  function touchTile() {
    lit.any = true;
    paintIndicators();
    armIndicators();
  }

  /** Home is a one-shot: light its button for the same 500 ms. */
  function touchHome() {
    lit.home = true;
    touchTile();
  }

  function closeCard() {
    if (ptz.openTile != null) setButton(ptz.openTile, false);
    ptz.openTile = null;
    stopKeyRepeat();
    panKeys.clear();
    zoomKeys.clear();
    lastPan = '';
    lastZoom = 0;
    clearTimeout(litTimer);
    litTimer = null;
    lit.x = 0; lit.y = 0; lit.zoom = 0; lit.any = false; lit.home = false;
    litHolds = 0;
    paintIndicators();
    if (cancelDrag) cancelDrag();
    stopAll();
    $('ptzCard').classList.add('hidden');
    setLive(ptz.live);
  }

  /** The card moves into the tab of the tile it controls. */
  function openCard(index) {
    const host = tileEl(index, 'tileAudio')?.parentElement;
    if (!host) return;              // applyChannel closes it again if the channel cannot steer
    if (ptz.openTile != null && ptz.openTile !== index) setButton(ptz.openTile, false);
    host.appendChild($('ptzCard'));
    ptz.openTile = index;
    setButton(index, true);
    $('ptzCard').classList.remove('hidden');
    setLive(ptz.live);
  }

  function toggleCard(index) {
    if (ptz.openTile === index) closeCard();
    else openCard(index);
  }

  /** Shows the PTZ button on every visible tile whose channel can be steered. */
  async function refreshButtons() {
    const seq = ++ptz.tilesSeq;
    const tiles = (ui() && ui().tiles && ui().tiles()) || [];
    const allowed = await ptz.allowed;
    for (const tile of tiles) {
      const btn = tileEl(tile.index, 'tilePtz');
      if (!btn) continue;
      const show = allowed && tile.visible && tile.channel != null && usable(await commandsOf(tile.channel));
      if (seq !== ptz.tilesSeq) return;
      btn.classList.toggle('hidden', !show);
      if (!show && ptz.openTile === tile.index) closeCard();
    }
  }

  async function applyChannel(camera) {
    const seq = ++ptz.applySeq;
    stopAll();                      // stop movement on the previous channel
    ptz.camera = camera;
    ptz.enabled = false;
    // The card belongs to one tile: selecting another tile closes it.
    if (ptz.openTile != null && ptz.openTile !== activeIndex()) closeCard();
    const videos = (ui() && ui().videos && ui().videos()) || [$('video')];
    for (const video of videos) video.classList.remove('ptz-active');
    if (camera == null || !(await ptz.allowed)) { closeCard(); return; }
    const cmds = await commandsOf(camera);
    if (seq !== ptz.applySeq) return;
    ptz.commands = cmds;
    if (!usable(cmds)) { closeCard(); return; }   // no PTZ on this channel
    ptz.enabled = true;
    $('ptzPad').classList.toggle('hidden', !supports('continuouspantiltmove'));
    $('ptzZoomRow').classList.toggle('hidden', !supports('continuouszoommove'));
    $('ptzPresetRow').classList.toggle('hidden', !supports('gotoserverpresetname'));
    $('ptzCenterRow').classList.toggle('hidden', !supports('center') && !supports('areazoom'));
    setLive(!ui() || ui().mode() === 'live');
    if (supports('gotoserverpresetname')) loadPresets();
  }

  const typing = () => /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '');
  const modalOpen = () => Boolean($('helpDialog')?.open);

  // KeyboardEvent.code, so the keys sit in the same place on QWERTZ/AZERTY.
  // WASD and the arrow keys pan, Q / E zoom out / in.
  const PAN_KEYS = {
    KeyW: [0, 1], KeyA: [-1, 0], KeyS: [0, -1], KeyD: [1, 0],
    ArrowUp: [0, 1], ArrowLeft: [-1, 0], ArrowDown: [0, -1], ArrowRight: [1, 0],
  };
  const ZOOM_KEYS = { KeyQ: -1, KeyE: 1 };

  /** Sends the sum of all held pan keys; opposing keys cancel out. */
  function steerKeys(force = false) {
    let dx = 0; let dy = 0;
    for (const code of panKeys) { dx += PAN_KEYS[code][0]; dy += PAN_KEYS[code][1]; }
    const len = Math.hypot(dx, dy) || 1;
    const key = dx || dy ? `${Math.round(dx / len * 10)},${Math.round(dy / len * 10)}` : '';
    if (!force && key === lastPan) return;
    lastPan = key;
    if (!key) stopPan(); else startPanTilt(dx / len, dy / len);
  }

  /** Sends the zoom direction of all held zoom keys; Q and E together cancel out. */
  function steerZoomKeys(force = false) {
    let dir = 0;
    for (const code of zoomKeys) dir += ZOOM_KEYS[code];
    const sign = Math.sign(dir);
    if (!force && sign === lastZoom) return;
    lastZoom = sign;
    if (!sign) stopZoom(); else startZoom(sign);
  }

  // A held key has to be refreshed: some cameras stop a continuous move after a
  // moment unless the command keeps coming (the joystick path does the same).
  const KEY_REPEAT_MS = 200;
  let keyRepeat = null;

  function startKeyRepeat() {
    if (keyRepeat != null) return;
    keyRepeat = setInterval(() => {
      if (!panKeys.size && !zoomKeys.size) { stopKeyRepeat(); return; }
      if (panKeys.size && supports('continuouspantiltmove')) steerKeys(true);
      if (zoomKeys.size && supports('continuouszoommove')) steerZoomKeys(true);
    }, KEY_REPEAT_MS);
  }

  function stopKeyRepeat() {
    if (keyRepeat == null) return;
    clearInterval(keyRepeat);
    keyRepeat = null;
  }

  // ------------------------------------------------------------ Joystick

  const PAD_DEAD = 0.22;
  const pad = { x: 0, y: 0, z: 0, frame: null, ignore: false, sent: 0 };

  /** Axis TU9002: x, y, twist. Standard pads: left stick pans, right stick Y zooms. */
  function padAxes(gamepad) {
    const axes = gamepad.axes || [];
    const zoom = gamepad.mapping === 'standard' ? axes[3] : (axes[2] ?? axes[3]);
    return { x: axes[0] || 0, y: axes[1] || 0, z: zoom || 0 };
  }
  const padDead = (v) => (Math.abs(v) < PAD_DEAD ? 0 : (v - Math.sign(v) * PAD_DEAD) / (1 - PAD_DEAD));

  /** One frame: read the stick, steer like the keys. Runs only while a PTZ tile is selected. */
  function padLoop() {
    pad.frame = null;
    if (!keyControl()) { pad.x = pad.y = pad.z = 0; stopPan(); stopZoom(); return; }
    const connected = Array.from(navigator.getGamepads?.() || []).find((gamepad) => gamepad && gamepad.connected);
    if (!connected) { pad.x = pad.y = pad.z = 0; stopPan(); stopZoom(); return; }
    const raw = padAxes(connected);
    const next = { x: padDead(raw.x), y: -padDead(raw.y), z: padDead(raw.z) };
    const moved = Math.abs(next.x - pad.x) > 0.06 || Math.abs(next.y - pad.y) > 0.06;
    const turned = Math.abs(next.z - pad.z) > 0.1;
    pad.x = next.x; pad.y = next.y; pad.z = next.z;
    pad.frame = requestAnimationFrame(padLoop);
    // The help dialog is modal; closing it needs the stick at rest, like after a blur.
    if (modalOpen()) { pad.ignore = true; stopPan(); stopZoom(); return; }
    // After a blur the stick has to come back to rest before it steers again.
    if (pad.ignore) { if (!next.x && !next.y && !next.z) pad.ignore = false; return; }
    // An analog stick would otherwise send up to 60 requests per second.
    const now = performance.now();
    const due = now - pad.sent > 90;
    if (!next.x && !next.y) stopPan();
    else if ((moved || !moving.pan) && due) { pad.sent = now; startPanTilt(next.x, next.y); }
    if (!next.z) stopZoom();
    else if ((turned || !moving.zoom) && due) { pad.sent = now; startZoom(Math.sign(next.z)); }
  }

  function startPad() {
    const pads = navigator.getGamepads?.() || [];
    if (pad.frame == null && keyControl() && Array.from(pads).some((gamepad) => gamepad && gamepad.connected)) {
      pad.frame = requestAnimationFrame(padLoop);
    }
  }

  window.addEventListener('gamepadconnected', startPad);
  window.addEventListener('gamepaddisconnected', () => { pad.x = pad.y = pad.z = 0; stopPan(); stopZoom(); });

  /** Drag a frame in the picture: the camera zooms onto that area (areazoom). */
  function bindAreaDrag(video, onDragged) {
    let drag = null;
    const box = () => {
      let el = $('ptzFrame');
      if (!el) {
        el = document.createElement('div');
        el.id = 'ptzFrame';
        el.className = 'ptz-frame hidden';
        document.body.appendChild(el);
      }
      return el;
    };
    const hide = () => { const el = $('ptzFrame'); if (el) el.classList.add('hidden'); };
    const end = (ev, apply) => {
      if (!drag) return;
      const d = drag;
      drag = null;
      cancelDrag = null;
      hide();
      if (!d.moved || !apply) return;
      onDragged();
      const a = videoPoint({ currentTarget: video, clientX: d.x0, clientY: d.y0 }, true);
      const b = videoPoint({ currentTarget: video, clientX: ev.clientX, clientY: ev.clientY }, true);
      if (!a) return;
      const rw = Math.max(1, Math.abs(b.x - a.x)); const rh = Math.max(1, Math.abs(b.y - a.y));
      const z = Math.max(100, Math.min(9999, Math.round(100 * Math.min(a.w / rw, a.h / rh))));
      const cx = Math.round((a.x + b.x) / 2); const cy = Math.round((a.y + b.y) / 2);
      send({ areazoom: `${cx},${cy},${z}`, imagewidth: String(a.w), imageheight: String(a.h) });
    };
    /** Mode/tile change or focus loss: drop the frame without steering the camera. */
    const abort = () => {
      if (!drag) return;
      const id = drag.id;
      drag = null;
      cancelDrag = null;
      try { if (video.hasPointerCapture(id)) video.releasePointerCapture(id); } catch (e) { /* already gone */ }
      hide();
    };
    video.addEventListener('pointerdown', (ev) => {
      if (ev.button !== 0 || !steering() || !$('ptzClickCenter').checked || !supports('areazoom')) return;
      if (video !== ((ui() && ui().activeVideo && ui().activeVideo()) || video)) return;
      if (!videoPoint(ev)) return;
      drag = { x0: ev.clientX, y0: ev.clientY, moved: false, id: ev.pointerId };
      cancelDrag = abort;
    });
    video.addEventListener('pointermove', (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      if (!drag.moved) {
        if (Math.hypot(ev.clientX - drag.x0, ev.clientY - drag.y0) < 8) return;
        drag.moved = true;
        video.setPointerCapture(ev.pointerId);
      }
      // Clamp the frame to the picture area inside the letterbox.
      const r = video.getBoundingClientRect();
      const vw = video.videoWidth; const vh = video.videoHeight;
      const scale = Math.min(r.width / vw, r.height / vh);
      const left = r.left + (r.width - vw * scale) / 2; const top = r.top + (r.height - vh * scale) / 2;
      const clampX = (x) => Math.max(left, Math.min(left + vw * scale, x));
      const clampY = (y) => Math.max(top, Math.min(top + vh * scale, y));
      const x1 = clampX(drag.x0); const x2 = clampX(ev.clientX);
      const y1 = clampY(drag.y0); const y2 = clampY(ev.clientY);
      const el = box();
      el.style.left = `${Math.min(x1, x2)}px`; el.style.top = `${Math.min(y1, y2)}px`;
      el.style.width = `${Math.abs(x2 - x1)}px`; el.style.height = `${Math.abs(y2 - y1)}px`;
      el.classList.remove('hidden');
    });
    video.addEventListener('pointerup', (ev) => end(ev, true));
    video.addEventListener('pointercancel', (ev) => end(ev, false));
  }

  function wireUi() {
    for (let index = 0; index < 6; index++) {
      const btn = tileEl(index, 'tilePtz');
      // The tile's pointerdown has made it the active tile (and PTZ target) already.
      if (!btn) continue;
      btn.addEventListener('click', (ev) => { ev.stopPropagation(); toggleCard(index); });
    }
    document.querySelectorAll('#ptzPad [data-dir]').forEach((btn) => {
      const [dx, dy] = btn.dataset.dir.split(',').map(Number);
      bindHold(btn, () => startPanTilt(dx, dy), stopPan);
    });
    $('ptzHome').addEventListener('click', () => { touchHome(); send({ move: 'home' }); });
    bindHold($('ptzZoomIn'), () => startZoom(1), stopZoom);
    bindHold($('ptzZoomOut'), () => startZoom(-1), stopZoom);
    $('ptzSpeedVal').textContent = $('ptzSpeed').value;
    $('ptzSpeed').addEventListener('input', () => { $('ptzSpeedVal').textContent = $('ptzSpeed').value; });

    $('ptzGoPreset').addEventListener('click', () => {
      const name = $('ptzPreset').value;
      if (name) send({ gotoserverpresetname: name });
    });
    $('ptzPreset').addEventListener('dblclick', () => $('ptzGoPreset').click());
    $('ptzReloadPresets').addEventListener('click', loadPresets);

    const videos = (ui() && ui().videos && ui().videos()) || [$('video')];
    $('ptzClickCenter').addEventListener('change', () => setLive(ptz.live));
    let wheelTimer = null;
    let suppressClick = false;
    for (const video of videos) {
      bindAreaDrag(video, () => { suppressClick = true; });
      // A swallowed click after a lost drag must not eat the next one.
      video.addEventListener('pointerdown', () => { suppressClick = false; });
      video.addEventListener('click', (ev) => {
        if (suppressClick) { suppressClick = false; return; } // end of a frame drag
        if (ev.detail > 1) return; // double-click belongs to the tile zoom
        if (!steering() || video !== ((ui() && ui().activeVideo && ui().activeVideo()) || video)) return;
        if (!$('ptzClickCenter').checked || !supports('center')) return;
        const p = videoPoint(ev);
        if (!p) return;
        send({ center: `${p.x},${p.y}`, imagewidth: String(p.w), imageheight: String(p.h) });
      });
      video.addEventListener('wheel', (ev) => {
        if (!keyControl() || video !== ((ui() && ui().activeVideo && ui().activeVideo()) || video)) return;
        if (!$('ptzClickCenter').checked || !supports('areazoom')) return;
        ev.preventDefault();
        if (wheelTimer) return;                      // throttle: max. 1 command / 400 ms
        wheelTimer = setTimeout(() => { wheelTimer = null; }, 400);
        const p = videoPoint(ev);
        if (!p) return;
        const z = ev.deltaY < 0 ? 200 : 50;          // >100 zoom in, <100 zoom out
        touchIndicator(0, 0, z > 100 ? 1 : -1);
        send({ areazoom: `${p.x},${p.y},${z}`, imagewidth: String(p.w), imageheight: String(p.h) });
      }, { passive: false });
    }

    // PTZ keys act on the selected PTZ tile, card open or not. Capture phase, so
    // no key falls through to a shortcut (J/K/L, 1-6, + / - stay global).
    document.addEventListener('keydown', (ev) => {
      if (ev.altKey || ev.ctrlKey || ev.metaKey || typing() || modalOpen()) return;
      const pan = PAN_KEYS[ev.code];
      const zoom = ZOOM_KEYS[ev.code];
      if (!pan && !zoom) return;
      if (!keyControl()) return;
      if (pan && !supports('continuouspantiltmove')) return;
      if (zoom && !supports('continuouszoommove')) return;
      ev.preventDefault();
      if (ev.repeat) return;
      if (pan) {
        if (panKeys.has(ev.code)) return;
        panKeys.add(ev.code);
        steerKeys();
      } else {
        if (zoomKeys.has(ev.code)) return;
        zoomKeys.add(ev.code);
        steerZoomKeys();
      }
      startKeyRepeat();
    }, { capture: true });
    document.addEventListener('keyup', (ev) => {
      let used = false;
      if (panKeys.delete(ev.code)) { steerKeys(); used = true; }
      if (zoomKeys.delete(ev.code)) { steerZoomKeys(); used = true; }
      if (!panKeys.size && !zoomKeys.size) stopKeyRepeat();
      if (used) ev.preventDefault();
    }, { capture: true });

    // Safety: always stop on leaving / losing focus
    const halt = () => {
      stopKeyRepeat();
      panKeys.clear();
      zoomKeys.clear();
      lastPan = '';
      lastZoom = 0;
      pad.x = pad.y = pad.z = 0;
      pad.ignore = true;
      litHolds = 0;
      if (cancelDrag) cancelDrag();
      stopAll();
    };
    window.addEventListener('blur', halt);
    document.addEventListener('visibilitychange', () => { if (document.hidden) halt(); });
    window.addEventListener('pagehide', stopAll);
  }

  // Listeners first (synchronously), so no event from app.js is missed
  document.addEventListener('microvms:mode', (ev) => {
    const mode = ev.detail.mode;
    // The archive has nothing to steer: switching there closes the card.
    if (mode === 'playback' || mode === 'seeking') closeCard();
    if (ptz.enabled) setLive(mode === 'live'); else ptz.live = mode === 'live';
  });
  document.addEventListener('microvms:channel', (ev) => applyChannel(ev.detail.channel));
  document.addEventListener('microvms:tiles', refreshButtons);
  wireUi();
  ptz.allowed = checkAccess();
  refreshButtons();
})();
