// SPDX-FileCopyrightText: 2026 Michael Resch
// SPDX-License-Identifier: EUPL-1.2

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { test } = require('node:test');
const vm = require('node:vm');

process.env.TZ = 'Europe/Berlin';

// Run the production browser script with a minimal DOM and mocked VAPIX/video.
const source = readFileSync(require.resolve('../app/html/app.js'), 'utf8').replace(/\}\)\(\);\s*$/, `
  window.testApp = { state, updateModeUi, listRecordings, selectChannel, planExport, playAt, goLive, togglePause,
    onRecordingEnded, showDay, setChannel, syncSelectionInputs, selectedExportRange, loadStorage,
    refreshActiveRecording, doExport, loadChannels, skipForwardAll, setLayout, setTheme, followSharedClock, loadDeviceInfo, fmtDayTime, nightness, daylightTint, sparkPath, rtspReason, describeSdp, streamInfoLines, setStreamInfo, resolutionLadder, liveParameters, currentWall, toggleTileZoom, sharedTime, cameraPlayStart, clockOffset, checkClock, stepClip, followTileSizes, loadResolutions, deviceLoad, updateDeviceLoad, flowDuration,
    refreshRecordings, laneGeometry, timelineLanes, timelineChannels, exportChecked, findRecordingAtOrAfter, verifyPausedFootage, parseRecordings, recStop,
    setView, draw, createTile, goLiveAll, activeTile, stopPipeline,
    autoLayoutSize, rankedProfiles, effectiveProfile, applyLayout, setActiveTile,
    formatBitrate, totalBitrate, updateBandwidth, updatePing, setPingWarning, resolveShortcut, setTheater, footageAt, loadAudioSupport, followPlayhead,
    flow, flowStep, flowTarget, averageRate, sampleRate, remainingRate, downloadRate, recordDownload,
    compareVersions, renderUpdate, checkForUpdate, access, detectAccess, login, loggedIn, superviseStreams, retryDelay, retryWaiting, sourceFetch };
})();`);

function xml(name, attrs = {}, children = []) {
  return {
    name, textContent: attrs.text || '',
    getAttribute: (key) => attrs[key] ?? null,
    getElementsByTagName: (key) => children.flatMap((n) => [...(n.name === key ? [n] : []), ...n.getElementsByTagName(key)]),
  };
}
const recordings = (total, ...rows) => xml('root', {}, [xml('recordings', { numberofrecordings: String(total) }, rows)]);
const listConfigs = (...rows) => xml('root', {}, [xml('continuousrecordingconfigurations', {}, rows)]);
const listDisks = (...rows) => xml('root', {}, [xml('disks', {}, rows)]);
const fixtureTime = Date.UTC(2026, 9, 24, 10);
const recording = (id, start = fixtureTime, stop = start + 60000, attrs = {}, children = []) => xml('recording', {
  recordingid: id, diskid: 'SD_DISK', starttime: new Date(start).toISOString(),
  stoptime: stop == null ? '' : new Date(stop).toISOString(), recordingtype: 'continuous',
  recordingstatus: 'completed', ...attrs,
}, children);
const bad = (status) => ({ ok: false, status, statusText: 'test error' });
/** A complete mocked camera file: a streamed body and a content type. */
function fileResponse(bytes = [1, 2, 3], type = 'video/x-matroska') {
  const chunk = Uint8Array.from(bytes);
  return {
    ok: true, status: 200,
    headers: { get: (key) => (String(key).toLowerCase() === 'content-type' ? type : null) },
    body: new ReadableStream({ start(c) { c.enqueue(chunk); c.close(); } }),
  };
}
const tick = () => new Promise(setImmediate);
function deferred() {
  let resolve;
  const response = new Promise((r) => { resolve = r; });
  return { resolve, response };
}

// --- Minimal Matroska fixtures for the merge tests ---------------------------

function bytesOf(...parts) {
  const length = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(length);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function ebmlId(id) {
  const out = [];
  while (id > 0) { out.unshift(id & 0xff); id = Math.floor(id / 256); }
  return Uint8Array.from(out);
}

function ebmlSize(n) {
  let len = 1;
  while (len < 8 && n >= (2 ** (7 * len)) - 1) len++;
  const out = new Uint8Array(len);
  let v = n;
  for (let i = len - 1; i >= 0; i--) { out[i] = v & 0xff; v = Math.floor(v / 256); }
  out[0] |= 0x80 >> (len - 1);
  return out;
}

function ebml(id, payload) {
  return bytesOf(ebmlId(id), ebmlSize(payload.length), payload);
}

function ebmlUint(id, n) {
  const out = [];
  while (n > 0 || !out.length) { out.unshift(n & 0xff); n = Math.floor(n / 256); }
  return ebml(id, Uint8Array.from(out));
}

function ebmlStr(id, s) {
  return ebml(id, new TextEncoder().encode(s));
}

/** One tiny Matroska file with a single video track and one keyframe. */
function mkvPart({ priv = [1, 2, 3], width = 640, height = 360 } = {}) {
  const block = bytesOf(ebmlSize(1), Uint8Array.of(0, 0, 0x80, 1, 2, 3));
  const cluster = ebml(0x1F43B675, bytesOf(ebmlUint(0xE7, 0), ebml(0xA3, block)));
  const video = ebml(0xE0, bytesOf(ebmlUint(0xB0, width), ebmlUint(0xBA, height)));
  const track = ebml(0xAE, bytesOf(
    ebmlUint(0xD7, 1), ebmlUint(0x83, 1), ebmlStr(0x86, 'V_MPEG4/ISO/AVC'),
    ebml(0x63A2, Uint8Array.from(priv)), video,
  ));
  const info = ebml(0x1549A966, ebmlUint(0x2AD7B1, 1000000));
  const segment = ebml(0x18538067, bytesOf(info, ebml(0x1654AE6B, track), cluster));
  return bytesOf(ebml(0x1A45DFA3, new Uint8Array(0)), segment);
}

function loadMkvConcat() {
  const context = { Blob, ReadableStream, TextDecoder, TextEncoder };
  vm.runInNewContext(readFileSync(require.resolve('../app/html/mkvconcat.js'), 'utf8'), context);
  return context.MkvConcat;
}

const mkvStream = (bytes) => async () => new ReadableStream({
  start(controller) { controller.enqueue(bytes); controller.close(); },
});

async function browser({ route: startRoute, session, mediaSource, managedMediaSource, phone = false, referrer = '', stored = {} } = {}) {
  const nodes = new Map(), requests = [], messages = [], downloads = [], names = [], intervals = [], reloads = [], timers = [];
  const local = new Map(Object.entries(stored));
  const rectangles = [];
  const canvasContext = new Proxy({}, { get: (ctx, key) => ctx[key] ?? (() => {}) });
  canvasContext.fillRect = (x, y, w, h) => rectangles.push({ x, y, w, h, color: canvasContext.fillStyle });
  let options;
  const element = (id) => {
    if (!nodes.has(id)) {
      const children = [];
      const classes = new Set();
      nodes.set(id, {
        options: children, value: '', textContent: '', className: '', disabled: false,
        style: {}, clientWidth: 800, clientHeight: 112, currentTime: 0, events: {},
        classList: {
          add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
          toggle: (c, on) => on ? classes.add(c) : classes.delete(c),
        },
        addEventListener(type, fn) { this.events[type] = fn; },
        attributes: {},
        setAttribute(key, value) { this.attributes[key] = String(value); },
        getAttribute(key) { return this.attributes[key] ?? null; },
        removeAttribute(key) { delete this.attributes[key]; },
        appendChild: (n) => children.push(n), replaceChildren: () => { children.length = 0; },
        contains(node) { return node === this; },
        getContext: () => canvasContext,
        toDataURL: () => 'data:image/jpeg;base64,mock',
        play: async () => {}, pause() {}, setPointerCapture() {},
      });
    }
    return nodes.get(id);
  };
  // A real addEventListener: optional chaining must not hide undefined handlers.
  const docEvents = {};
  const bodyClasses = new Set();
  const doc = {
    documentElement: { dataset: {} }, referrer,
    getElementById: element, querySelectorAll: () => [], dispatchEvent() {},
    addEventListener(type, fn) { (docEvents[type] ||= []).push(fn); },
    events: docEvents,
    createElement: (tag) => tag === 'a' ? { click() { downloads.push(this.href); if (this.download) names.push(this.download); }, remove() {} } : element(Symbol(tag)),
    body: {
      appendChild() {},
      classList: {
        add: (c) => bodyClasses.add(c),
        remove: (c) => bodyClasses.delete(c),
        toggle: (c, on) => { const want = on === undefined ? !bodyClasses.has(c) : Boolean(on); if (want) bodyClasses.add(c); else bodyClasses.delete(c); return want; },
        contains: (c) => bodyClasses.has(c),
      },
    },
  };
  const defaults = (url, opts) => {
    // Without credentials the page itself needs a login: no anonymous viewing.
    if (url.pathname.endsWith('ping.txt') && opts?.credentials === 'omit') return bad(401);
    if (url.pathname.endsWith('/record/list.cgi')) return recordings(0);
    if (url.pathname.endsWith('/listconfiguration.cgi')) return listConfigs();
    if (url.pathname.endsWith('/disks/list.cgi')) {
      // A camera with a ready SD card, so the archive stays available by default.
      return listDisks(xml('disk', {
        diskid: 'SD_DISK', status: 'ok', totalsize: '1000', freesize: '500', diskencrypted: 'true',
      }));
    }
    return '';
  };
  let handler = startRoute ? (url, opts) => startRoute(url, opts) ?? defaults(url, opts) : defaults;
  const context = {
    document: doc, location: { origin: 'https://camera.invalid', reload() { reloads.push(1); } }, Date, URLSearchParams, AbortController, AbortSignal,
    Blob, ReadableStream, TextDecoder, TextEncoder,
    URL: Object.assign(class extends URL {}, { createObjectURL: () => 'blob:mock', revokeObjectURL() {} }),
    MediaSource: mediaSource === undefined ? class {} : mediaSource, ManagedMediaSource: managedMediaSource,
    matchMedia: (q) => ({ matches: phone && q.includes('max-width: 760px'), addEventListener() {} }),
    localStorage: { getItem: (k) => (local.has(k) ? local.get(k) : null), setItem: (k, v) => local.set(k, String(v)) },
    sessionStorage: { getItem: () => (session ? JSON.stringify(session) : null), setItem() {} },
    DOMParser: class { parseFromString(data) { return data; } }, CustomEvent: class {},
    fetch: async (href, opts) => {
      const url = new URL(href, 'https://camera.invalid');
      requests.push(url);
      const body = await handler(url, opts);
      if (body?.ok === true) return body;             // a complete mocked response (export stream)
      const json = async () => (typeof body === 'string' ? (body.trim().startsWith('{') ? JSON.parse(body) : {}) : (body ?? {}));
      return body?.ok === false ? body : { ok: true, text: async () => body, json };
    },
    setInterval: (fn, ms) => { intervals.push({ fn, ms }); return intervals.length; }, setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout() {}, addEventListener() {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    confirm: (msg) => { messages.push(msg); return options?.confirm ?? true; },
    I18N: { t: (key, vars) => key + (vars ? ` ${JSON.stringify(vars)}` : ''), lang: 'de' },
    mediaStreamLibrary: {
      Html5VideoPipeline: class {
        constructor(opts) { this.opts = opts; this.parameters = opts.rtsp.parameters; this.rtsp = { play() {} }; this.ready = Promise.resolve(); }
        insertAfter(at, tube) { this.tap = tube.handler; }
        close() {}
      },
      Tube: { fromHandlers: (handler) => ({ handler }) },
      MessageType: { RTP: 2, SDP: 5 },
    },
  };
  context.window = context;
  vm.runInNewContext(source, context);
  await tick();
  requests.length = 0;
  return { ...context.testApp, element, requests, messages, downloads, names, rectangles, local, intervals, reloads, timers, win: context,
    route(fn) { handler = (url, opts) => fn(url, opts) ?? defaults(url, opts); },
    options(value) { options = value; },
  };
}

test('reported views fill the tiles and each tile has its own channel menu', async () => {
  const app = await browser();
  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  assert.ok(html.indexOf('id="videoGrid"') < html.indexOf('id="sourceChoices"'));
  assert.ok(html.includes('id="tileChannel"') && html.includes('id="tileOptions"'));
  assert.equal((html.match(/class="video-wrap/g) || []).length, 6);
  assert.equal(html.includes('id="channelWrap"'), false);

  app.route((url) => {
    if (url.searchParams.get('group') === 'Properties.Image.NbrOfViews') return 'root.Properties.Image.NbrOfViews=3';
    if (url.searchParams.get('group') === 'Image') return 'root.Image.I1.Name=Eingang\nroot.Image.I2.Enabled=no';
  });
  await app.loadChannels();
  // Three physical views, two enabled -> 2-tile layout with channels 1 and 2.
  assert.equal(app.state.layoutSize, 2);
  assert.equal(app.state.tiles[0].channel, 1);
  assert.equal(app.state.tiles[1].channel, 2);
  assert.equal(app.state.tiles[2].visible, false);
  assert.equal(app.element('tile0').classList.contains('hidden'), false);
  assert.equal(app.element('tile1').classList.contains('hidden'), false);
  assert.equal(app.element('tile2').classList.contains('hidden'), true);
  assert.match(app.element('tileName').textContent, /channel\.default/);
  assert.equal(app.element('tileName2').textContent, 'Eingang');
  assert.deepEqual(app.element('tileChannel').options.map((o) => o.textContent), [
    'tile.empty', 'channel.default {"n":1}', '2: Eingang',
  ]);
  assert.equal(app.element('tileChannel2').value, '2');

  app.element('tile1').events.pointerdown();
  assert.equal(app.state.active, 1);
  assert.equal(app.state.channel, 2);
  assert.equal(app.element('tile1').classList.contains('active'), true);
  assert.equal(app.element('tile0').classList.contains('active'), false);
});

test('events are yellow on the channel lane and open by recording ID', async () => {
  const app = await browser();
  const marker = fixtureTime + 19000;
  app.route(() => recordings(5,
    recording('evt', marker, marker + 500, { recordingtype: ' Triggered ' }),
    recording('daily', fixtureTime, fixtureTime + 60000, { eventid: 'configured-name' }),
    recording('scheduled', marker, marker + 500, { recordingtype: 'scheduled' }),
    recording('legacy-trigger', marker + 1000, marker + 1500, { recordingtype: '', eventtrigger: 'VMD' }),
    recording('unknown', marker, marker + 500, { recordingtype: '', eventid: 'custom' }),
  ));
  app.setView(fixtureTime, fixtureTime + 60000, { fetch: false });
  app.rectangles.length = 0;
  await app.refreshRecordings();
  const eventBar = app.rectangles.find((r) => r.color === '#f59e0b');
  const continuousBar = app.rectangles.find((r) => r.color === '#3b82f6');
  assert.ok(eventBar && continuousBar);
  // One lane per channel: events sit on top of the channel's blue recording.
  assert.equal(eventBar.y, continuousBar.y);
  assert.ok(eventBar.y >= 24);
  const ev = { isPrimary: true, button: 0, pointerId: 1, offsetX: eventBar.x + 1, offsetY: eventBar.y + 1 };
  const canvas = app.element('timeline');
  canvas.events.pointerdown(ev);
  canvas.events.pointerup(ev);
  assert.equal(app.state.pipeline.parameters[0], 'recordingid=evt');
});

test('visible channels get separate lanes and a timeline click seeks all tiles', async () => {
  const app = await browser();
  app.state.channelCount = 2;
  app.state.channels = [{ camera: 1, name: 'K1' }, { camera: 2, name: 'K2' }];
  app.state.sourceCatalog = ['1', '2'];
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  app.state.tiles[0].mode = app.state.tiles[1].mode = 'paused';   // archive: lanes unfold
  app.route(() => recordings(2,
    recording('one', fixtureTime, fixtureTime + 60000, { source: '1' }),
    recording('two', fixtureTime, fixtureTime + 60000, { source: '2' }),
  ));
  app.setView(fixtureTime, fixtureTime + 60000, { fetch: false });
  app.rectangles.length = 0;
  await app.refreshRecordings();
  assert.equal(JSON.stringify(app.timelineLanes().map((lane) => lane.channel)), '[1,2]');
  assert.equal(app.state.recordingsByChannel.size, 2);
  const blues = app.rectangles.filter((r) => r.color === '#3b82f6');
  assert.equal(new Set(blues.map((r) => r.y)).size, 2);

  const canvas = app.element('timeline');
  const x = 20;
  const y = app.laneGeometry(1).y + 5;
  canvas.events.pointerdown({ isPrimary: true, button: 0, pointerId: 1, offsetX: x, offsetY: y });
  canvas.events.pointerup({ isPrimary: true, button: 0, pointerId: 1, offsetX: x, offsetY: y });
  await tick();
  await tick();
  assert.match(app.state.tiles[0].pipeline.parameters[0], /^recordingid=one$/);
  assert.match(app.state.tiles[1].pipeline.parameters[0], /^recordingid=two$/);
});

test('export checkboxes beside the lanes choose the channels and start all on', async () => {
  const app = await browser();
  twoChannels(app);
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  app.setView(fixtureTime, fixtureTime + 60000, { fetch: false });
  assert.equal(app.state.exportBoxes.length, 0, 'no checkboxes outside the export mode');
  app.element('btnExport').events.click();
  assert.equal(app.element('selectionBar').classList.contains('hidden'), false);
  assert.equal(app.state.exportBoxes.length, 2);
  assert.ok(app.state.exportBoxes.every(({ input }) => input.checked));
  assert.equal(app.element('btnExport').disabled, true, 'draw a range first');

  app.state.selStart = fixtureTime;
  app.state.selEnd = fixtureTime + 30000;
  app.syncSelectionInputs();
  assert.equal(app.element('btnExport').disabled, false);

  const [first, second] = app.state.exportBoxes;
  first.input.checked = false;
  first.input.events.change();
  assert.equal(app.exportChecked(1), false);
  assert.equal(app.element('btnExport').disabled, false);
  second.input.checked = false;
  second.input.events.change();
  assert.equal(app.element('btnExport').disabled, true, 'nothing to export');

  app.element('btnClearSel').events.click();
  assert.equal(app.element('selectionBar').classList.contains('hidden'), true);
  assert.equal(app.state.exportBoxes.length, 0);
});

test('multi-channel export writes one file per selected channel without a clip list', async () => {
  const app = await browser();
  app.state.device.hostname = 'axis-1.lab';
  app.state.channelCount = 2;
  app.state.channels = [{ camera: 1 }, { camera: 2 }];
  app.state.sourceCatalog = ['1', '2'];
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  app.route((url) => {
    if (url.pathname.includes('exportrecording.cgi')) return fileResponse();
    return recordings(2,
      recording('one', fixtureTime, fixtureTime + 60000, { source: '1' }),
      recording('two', fixtureTime, fixtureTime + 60000, { source: '2' }),
    );
  });
  await app.doExport(fixtureTime, fixtureTime + 30000);
  const exports = app.requests.filter((u) => u.pathname.includes('exportrecording.cgi'));
  assert.equal(exports.length, 2);
  assert.equal(app.downloads.length, 2, 'both exports arrive as local Blobs');
  assert.match(exports[0].href, /recordingid=one/);
  assert.match(exports[0].href, /_ch1/);
  // Every export carries the camera host in its file name.
  assert.match(decodeURIComponent(exports[0].href), /filename=axis-1\.lab_export_ch1_/);
  assert.match(app.names[0], /^axis-1\.lab_export_ch1_.*\.mkv$/);
  assert.match(exports[1].href, /recordingid=two/);
  assert.match(app.names[1], /^axis-1\.lab_export_ch2_.*\.mkv$/);
  assert.doesNotMatch(readFileSync(require.resolve('../app/html/index.html'), 'utf8'), /id="expLinks"/);
  assert.match(app.element('expInfo').textContent, /exp\.channelDone/);
  assert.match(app.element('expInfo').textContent, /"f":2/);
  assert.equal(app.element('expHint').classList.contains('hidden'), true, 'one file per channel is not a format split');
});

test('per-tile audio restarts live with AAC and can be muted again', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  app.element('tileAudio').events.click();
  assert.equal(tile.audio, true);
  assert.ok(tile.pipeline.parameters.includes('audio=1'));
  assert.ok(tile.pipeline.parameters.includes('audiocodec=aac'));
  assert.equal(tile.video.muted, true); // muted until the new stream plays
  app.element('video').events.playing();
  assert.equal(tile.video.muted, false);
  assert.equal(app.element('tileAudio').classList.contains('audio-on'), true);

  app.element('tileAudio').events.click();
  assert.equal(tile.audio, false);
  assert.equal(tile.video.muted, true);
  app.goLive();
  assert.ok(app.state.pipeline.parameters.includes('audio=0'));
});

test('network status sums stream bitrates and pings the camera', async () => {
  const app = await browser();
  assert.equal(app.formatBitrate(2_500_000), '2.5 Mbit/s');
  assert.equal(app.formatBitrate(850_000), '850 kbit/s');
  app.state.tiles[0].pipeline.bitrate = 2_500_000;
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  app.state.tiles[1].pipeline = { bitrate: 1_500_000 };
  assert.equal(app.totalBitrate(), 4_000_000);
  app.setStreamInfo(true);
  app.updateBandwidth();
  assert.match(app.element('netRate').textContent, /4\.0 Mbit\/s/);

  // The dashes follow the 60 s mean: slow, linear from 1 to 20 Mbit/s, fast above.
  assert.equal(app.flowTarget(0), 0);
  assert.equal(app.flowTarget(0.5e6), 8, 'slow up to 1 Mbit/s');
  assert.equal(app.flowTarget(1e6), 8);
  assert.equal(app.flowTarget(10.5e6), 38, 'linear from 1 to 20 Mbit/s');
  assert.equal(app.flowTarget(20e6), 68, 'fast from 20 Mbit/s, the old speed at 10');
  assert.equal(app.flowTarget(100e6), 68, 'stays fast above 20 Mbit/s');
  assert.equal(app.flowDuration(0), null);
  assert.equal(app.flowDuration(20e6), 12 / 68);
  assert.ok(Math.abs(app.flow.in.target - 17.474) < 0.01, '4 Mbit/s mean');
  assert.equal(app.flow.out.target, 0, 'no camera sample yet');

  // A new speed is eased in, not swapped in: the jump never reaches the dashes.
  app.flowStep(0.45);
  assert.ok(app.flow.in.speed > 0 && app.flow.in.speed < 17.474, 'eased, not jumped');
  for (let i = 0; i < 40; i += 1) app.flowStep(0.2);
  assert.ok(Math.abs(app.flow.in.speed - 17.474) < 0.01, 'settles on the target');

  app.state.tiles[0].pipeline.bitrate = 6_000_000;   // 7.5 Mbit/s now; the mean is 5.75
  app.updateBandwidth();
  assert.equal(app.flow.in.target, 23);
  assert.match(app.element('netRate').textContent, /5\.8 Mbit\/s/, 'the figure is the 15 s mean');

  app.requests.length = 0;
  await app.updatePing();
  assert.match(app.element('netPing').textContent, /net\.ping/);
  assert.ok(app.requests.some((url) => url.pathname.endsWith('/ping.txt')));
});

test('a ping above 250 ms marks the settings icon, the diagnostics switch and the ping value', async () => {
  const app = await browser();
  const ids = ['pingWarnTop', 'pingWarnDiag', 'pingWarn'];
  const hidden = () => ids.map((id) => app.element(id).classList.contains('hidden'));

  app.setPingWarning(180);
  assert.deepEqual(hidden(), [true, true, true]);
  app.setPingWarning(251);
  assert.deepEqual(hidden(), [false, false, false]);
  assert.match(app.element('pingWarn').getAttribute('aria-label'), /net\.slow/);
  assert.equal(app.element('pingWarn').getAttribute('title'), null, 'no second, native tooltip');
  // Exactly 250 ms is still fine; only a value above it warns.
  app.setPingWarning(250);
  assert.deepEqual(hidden(), [true, true, true]);

  // Turning diagnostics off drops the warning together with its measurement.
  app.setStreamInfo(true);
  app.setPingWarning(400);
  app.setStreamInfo(false);
  assert.deepEqual(hidden(), [true, true, true]);
});

test('recordings expose audio tracks and control the export audio option', async () => {
  const app = await browser();
  app.setView(fixtureTime, fixtureTime + 60000, { fetch: false });
  app.route(() => recordings(1, recording('with-audio', fixtureTime, fixtureTime + 60000, {}, [xml('audio')])));
  await app.refreshRecordings();
  assert.equal(app.state.recordings[0].hasAudio, true);
  assert.equal(app.element('expAudioHint').classList.contains('hidden'), true);

  app.route(() => recordings(1, recording('silent', fixtureTime, fixtureTime + 60000)));
  await app.refreshRecordings();
  assert.equal(app.state.recordings[0].hasAudio, false);
  assert.equal(app.element('expAudioHint').classList.contains('hidden'), false);
});

test('the settings sheet holds the secondary status and opens from the topbar', async () => {
  const app = await browser();
  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  assert.ok(html.includes('id="layoutSeg"'));
  assert.ok(html.includes('id="btnInspector"'));
  assert.equal(html.includes('id="appMenu"'), false);
  // Secondary information is out of the way until asked for.
  assert.equal(app.element('inspector').classList.contains('open'), false);
  for (const id of ['netStatus', 'storageStatus', 'deviceName', 'themeSeg', 'btnHelp']) {
    assert.ok(html.indexOf(`id="${id}"`) > html.indexOf('id="inspector"'), id);
  }
  app.element('btnInspector').events.click();
  assert.equal(app.element('inspector').classList.contains('open'), true);
  assert.equal(app.local.get('minivms.inspector'), '1');
  app.element('btnInspectorClose').events.click();
  assert.equal(app.element('inspector').classList.contains('open'), false);
});

test('the storage meter visualizes usage and shows an encrypted lock', async () => {
  const app = await browser();
  app.route((url) => {
    if (url.pathname.endsWith('/disks/list.cgi')) {
      return listDisks(xml('disk', {
        diskid: 'SD_DISK', status: 'OK', totalsize: '1000', freesize: '400', diskencrypted: 'true',
      }));
    }
  });
  await app.loadStorage();
  assert.equal(app.element('storageDiskName').textContent, 'storage.sd');
  assert.equal(app.element('storageFill').style.width, '60.0%');
  assert.equal(app.element('storageLock').classList.contains('hidden'), false);
  assert.equal(app.element('storageLock').classList.contains('encrypted'), true);
  assert.equal(app.element('storageLock').classList.contains('unencrypted'), false);
  assert.match(app.element('storageUsed').textContent, /storage\.used/);
  assert.equal(app.element('storageNone').classList.contains('hidden'), true);
  assert.equal(app.element('storageBar').classList.contains('hidden'), false);
  // A ready disk needs no words: the green dot and the green lock say it.
  assert.equal(app.element('storageStatus').textContent, '');
  assert.equal(app.element('storageLed').classList.contains('warn'), false);
  assert.equal(app.element('storageLed').classList.contains('bad'), false);
});

test('an unencrypted or missing disk colours the storage dot orange or red', async () => {
  const app = await browser();
  app.route((url) => {
    if (url.pathname.endsWith('/disks/list.cgi')) {
      return listDisks(xml('disk', {
        diskid: 'SD_DISK', status: 'OK', totalsize: '1000', freesize: '400', diskencrypted: 'false',
      }));
    }
  });
  await app.loadStorage();
  assert.equal(app.element('storageLed').classList.contains('warn'), true, 'unencrypted: orange');
  assert.equal(app.element('storageLed').classList.contains('bad'), false);
  assert.equal(app.element('storageLock').classList.contains('unencrypted'), true);

  app.route((url) => {
    if (url.pathname.endsWith('/disks/list.cgi')) return listDisks();
  });
  await app.loadStorage();
  assert.equal(app.element('storageLed').classList.contains('bad'), true, 'no card: red');
  assert.equal(app.element('storageLed').classList.contains('warn'), false);
});

test('an update check marks the settings button and links the release', async () => {
  const app = await browser();
  assert.equal(app.compareVersions('0.10.0', '0.9.9'), 1);
  assert.equal(app.compareVersions('v0.6.2', '0.6.2'), 0);
  assert.equal(app.compareVersions('0.6.1', '0.6.2'), -1);

  app.route((url) => {
    if (url.host === 'api.github.com') {
      return JSON.stringify({ tag_name: 'v9.9.9', html_url: 'https://example.test/release' });
    }
  });
  await app.checkForUpdate('0.6.2');
  assert.equal(app.element('updateDot').classList.contains('hidden'), false);
  assert.equal(app.element('updateNote').classList.contains('hidden'), false);
  assert.match(app.element('updateText').textContent, /update\.available/);
  assert.equal(app.element('updateLink').href, 'https://example.test/release');
  assert.ok(app.local.get('minivms.updateChecked'), 'the daily check is remembered');

  // The installed version is not an update; the hint disappears again.
  app.renderUpdate({ version: '0.6.2', url: '' }, '0.6.2');
  assert.equal(app.element('updateDot').classList.contains('hidden'), true);
  assert.equal(app.element('updateNote').classList.contains('hidden'), true);
});

test('a missing SD card replaces the lock and the fill meter with a notice', async () => {
  const app = await browser();
  app.route((url) => {
    if (url.pathname.endsWith('/disks/list.cgi')) return listDisks();
  });
  await app.loadStorage();
  assert.equal(app.element('storageNone').classList.contains('hidden'), false);
  assert.equal(app.element('storageBar').classList.contains('hidden'), true);
  assert.equal(app.element('storageLock').classList.contains('hidden'), true);
  assert.equal(app.element('storageDiskName').textContent, 'storage.sd');
  assert.equal(app.element('storageUsed').textContent, '');

  // An empty slot reported as a disconnected disk counts as no card, too.
  app.route((url) => {
    if (url.pathname.endsWith('/disks/list.cgi')) {
      return listDisks(xml('disk', {
        diskid: 'SD_DISK', status: 'disconnected', totalsize: '0', freesize: '0', diskencrypted: 'true',
      }));
    }
  });
  await app.loadStorage();
  assert.equal(app.element('storageNone').classList.contains('hidden'), false);
  assert.equal(app.element('storageBar').classList.contains('hidden'), true);
  assert.equal(app.element('storageLock').classList.contains('hidden'), true);
  assert.equal(app.element('storageDiskName').textContent, 'storage.sd');
  assert.equal(app.element('storageStatus').textContent, '');
});

test('without storage the archive UI disappears and the Archive button explains why', async () => {
  const app = await browser();
  app.route((url) => {
    if (url.pathname.endsWith('/disks/list.cgi')) return listDisks();
  });
  await app.loadStorage();
  assert.equal(app.win.document.body.classList.contains('no-storage'), true);
  assert.equal(app.element('btnArchive').disabled, true, 'the archive cannot open');
  assert.equal(app.element('btnArchive').getAttribute('data-tip'), 'archive.noStorage');
  assert.equal(app.element('btnLive').disabled, false, 'live still works');
  // The playback controls and the timeline are hidden; the Live | Archive switch stays.
  const css = readFileSync(require.resolve('../app/html/style.css'), 'utf8');
  assert.match(css, /body\.no-storage \.transport\s*\{\s*visibility:\s*hidden/);
  assert.match(css, /body\.no-storage \.timeline-panel\s*\{\s*display:\s*none/);

  // A disk that can take recordings brings the archive UI back.
  const withDisk = xml('disk', { diskid: 'NAS', status: 'ok', totalsize: '1000', freesize: '500' });
  app.route((url) => {
    if (url.pathname.endsWith('/disks/list.cgi')) return listDisks(withDisk);
  });
  await app.loadStorage();
  assert.equal(app.win.document.body.classList.contains('no-storage'), false);
  assert.equal(app.element('btnArchive').getAttribute('data-tip'), 'archive.go', 'the storage hint is gone');
});

test('without any recordings the transport and the archive entry stay disabled', async () => {
  const app = await browser();
  const transport = ['btnPause', 'btnBack', 'btnFrameBack', 'btnFrameFwd', 'btnFwd', 'btnPrevClip', 'btnNextClip'];
  const disabled = (id) => app.element(id).disabled;

  app.route(() => recordings(0));
  await app.refreshRecordings();
  for (const id of transport) assert.equal(disabled(id), true, id);
  assert.equal(disabled('btnArchive'), true, 'no archive without footage');
  assert.equal(disabled('btnLive'), false, 'live always works');

  // With footage the playback controls come back; the forward and frame steps
  // wait for the archive, because live is already "now".
  app.route(() => recordings(1, recording('r1', fixtureTime, fixtureTime + 60000)));
  await app.refreshRecordings();
  assert.equal(disabled('btnPause'), false);
  assert.equal(disabled('btnPrevClip'), false);
  assert.equal(disabled('btnArchive'), false);
  for (const id of ['btnFwd', 'btnNextClip', 'btnFrameBack', 'btnFrameFwd']) {
    assert.equal(disabled(id), true, `${id} in live`);
  }

  await app.playAt(fixtureTime + 5000);
  for (const id of ['btnFwd', 'btnNextClip', 'btnFrameBack', 'btnFrameFwd']) {
    assert.equal(disabled(id), false, `${id} in the archive`);
  }
});

test('playback shortcuts flash the button they stand for', async () => {
  const app = await browser();
  const keydown = (props) => app.win.document.events.keydown.forEach((fn) => fn({
    defaultPrevented: false, preventDefault() {}, target: {}, ...props,
  }));
  app.state.hasRecordings = true;
  app.state.tiles[0].mode = 'playback';            // frame steps live in the archive

  keydown({ key: ' ' });
  assert.equal(app.element('btnPause').classList.contains('key-flash'), true, 'space');
  keydown({ key: 'ArrowLeft' });
  assert.equal(app.element('btnFrameBack').classList.contains('key-flash'), true, 'arrow left');
  keydown({ key: 'ArrowRight' });
  assert.equal(app.element('btnFrameFwd').classList.contains('key-flash'), true, 'arrow right');
  keydown({ key: 'j' });
  assert.equal(app.element('btnBack').classList.contains('key-flash'), true, 'j');
  keydown({ key: 'l' });
  assert.equal(app.element('btnFwd').classList.contains('key-flash'), true, 'l');

  // Without footage the playback keys stay inert, so nothing flashes.
  const idle = await browser();
  idle.state.hasRecordings = false;
  idle.win.document.events.keydown.forEach((fn) => fn({
    defaultPrevented: false, preventDefault() {}, target: {}, key: ' ',
  }));
  assert.equal(idle.element('btnPause').classList.contains('key-flash'), false);
});

test('shortcut resolution and theater mode follow the desktop rules', async () => {
  const app = await browser();
  assert.equal(app.resolveShortcut({ key: ' ' }, {}), 'pause');
  assert.equal(app.resolveShortcut({ key: ' ' }, { button: true }), null);
  // Arrows step frames here; in live PTZ consumes them first (ptz.js).
  assert.equal(app.resolveShortcut({ key: 'ArrowLeft' }, {}), 'frameBack');
  assert.equal(app.resolveShortcut({ key: 'ArrowRight' }, {}), 'frameForward');
  // Only the documented set stays global; the PTZ keys are handled in ptz.js.
  for (const key of ['e', 's', 'a', 'f', 'p', 'n', 't', 'w', 'q', 'd']) {
    assert.equal(app.resolveShortcut({ key }, {}), null, key);
  }
  assert.equal(app.resolveShortcut({ key: '?' , shiftKey: true }, {}), 'help');
  assert.equal(app.resolveShortcut({ key: '1' }, { typing: true }), null);
  assert.equal(app.resolveShortcut({ key: 'j' }, { typing: true }), null);
  assert.equal(app.resolveShortcut({ key: '1' }, {}), 'layout:1');
  assert.equal(app.resolveShortcut({ key: '2' }, {}), 'layout:2');
  assert.equal(app.resolveShortcut({ key: '4' }, {}), 'layout:4');
  assert.equal(app.resolveShortcut({ key: '6' }, {}), 'layout:6');
  assert.equal(app.resolveShortcut({ key: '3' }, {}), null);
  assert.equal(app.resolveShortcut({ key: '5' }, {}), null);
  assert.equal(app.resolveShortcut({ key: '+' }, {}), 'zoomIn');
  assert.equal(app.resolveShortcut({ key: '-' }, {}), 'zoomOut');
  assert.equal(app.resolveShortcut({ key: 'j', altKey: true }, {}), null);
  assert.equal(app.resolveShortcut({ key: 'j' }, {}), 'back30');
  assert.equal(app.resolveShortcut({ key: 'J', shiftKey: true }, {}), 'back30');
  assert.equal(app.resolveShortcut({ key: 'k' }, {}), 'pause');
  assert.equal(app.resolveShortcut({ key: 'l' }, {}), 'forward30');
  assert.equal(app.resolveShortcut({ key: 'L', shiftKey: true }, {}), 'forward30');

  app.state.channelCount = 2;
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  app.state.tiles[0].mode = app.state.tiles[1].mode = 'paused';
  assert.equal(app.timelineLanes().length, 2);
  app.setTheater(true);
  assert.equal(app.state.theater, true);
  assert.equal(app.timelineLanes().length, 1);
  assert.equal(app.timelineLanes()[0].channel, 1);
  app.setTheater(false);
  assert.equal(app.state.theater, false);
  assert.equal(app.timelineLanes().length, 2);
});

test('a tile can be deselected with Esc or a click on the empty grid', async () => {
  const app = await browser();
  const keydown = (props) => app.win.document.events.keydown.forEach((fn) => fn({
    defaultPrevented: false, preventDefault() {}, target: {}, ...props,
  }));
  const pointerdown = (target) => app.win.document.events.pointerdown.forEach((fn) => fn({ target }));

  // Two cameras in view: the selection may be dropped.
  app.state.channelCount = 2;
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  app.setActiveTile(app.state.tiles[0]);
  assert.equal(app.state.active, 0);
  assert.equal(app.element('tile0').classList.contains('active'), true);

  // Nothing else is open, so Esc drops the selection; PTZ keys then stay quiet.
  keydown({ key: 'Escape' });
  assert.equal(app.state.active, null);
  assert.equal(app.element('tile0').classList.contains('active'), false);

  app.setActiveTile(app.state.tiles[0]);
  assert.equal(app.state.active, 0);
  // A press in the grid gap (not on a tile) drops it again.
  pointerdown({ closest: (sel) => (sel === '.video-grid' ? {} : null) });
  assert.equal(app.state.active, null);

  // A press on a tile keeps the selection the tile's own handler sets.
  app.setActiveTile(app.state.tiles[0]);
  pointerdown({ closest: (sel) => (sel === '.video-grid' || sel === '.video-wrap' ? {} : null) });
  assert.equal(app.state.active, 0);
});

test('a single camera in view always stays selected', async () => {
  const app = await browser();
  const keydown = (props) => app.win.document.events.keydown.forEach((fn) => fn({
    defaultPrevented: false, preventDefault() {}, target: {}, ...props,
  }));

  app.setActiveTile(app.state.tiles[0]);
  keydown({ key: 'Escape' });
  assert.equal(app.state.active, 0, 'nothing to park with one camera');

  // A second camera in the grid makes deselecting meaningful again.
  app.state.channelCount = 2;
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  keydown({ key: 'Escape' });
  assert.equal(app.state.active, null);

  // Back to one camera: the grid picks it up again (also after a layout change).
  app.state.channelCount = 1;
  app.state.tiles[1].channel = null;
  app.applyLayout();
  assert.equal(app.state.active, 0);
  assert.equal(app.element('tile0').classList.contains('active'), true);
});

test('startup wires every tile, the ping and the status refresh', async () => {
  const app = await browser();
  // Regression 0.2.8: an undefined handler aborted the script before wiring and startup.
  assert.ok(app.element('video').events.playing);
  assert.ok(app.element('video6').events.timeupdate);
  assert.ok(app.element('tileStream').events.change);
  assert.ok(app.element('btnExport').events.click);
  app.setStreamInfo(true);
  await new Promise((r) => setTimeout(r, 0));
  assert.match(app.element('netPing').textContent, /net\.ping/);
});

test('a running picture clears the timeout error and stale pipelines are closed', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  app.element('video').events.timeupdate();
  assert.equal(tile.streamStatus, 'playing');
  assert.equal(app.element('videoMsg').classList.contains('hidden'), true);
});

test('an unplayable auto profile falls back to the camera default once', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  app.state.streamProfiles = [{ name: 'big', parameters: 'resolution=3840x2160' }];
  app.state.layoutSize = 1;
  app.goLive();
  assert.ok(tile.pipeline.parameters.includes('streamprofile=big'));
  tile.pipeline.rtsp.onError(new Error('decode'));
  assert.equal(tile.autoFallback, true);
  assert.ok(!tile.pipeline.parameters.some((p) => p.startsWith('streamprofile=')));
  tile.pipeline.rtsp.onError(new Error('again'));
  assert.equal(tile.streamStatus, 'error');
});

/** A live tile that is running: the picture moves and packets arrive. */
function runningTile(app, now = Date.now()) {
  const tile = app.state.tiles[0];
  app.goLive(true, tile);
  app.element('video').events.playing();
  tile.pipeline.tap({ type: 2, data: new Uint8Array(12) });
  tile.lastData = now;
  return tile;
}

test('a live stream that falls silent is asked for again, with growing pauses, until it returns', async () => {
  const app = await browser();
  const t0 = Date.now();
  const tile = runningTile(app, t0);
  const first = tile.pipeline;
  for (let s = 1; s <= 8; s++) { tile.video.currentTime = s; app.superviseStreams(t0 + s * 1000); }
  assert.equal(tile.pipeline, first, 'a short pause is normal');
  app.timers.length = 0;
  for (let s = 9; s <= 11; s++) app.superviseStreams(t0 + s * 1000);
  assert.equal(tile.pipeline, null, 'reported dead after about ten seconds');
  assert.notEqual(tile.streamStatus, 'playing', 'the tile no longer claims to be live');

  const pauses = [];
  for (let i = 0; i < 8; i++) {
    const { fn, ms } = app.timers.at(-1);
    pauses.push(ms);
    fn();
    assert.ok(tile.pipeline, 'tried again');
    tile.lose('silent');
  }
  assert.ok(pauses[0] <= 2500 && pauses[3] >= 12000 && pauses[3] <= 20000);
  assert.ok(pauses.every((ms) => ms <= 75000), 'never longer than about a minute');

  app.retryWaiting();
  assert.ok(tile.pipeline, 'back online: no waiting');
});

test('a late timer after sleep is not a dead stream', async () => {
  const app = await browser();
  const t0 = Date.now();
  const tile = runningTile(app, t0);
  const { pipeline } = tile;
  app.superviseStreams(t0 + 3600 * 1000);
  tile.pipeline.tap({ type: 3, data: new Uint8Array(8) });
  tile.lastData = t0 + 3601 * 1000;
  app.superviseStreams(t0 + 3601 * 1000);
  assert.equal(tile.pipeline, pipeline);
});

test('packets without a moving picture restart the stream', async () => {
  const app = await browser();
  const t0 = Date.now();
  const tile = runningTile(app, t0);
  for (let s = 1; s <= 20; s++) { tile.lastData = t0 + s * 1000; app.superviseStreams(t0 + s * 1000); }
  assert.equal(tile.pipeline, null);
});

test('live view that lags behind catches up or jumps to the live edge', async () => {
  const app = await browser();
  const t0 = Date.now();
  const tile = runningTile(app, t0);
  const { video } = tile;
  const buffered = (end) => { video.buffered = { length: 1, start: () => 0, end: () => end }; };
  const tickAt = (s) => { tile.lastData = t0 + s * 1000; app.superviseStreams(t0 + s * 1000); };
  video.currentTime = 10;
  buffered(14); tickAt(1);
  assert.equal(video.playbackRate, 1.1);
  buffered(10.5); tickAt(2);
  assert.equal(video.playbackRate, 1);
  buffered(40); tickAt(3);
  assert.equal(video.currentTime, 39.5);
});

test('an unreachable camera keeps the chosen resolution and is asked again', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  app.state.streamProfiles = [{ name: 'big', parameters: 'resolution=3840x2160' }];
  app.goLive();
  app.timers.at(-1).fn();                          // no answer within 15 s
  assert.equal(tile.autoFallback, false, 'nothing says that the profile is the problem');
  assert.equal(tile.streamStatus, 'error');
  app.timers.at(-1).fn();
  assert.ok(tile.pipeline.parameters.includes('streamprofile=big'));
});

test('missing rights are final, other refusals are asked again later', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  tile.autoFallback = true;
  app.goLive(false, tile);
  app.timers.length = 0;
  tile.pipeline.rtsp.onError(new Error('RTSP/1.0 403 Forbidden'));
  assert.equal(app.timers.filter((x) => x.ms > 7000).length, 0);
  app.goLive(false, tile);
  tile.pipeline.rtsp.onError(new Error('RTSP/1.0 503 Service Unavailable'));
  assert.ok(app.timers.at(-1).ms >= 45000);
});

test('export mode keeps the timeline and lets you draw a range to resize and move', async () => {
  const app = await browser();
  const T = fixtureTime + 120000;
  app.route((url) => {
    if (url.pathname.includes('exportrecording.cgi')) return fileResponse();
    return recordings(1, recording('clip', fixtureTime, fixtureTime + 600000));
  });
  await app.playAt(T);
  app.setView(T - 5 * 60000, T + 5 * 60000, { fetch: false });
  await app.refreshRecordings();
  const view = [app.state.viewStart, app.state.viewEnd];
  const button = app.element('btnExport');
  assert.equal(app.element('btnExportLabel').textContent, 'exp.mode');
  button.events.click();
  assert.equal(app.state.selectMode, true);
  // Entering the export mode must not jump or zoom the timeline.
  assert.deepEqual([app.state.viewStart, app.state.viewEnd], view);
  assert.equal(app.state.selStart, null);
  assert.equal(app.state.selEnd, null);
  assert.equal(app.element('btnExportLabel').textContent, 'exp.saveSelection');
  assert.equal(button.disabled, true, 'draw a range first');
  assert.equal(app.element('selTime').textContent, 'exp.selectHint');
  assert.equal(app.element('selStats').textContent, '');

  const canvas = app.element('timeline');
  const x = (time) => ((time - app.state.viewStart) / (app.state.viewEnd - app.state.viewStart)) * 800;
  const px = (ms) => (ms / (app.state.viewEnd - app.state.viewStart)) * 800;
  const drag = (from, to) => {
    canvas.events.pointerdown({ isPrimary: true, button: 0, pointerId: 1, offsetX: from, offsetY: 40 });
    canvas.events.pointermove({ isPrimary: true, button: 0, pointerId: 1, offsetX: to, offsetY: 40 });
    canvas.events.pointerup({ isPrimary: true, button: 0, pointerId: 1, offsetX: to, offsetY: 40 });
  };
  drag(x(T - 60000), x(T + 60000));               // draw a two-minute range
  assert.deepEqual([app.state.selStart, app.state.selEnd], [T - 60000, T + 60000]);
  assert.equal(button.disabled, false);
  // The bar shows the footage inside the range, not the selected wall time.
  assert.match(app.element('selStats').textContent, /2 min 00 s/);
  assert.match(app.element('selStats').textContent, /exp\.footage/);
  assert.match(app.element('selTime').textContent, /–/);
  assert.equal(app.element('expInfo').textContent, '');
  assert.deepEqual([app.state.viewStart, app.state.viewEnd], view);

  drag(x(T + 60000), x(T + 60000) + px(30000));  // end edge: +30 s
  assert.equal(app.state.selEnd, T + 90000);
  drag(x(T - 60000), x(T - 60000) - px(10000));  // start edge: -10 s
  assert.equal(app.state.selStart, T - 70000);
  drag(x(T) + px(30000), x(T) + px(50000));      // body (away from the playhead): both +20 s
  assert.deepEqual([app.state.selStart, app.state.selEnd], [T - 50000, T + 110000]);

  // A click outside the frame seeks but keeps the frame.
  const click = { isPrimary: true, button: 0, pointerId: 2, offsetX: 700, offsetY: 40 };
  canvas.events.pointerdown(click);
  canvas.events.pointerup(click);
  assert.deepEqual([app.state.selStart, app.state.selEnd], [T - 50000, T + 110000]);

  button.events.click();
  await ticks();
  assert.match(app.requests.find((u) => u.pathname.includes('exportrecording.cgi')).href, /recordingid=clip/);
  assert.equal(app.downloads[0], 'blob:mock');
  assert.match(app.names[0], /\.mkv$/);
  assert.match(app.element('expInfo').textContent, /exp\.done/);

  // Changing the range drops the previous export summary.
  app.state.selStart = T - 60000;
  app.state.selEnd = T + 120000;
  app.syncSelectionInputs();
  assert.equal(app.element('expInfo').textContent, '');

  app.element('btnClearSel').events.click();
  assert.equal(app.state.selectMode, false);
  assert.equal(app.state.selStart, null);
  assert.equal(app.element('btnExportLabel').textContent, 'exp.mode');
});

test('play/pause sits between two equal halves and held tiles without footage show no time', () => {
  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  const css = readFileSync(require.resolve('../app/html/style.css'), 'utf8');
  const transport = html.slice(html.indexOf('class="transport"'), html.indexOf('class="controls-side end"'));
  assert.equal((transport.match(/class="transport-half/g) || []).length, 2);
  assert.ok(transport.indexOf('id="btnPause"') > transport.indexOf('transport-half start'));
  assert.ok(transport.indexOf('id="btnPause"') < transport.lastIndexOf('class="transport-half"'));
  assert.match(css, /\.transport\s*\{[^}]*grid-template-columns:\s*1fr auto 1fr/);
  assert.match(css, /\.video-wrap\.no-recording \.clock\s*\{\s*display:\s*none/);
  // Name, time and tools share one tab centered below the picture, not an overlay on it.
  assert.match(css, /\.video-wrap > \.tile-bar\s*\{[^}]*order:\s*1[^}]*align-self:\s*center/);
  const bar = html.match(/<div class="tile-bar">([\s\S]*?)\n {10}<\/div>/)[1];
  assert.match(bar, /class="tile-label"/);
  assert.match(bar, /class="tile-tools"/);
  assert.doesNotMatch(html, /jumpForm|jumpTime|btnClip/);
});

test('double-clicking a tile zooms to 1-up and back to the saved multi-view', async () => {
  const app = await browser();
  app.state.channelCount = 2;
  app.state.channels = [{ camera: 1 }, { camera: 2 }];
  app.state.sourceCatalog = ['1', '2'];
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  app.state.layout = '2';
  app.applyLayout();
  assert.equal(app.state.layoutSize, 2);

  app.goLiveAll();
  const zoomedPipeline = app.state.tiles[1].pipeline;
  app.element('tile1').events.dblclick({});
  assert.equal(app.state.zoomTile, 1);
  assert.equal(app.state.tiles[1].pipeline, zoomedPipeline, 'the zoomed tile keeps its stream');
  assert.equal(app.state.tiles[0].pipeline, null, 'the hidden tile stops');
  assert.equal(app.element('tile0').classList.contains('zoom-hidden'), true);
  assert.equal(app.state.active, 1);

  app.element('tile1').events.dblclick({});
  assert.equal(app.state.zoomTile, null);
  assert.equal(app.state.layoutSize, 2);
  assert.equal(app.state.tiles[0].channel, 1);
  assert.equal(app.state.tiles[1].channel, 2);
  assert.equal(app.state.tiles[1].pipeline, zoomedPipeline, 'still no reload on the way back');
  assert.ok(app.state.tiles[0].pipeline, 'the other tile joins again');
  assert.equal(app.state.active, 1);
});

test('the centered channel button keeps its position while pressed', () => {
  const css = readFileSync(require.resolve('../app/html/style.css'), 'utf8');
  assert.match(css, /\.tile-empty-cta:active\s*\{[^}]*translate\(-50%,\s*-50%\)/);
});

test('both duplicate channels dim and warn when there is no footage at the held time', async () => {
  const app = await browser();
  app.state.channelCount = 2;
  app.state.channels = [{ camera: 1 }, { camera: 2 }];
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  app.setView(fixtureTime - 60000, fixtureTime + 60000, { fetch: false });
  app.state.recordingsByChannel.set(1, { recs: [], unknown: [], complete: true });
  app.state.recordingsByChannel.set(2, { recs: [], unknown: [], complete: true });
  assert.equal(app.footageAt(1, fixtureTime), false);
  assert.equal(app.footageAt(1, fixtureTime - 120000), null); // outside loaded view

  app.route(() => recordings(0));
  await app.playAt(fixtureTime, { tile: app.state.tiles[0] });
  await app.playAt(fixtureTime, { tile: app.state.tiles[1] });
  for (const tile of [app.state.tiles[0], app.state.tiles[1]]) {
    assert.equal(tile.noRecording, true);
    assert.equal(tile.el.classList.contains('no-recording'), true);
    assert.equal(app.element(tile.id === 0 ? 'videoMsg' : `videoMsg${tile.id + 1}`).textContent, 'video.noRecording');
    assert.equal(app.element(tile.id === 0 ? 'videoMsg' : `videoMsg${tile.id + 1}`).classList.contains('hidden'), false);
  }
});

test('audio rejected by the camera falls back to a muted video stream', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  app.element('tileAudio').events.click();
  assert.equal(tile.audio, true);
  assert.ok(tile.pipeline.parameters.includes('audio=1'));
  assert.ok(tile.pipeline.parameters.includes('audiocodec=aac'));
  // First rejection: ask for the camera's own codec (G.711 on intercoms) instead of AAC.
  tile.pipeline.rtsp.onError(new Error('RTSP/1.0 400 Bad Request'));
  assert.equal(tile.audioAnyCodec, true);
  assert.ok(tile.pipeline.parameters.includes('audio=1'));
  assert.equal(tile.pipeline.parameters.includes('audiocodec=aac'), false);
  // Second rejection: muted video.
  tile.pipeline.rtsp.onError(new Error('RTSP/1.0 400 Bad Request'));
  assert.equal(tile.audio, false);
  assert.equal(tile.audioFailed, true);
  assert.ok(tile.pipeline.parameters.includes('audio=0'));
  assert.match(app.element('toast').textContent, /tile\.audio\.failed/);
  assert.equal(app.rtspReason(new Error('RTSP/1.0 400 Bad Request\r\nCSeq: 2')), '400 Bad Request');
  assert.notEqual(tile.streamStatus, 'error');
});

test('the continuous recording controls are gone', async () => {
  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  assert.equal(html.includes('recEnableRow'), false);
  assert.equal(html.includes('recDisableRow'), false);
  assert.equal(html.includes('Daueraufzeichnung'), false);
});

test('an ongoing recording remains open when it has no stop time', async () => {
  const app = await browser();
  const now = Date.now();
  const rows = app.parseRecordings(xml('recordings', {}, [recording('live', now - 3600000, null, { recordingstatus: 'recording' })]));
  assert.equal(rows[0].status, 'recording');
  assert.ok(app.recStop(rows[0]) >= now);
});

test('pausing keeps the frame and does not claim no recording when footage exists', async () => {
  const app = await browser();
  app.route(() => recordings(1, recording('live', Date.now() - 3600000, Date.now() + 3600000, { recordingstatus: 'recording' })));
  app.element('btnPause').events.click();
  const tile = app.state.tiles[0];
  const direct = await app.findRecordingAtOrAfter(tile.pausedAt, { channel: tile.channel });
  assert.ok(direct.rec, JSON.stringify({ direct, pausedAt: tile.pausedAt, now: Date.now(), channel: tile.channel }));
  await app.verifyPausedFootage(tile, tile.pausedAt);
  assert.equal(tile.mode, 'paused');
  assert.equal(tile.noRecording, false);
  assert.equal(tile.el.classList.contains('no-recording'), false);
  assert.doesNotMatch(app.element('videoMsg').textContent, /video\.noRecording/);
});

test('a late seek does not override returning to live', async () => {
  const app = await browser();
  const query = deferred();
  app.route(() => query.response);
  const seek = app.playAt(fixtureTime + 10000);
  assert.match(app.element('modeBadge').textContent, /seeking/);
  assert.equal(app.element('btnLive').disabled, false);
  app.goLive();
  query.resolve(recordings(1, recording('old')));
  await seek;
  assert.equal(app.state.mode, 'live');
  assert.match(app.state.pipeline.parameters[0], /^camera=/);
});

test('the newest seek wins and an old error changes neither stream nor message', async () => {
  const app = await browser();
  const first = deferred(), second = deferred();
  const queue = [first, second];
  app.route(() => queue.shift().response);
  const old = app.playAt(fixtureTime + 1000);
  const current = app.playAt(fixtureTime + 2000);
  second.resolve(recordings(1, recording('new')));
  await current;
  first.resolve(bad(500));
  await old;
  assert.equal(app.state.rec.id, 'new');
  assert.match(app.element('videoMsg').textContent, /video.connecting/);
});

test('automatic continuation respects a newer pause', async () => {
  const app = await browser();
  app.route(() => recordings(1, recording('first')));
  await app.playAt(fixtureTime + 20000);
  const query = deferred();
  app.route(() => query.response);
  const ending = app.onRecordingEnded();
  app.togglePause();
  query.resolve(recordings(1, recording('next', fixtureTime + 60000)));
  await ending;
  assert.equal(app.state.mode, 'paused');
  assert.equal(app.state.pipeline, null);
});

test('switching channels during a seek keeps the target time but rejects the old channel response', async () => {
  const app = await browser();
  app.state.channelCount = 2;
  app.state.sourceCatalog = ['1', '2'];
  const oldQuery = deferred(), newQuery = deferred();
  const queue = [oldQuery, newQuery];
  const time = fixtureTime + 15000;
  // Seeks use maxnumberofresults=200; timeline and status refreshes use a larger page.
  app.route((url) => url.searchParams.get('maxnumberofresults') === '200' ? queue.shift().response : recordings(0));
  const old = app.playAt(time);
  app.setChannel(2);
  newQuery.resolve(recordings(1, recording('channel2', fixtureTime, undefined, { source: '2' })));
  await tick();
  oldQuery.resolve(recordings(1, recording('channel1', fixtureTime, undefined, { source: '1' })));
  await old;
  assert.equal(app.state.rec.id, 'channel2');
  assert.equal(app.state.startWall, time);
});

test('pipeline state is isolated per tile and the accessors follow the active tile', async () => {
  const app = await browser();
  const first = app.activeTile();
  const second = app.state.tiles[1];
  second.channel = 2;
  second.visible = true;

  const closed = [];
  first.pipeline = { close: () => closed.push('first') };
  second.pipeline = { close: () => closed.push('second') };
  const firstGeneration = first.generation;
  const secondGeneration = second.generation;
  app.stopPipeline(second);
  assert.deepEqual(closed, ['second']);
  assert.equal(second.pipeline, null);
  assert.ok(first.pipeline);
  assert.equal(second.generation, secondGeneration + 1);
  assert.equal(first.generation, firstGeneration);

  first.mode = 'playback';
  second.mode = 'live';
  first.pendingSeek = 42;
  assert.equal(app.state.mode, 'playback');
  assert.equal(app.state.pendingSeek, 42);
  app.state.active = 1;
  assert.equal(app.state.mode, 'live');
  assert.equal(app.state.pendingSeek, null);
  assert.equal(app.state.channel, 2);
  app.state.pendingSeek = 43;
  assert.equal(second.pendingSeek, 43);
  assert.equal(first.pendingSeek, 42);
});

test('layout and stream defaults follow channel count and view mode', async () => {
  const app = await browser();
  assert.equal(app.autoLayoutSize(), 1);
  app.state.channels = [{ camera: 1 }, { camera: 2 }];
  assert.equal(app.autoLayoutSize(), 2);
  app.state.channels = [{ camera: 1 }, { camera: 2 }, { camera: 3 }];
  assert.equal(app.autoLayoutSize(), 4);
  app.state.channels = Array.from({ length: 6 }, (_, i) => ({ camera: i + 1 }));
  assert.equal(app.autoLayoutSize(), 6);

  app.state.streamProfiles = [
    { name: 'low', parameters: 'resolution=640x360&bitrate=200' },
    { name: 'high', parameters: 'resolution=1920x1080&bitrate=4000' },
    { name: 'mid', parameters: 'resolution=1280x720&bitrate=1000' },
    { name: 'unknown', parameters: 'fps=25' },
  ];
  assert.deepEqual(app.rankedProfiles().map((x) => x.profile.name), ['low', 'mid', 'high']);
  const tile = app.state.tiles[0];
  tile.profile = 'auto';
  const show = (n) => app.state.tiles.forEach((t, i) => { t.visible = i < 4; t.channel = i < n ? i + 1 : null; });
  show(1);
  assert.equal(app.effectiveProfile(tile), 'high');
  show(2);
  assert.equal(app.effectiveProfile(tile), 'high', 'two streams still get the large profile');
  show(3);
  assert.equal(app.effectiveProfile(tile), 'low', 'above two streams the small one');
  tile.profile = 'mid';
  assert.equal(app.effectiveProfile(tile), 'mid');
});

test('a manual 4-tile layout keeps empty slots and allows a free channel choice', async () => {
  const app = await browser();
  app.state.channels = [{ camera: 1 }, { camera: 2 }, { camera: 3 }];
  app.state.layout = '4';
  app.applyLayout();
  assert.equal(app.state.layoutSize, 4);
  assert.equal(app.state.tiles[2].channel, 3);
  assert.equal(app.state.tiles[3].channel, null);
  assert.equal(app.state.tiles[3].visible, true);
  assert.equal(app.element('tile3').classList.contains('empty'), true);
  assert.equal(app.element('tileEmptyCta4').classList.contains('hidden'), false);
  assert.equal(app.element('tileChannel4').options[0].textContent, 'tile.empty');

  app.element('tileEmptyCta4').events.click();
  assert.equal(app.state.tiles[3].picker.classList.contains('hidden'), false);
  assert.ok(app.state.tiles[3].picker.options.length >= 2);
  app.state.tiles[3].picker.options[1].events.click();
  assert.equal(app.state.tiles[3].channel, 1);
  assert.equal(app.state.tiles[3].picker.classList.contains('hidden'), true);

  const select = app.element('tileChannel2');
  select.value = '3';
  select.events.change();
  assert.equal(app.state.tiles[1].channel, 3);
  assert.equal(app.state.tiles[1].channelTouched, true);
  assert.match(app.element('tileName2').textContent, /channel\.default/);
});

test('the layout selector switches 1/2/4/6 and keeps the first six channels', async () => {
  const app = await browser();
  app.state.channels = Array.from({ length: 6 }, (_, i) => ({ camera: i + 1 }));
  const select = app.element('layoutSelect');
  select.value = '1';
  select.events.change({ target: select });
  assert.equal(app.state.layoutSize, 1);
  assert.equal(app.state.tiles[1].visible, false);

  select.value = '6';
  select.events.change({ target: select });
  assert.equal(app.state.layoutSize, 6);
  assert.equal(app.state.tiles[5].visible, true);
  assert.equal(app.state.tiles[5].channel, 6);

  app.state.channels.push({ camera: 7 });
  select.value = 'auto';
  select.events.change({ target: select });
  assert.equal(app.state.layoutSize, 6);
  assert.equal(app.state.tiles[5].channel, 6);
});

test('each tile saves its own picture: live JPEG endpoint, playback and paused frames', async () => {
  const app = await browser();
  app.state.device.hostname = 'axis-1.lab';
  app.route((url) => (url.pathname.endsWith('/jpg/image.cgi')
    ? fileResponse([0xff, 0xd8, 0xff], 'image/jpeg')
    : undefined));
  const camera = app.element('tileSnapshot');
  assert.match(app.element('modeBadge').textContent, /connecting/);
  assert.equal(camera.disabled, true, 'no picture yet');
  app.element('video').events.playing();
  assert.equal(app.element('modeBadge').textContent, 'badge.live');
  // The Live | Archive switch shows where we are.
  assert.equal(app.element('btnLive').classList.contains('active'), true);
  assert.equal(app.element('btnArchive').classList.contains('active'), false);
  assert.equal(camera.disabled, false);
  camera.events.click({ stopPropagation() {} });
  await ticks();
  assert.match(app.requests.find((u) => u.pathname.endsWith('/jpg/image.cgi')).href, /\/axis-cgi\/jpg\/image\.cgi/);
  assert.equal(app.downloads[0], 'blob:mock');
  assert.match(app.names[0], /^axis-1\.lab_snapshot_/);
  assert.ok(app.downloadRate() > 0, 'the snapshot JPEG counts as traffic to this browser');

  app.state.tiles[0].video.videoWidth = 640;
  app.state.tiles[0].video.videoHeight = 360;
  app.route(() => recordings(1, recording('clip')));
  await app.playAt(fixtureTime + 1000);
  app.element('video').events.playing();
  assert.equal(app.element('btnLive').classList.contains('active'), false);
  assert.equal(app.element('btnArchive').classList.contains('active'), true);
  assert.equal(camera.disabled, false);
  camera.events.click({ stopPropagation() {} });
  assert.equal(app.downloads.length, 2);
  assert.match(app.downloads[1], /^data:image\/jpeg/);

  const paused = app.element('btnPause');
  paused.events.click();
  assert.equal(camera.disabled, false);
  camera.events.click({ stopPropagation() {} });
  assert.equal(app.downloads.length, 3);
  assert.match(app.downloads[2], /^data:image\/jpeg/);
});

test('outside the export mode a drag in the timeline only pans', async () => {
  const app = await browser();
  app.element('btnPause').events.click();          // archive: the timeline unfolds
  app.setView(fixtureTime, fixtureTime + 60000, { fetch: false });
  const canvas = app.element('timeline');
  for (const offsetY of [5, 40]) {       // time ruler and lane
    const before = app.state.viewStart;
    canvas.events.pointerdown({ isPrimary: true, button: 0, pointerId: 1, offsetX: 100, offsetY, shiftKey: true });
    canvas.events.pointermove({ isPrimary: true, button: 0, pointerId: 1, offsetX: 320, offsetY, shiftKey: true });
    canvas.events.pointerup({ isPrimary: true, button: 0, pointerId: 1, offsetX: 320, offsetY, shiftKey: true });
    assert.equal(app.state.selStart, null);
    assert.ok(app.state.viewStart < before, 'the view moved instead');
  }
});

test('timeline messages sit in the timeline panel and vanish when empty', async () => {
  const app = await browser();
  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  const status = app.element('timelineStatus');
  assert.ok(html.indexOf('id="timelineStatus"') > html.indexOf('class="timeline-panel"'));
  assert.equal(status.classList.contains('hidden'), false); // the startup fetch found no recordings
  app.state.viewStart = fixtureTime;
  app.state.viewEnd = fixtureTime + 60000;
  app.route(() => recordings(1, recording('clip', fixtureTime, fixtureTime + 60000)));
  await app.refreshRecordings();
  assert.equal(status.textContent, '');
  assert.equal(status.classList.contains('hidden'), true);
  app.route(() => recordings(0));
  await app.refreshRecordings();
  assert.equal(status.textContent, 'tl.empty');
  assert.equal(status.classList.contains('hidden'), false);
});

test('calendar views include a full 25-hour or 23-hour local day', async () => {
  const app = await browser();
  for (const [month, day, hours] of [[9, 25, 25], [2, 29, 23]]) {
    app.showDay(new Date(2026, month, day).getTime());
    assert.equal((app.state.viewEnd - app.state.viewStart) / 3600000, hours);
    assert.equal(new Date(app.state.viewEnd).getHours(), 0);
  }
});

test('a timeline export keeps the second occurrence of a repeated local time', async () => {
  const app = await browser();
  const second = Date.UTC(2026, 9, 25, 1, 30, 0, 123);
  app.state.selStart = second;
  app.state.selEnd = second + 30000;
  app.syncSelectionInputs();
  assert.match(app.element('expStart').value, /T02:30/);
  assert.equal(app.selectedExportRange()[0], second);
  assert.equal(app.selectedExportRange()[1], second + 30000);
});

test('a short page is complete even when the camera reports a misleading total', async () => {
  const app = await browser();
  // Regression: 0.2.0-0.2.2 discarded these rows and left the timeline empty.
  app.route(() => recordings(900, recording('visible')));
  const result = await app.listRecordings(fixtureTime, fixtureTime + 60000);
  assert.equal(result.recs.length, 1);
  assert.equal(result.complete, true);
  assert.equal(app.requests.length, 1);
});

test('pagination deduplicates the boundary and a stalled page keeps partial results', async () => {
  const app = await browser();
  const rows = Array.from({ length: 5000 }, (_, i) => recording(`part${i}`));
  app.route((url) => url.searchParams.has('startatresultnumber') ? recordings(5001, rows.at(-1), recording('last')) : recordings(5001, ...rows));
  const result = await app.listRecordings(fixtureTime, fixtureTime + 60000);
  assert.equal(result.recs.length, 5001);
  assert.equal(result.recs.at(-1).id, 'last');
  assert.equal(result.complete, true);
  assert.equal(app.requests.at(-1).searchParams.get('startatresultnumber'), '5000');
  // A camera that ignores the paging argument must not blank the timeline.
  app.route(() => recordings(6000, ...rows));
  const partial = await app.listRecordings(fixtureTime, fixtureTime + 60000);
  assert.equal(partial.recs.length, 5000);
  assert.equal(partial.complete, false);
});

test('numbered channels do not silently inherit Quad or ambiguous footage', async () => {
  const app = await browser();
  app.state.channelCount = 2;
  const rows = [{ source: '1' }, { source: 'Quad' }, { source: '' }];
  assert.equal(app.selectChannel(rows, 2).recs.length, 0);
  assert.equal(app.selectChannel(rows, 2).unknown.length, 2);
  app.state.sourceCatalog = ['0', '1', 'Quad'];
  assert.equal(app.selectChannel(rows, 2).recs[0], rows[0]);
  assert.equal(app.selectChannel(rows, 1).recs.length, 0);
  app.state.sourceCatalog = ['1', '2'];
  assert.equal(app.selectChannel(rows, 1).recs[0], rows[0]);
});

test('a sole catalog source belongs to the first enabled channel on a two-view camera', async () => {
  const app = await browser();
  app.state.channelCount = 2;
  app.state.sourceCatalog = ['1'];
  app.state.viewStart = fixtureTime - 60000;
  app.state.viewEnd = fixtureTime + 120000;
  const marker = fixtureTime + 10000;
  app.route(() => recordings(2,
    recording('continuous', fixtureTime, fixtureTime + 60000, { source: '1' }),
    recording('motion', marker, marker + 5000, { source: '1', recordingtype: 'triggered' }),
  ));
  await app.refreshRecordings();
  assert.equal(JSON.stringify(app.state.recordings.map((r) => [r.id, r.type])), '[["continuous","continuous"],["motion","triggered"]]');
  assert.equal(app.state.unassignedRecordings.length, 0);
  assert.equal(app.selectChannel([{ source: '1' }], 2).recs.length, 0);
  const zeroBased = [{ source: '0' }, { source: '1' }];
  const picked = app.selectChannel(zeroBased, 1).recs;
  assert.equal(picked.length, 1);
  assert.equal(picked[0], zeroBased[0]); // explicit numbering wins
});

test('an ambiguous lookup offers explicit playback and exports only the opened recording', async () => {
  const app = await browser();
  app.state.channelCount = 2;
  app.route((url) => {
    if (url.pathname.includes('exportrecording.cgi')) return fileResponse();
    return recordings(2,
      recording('ambiguous', fixtureTime, undefined, { source: '1' }),
      recording('missing', fixtureTime, undefined, { source: '' }),
    );
  });
  await app.playAt(fixtureTime + 10000);
  assert.equal(app.state.mode, 'paused');
  assert.equal(app.state.pipeline, null);
  const buttons = app.element('sourceChoiceList').options;
  assert.equal(buttons.length, 2);
  assert.match(buttons[0].textContent, /sourceChoice/);
  const second = buttons[1];
  buttons[0].events.click();
  assert.equal(app.state.pipeline.parameters[0], 'recordingid=ambiguous');
  assert.match(app.element('manualSourceInfo').textContent, /manualSource/);
  await app.doExport(fixtureTime, fixtureTime + 30000);
  const exports = app.requests.filter((u) => u.pathname.includes('exportrecording.cgi'));
  assert.equal(exports.length, 1);
  assert.match(exports[0].href, /recordingid=ambiguous/);
  assert.doesNotMatch(exports[0].href, /_ch1/);
  assert.equal(app.downloads.length, 1);
  assert.equal(app.downloads[0], 'blob:mock');
  app.goLive();
  second.events.click();
  assert.equal(app.state.mode, 'live');
  assert.equal(app.state.manualRecording, null);
});

test('playback controls use inline icons and frame-step buttons', async () => {
  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  const strings = readFileSync(require.resolve('../app/html/i18n.js'), 'utf8');
  assert.match(html, /id="btnFrameBack"/);
  assert.match(html, /id="btnFrameFwd"/);
  assert.match(html, /<symbol id="ic-frame-back"/);
  assert.match(html, /<symbol id="ic-pause"/);
  assert.match(html, /id="pauseIcon"[^>]*href="#ic-pause"/);
  assert.doesNotMatch(html, /id="btnBack5"/, 'the 5 s jumps are gone');
  assert.doesNotMatch(html, /[⏪⏸⏩⏭📷]/u);
  assert.doesNotMatch(strings, /[⏪⏸⏩⏭📷]/u);
});

test('the frame-step buttons move the paused picture by one frame', async () => {
  const app = await browser();
  app.route(() => recordings(1, recording('daily', fixtureTime, fixtureTime + 60000)));
  await app.playAt(fixtureTime + 20000);
  const tile = app.state.tiles[0];
  tile.baseCt = 10;                               // media 10 s maps to the requested time
  tile.video.currentTime = 10;
  const frame = 1 / 25;                           // no stream rate reported: 25 fps

  app.element('btnFrameFwd').events.click();
  assert.equal(app.state.mode, 'paused', 'a step shows a still picture');
  assert.ok(Math.abs(tile.video.currentTime - (10 + frame)) < 1e-9);
  assert.equal(tile.pausedAt, fixtureTime + 20000 + 40);

  app.element('btnFrameBack').events.click();
  assert.ok(Math.abs(tile.video.currentTime - 10) < 1e-9);
  assert.equal(tile.pausedAt, fixtureTime + 20000);
});

test('the frame step does not pull live view into the archive', async () => {
  const app = await browser();
  app.route(() => recordings(1, recording('daily', Date.now() - 120000, Date.now() - 60000)));
  await app.playAt(Date.now());
  assert.equal(app.state.mode, 'live');
  assert.equal(app.element('btnFrameBack').disabled, true);
  app.win.document.events.keydown.forEach((fn) => fn({
    defaultPrevented: false, preventDefault() {}, target: {}, key: 'ArrowLeft',
  }));
  assert.equal(app.state.mode, 'live');
});

test('a channel range export still refuses ambiguous footage without an explicit selection', async () => {
  const app = await browser();
  app.state.channelCount = 2;
  app.route(() => recordings(1, recording('ambiguous', fixtureTime, undefined, { source: '1' })));
  await app.doExport(fixtureTime, fixtureTime + 30000);
  assert.match(app.element('expInfo').textContent, /err.source/);
  assert.equal(app.downloads.length, 0);
});

test('clip planning favors continuous recording, preserves sub-second footage and identifies gaps', async () => {
  const app = await browser();
  const parts = app.planExport([
    { id: 'event', type: 'triggered', start: 100, stop: 900 },
    { id: 'continuous', type: 'continuous', start: 250, stop: 500 },
  ], 0, 1000);
  assert.equal(JSON.stringify(parts.map(({ r, s, e }) => [r.id, s, e])), JSON.stringify([
    ['event', 100, 250], ['continuous', 250, 500], ['event', 500, 900],
  ]));
});

test('mkvconcat merges equal video parameters and splits when they differ', async () => {
  const { concat } = loadMkvConcat();
  const result = await concat([
    mkvStream(mkvPart({ priv: [1, 2, 3] })),
    mkvStream(mkvPart({ priv: [9, 8, 7] })),
  ], { includeAudio: true });
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].parts, 2);
  assert.ok(result.files[0].blob.size > 0);
  assert.ok(result.files[0].durationMs > 0);

  const split = await concat([
    mkvStream(mkvPart()),
    mkvStream(mkvPart({ width: 320, height: 180 })),
  ], { startTimes: [1000, 2000] });
  assert.equal(split.files.length, 2);
  assert.deepEqual(Array.from(split.files, (f) => f.parts), [1, 1]);
  assert.deepEqual(Array.from(split.files, (f) => f.startTimeMs), [1000, 2000]);
  assert.ok(split.files.every((f) => f.blob.size > 0));

  // A -> B -> A is grouped by format: two files, the A parts share one.
  const alternating = await concat([
    mkvStream(mkvPart()),
    mkvStream(mkvPart({ width: 320, height: 180 })),
    mkvStream(mkvPart()),
  ]);
  assert.equal(alternating.files.length, 2);
  assert.deepEqual(Array.from(alternating.files, (f) => f.parts), [2, 1]);
  assert.deepEqual(Array.from(alternating.files, (f) => f.firstPart), [0, 1]);
});

test('one broken part does not cost the rest of a merged export', async () => {
  const { concat } = loadMkvConcat();
  const broken = async () => { throw new Error('part gone'); };
  const cut = async () => {
    const [bytes] = await new Response(await mkvStream(mkvPart())()).arrayBuffer().then((b) => [new Uint8Array(b)]);
    return new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, -2)); c.error(new Error('connection lost')); } });
  };
  await assert.rejects(concat([mkvStream(mkvPart()), broken]), /part gone/, 'strict without the option');
  const result = await concat([broken, mkvStream(mkvPart()), cut, mkvStream(mkvPart())],
    { tolerant: true, startTimes: [1000, 2000, 3000, 4000] });
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].startTimeMs, 2000);
  assert.deepEqual(Array.from(result.failed, (f) => f.part), [0, 2]);
  await assert.rejects(concat([broken, broken], { tolerant: true }), /part gone/);
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(concat([mkvStream(mkvPart()), broken], { tolerant: true, signal: abort.signal }));
});

test('an export downloads immediately without a confirmation dialog', async () => {
  const app = await browser();
  app.route((url) => {
    if (url.pathname.includes('exportrecording.cgi')) return fileResponse();
    return recordings(1, recording('clip', fixtureTime + 1000, fixtureTime + 20000));
  });
  await app.doExport(fixtureTime, fixtureTime + 30000);
  assert.equal(app.messages.length, 0);
  const url = app.requests.find((u) => u.pathname.includes('exportrecording.cgi'));
  assert.match(url.href, /recordingid=clip/);
  assert.equal(app.downloads[0], 'blob:mock', 'fetched through the page, then saved');
  assert.ok(app.downloadRate() > 0, 'the export counts as traffic to this browser');
  assert.match(app.element('expInfo').textContent, /exp\.done/);
});

test('an export over several recordings merges every clip into one file', async () => {
  const app = await browser();
  const parts = [];
  app.win.MkvConcat = {
    MkvConcatIncompatibleError: class extends Error {},
    concat: async (sources, opts) => {
      for (const source of sources) parts.push(await source());
      assert.deepEqual(Array.from(opts.startTimes), [fixtureTime, fixtureTime + 40000]);
      opts.onProgress?.({ part: sources.length, parts: sources.length, bytes: 16 });
      return { files: [{ blob: { size: 16 }, durationMs: 30000, parts: sources.length, startTimeMs: fixtureTime }] };
    },
  };
  app.route((url) => {
    if (url.pathname.includes('exportrecording.cgi')) {
      return { ok: true, headers: { get: () => 'video/x-matroska' }, body: 'mkv' };
    }
    return recordings(2,
      recording('first', fixtureTime, fixtureTime + 20000),
      recording('second', fixtureTime + 40000, fixtureTime + 60000));
  });
  await app.doExport(fixtureTime, fixtureTime + 60000);
  assert.equal(parts.length, 2, 'both recordings are fetched');
  assert.equal(app.downloads.length, 1, 'one merged file, not one per clip');
  assert.match(app.downloads[0], /^blob:/);
  assert.ok(app.names[0].endsWith('.mkv'));
  assert.ok(app.downloadRate() > 0, 'merged parts count as traffic to this browser');
  assert.match(app.element('expInfo').textContent, /exp\.done/);
  assert.equal(app.element('expHint').classList.contains('hidden'), true);
});

test('an export with several video formats writes one merged file per format', async () => {
  const app = await browser();
  let starts;
  app.win.MkvConcat = {
    MkvConcatIncompatibleError: class extends Error {},
    concat: async (sources, opts) => {
      starts = opts.startTimes;
      for (const source of sources) await source();
      return { files: [
        { blob: { size: 8 }, durationMs: 20000, parts: 1, startTimeMs: fixtureTime },
        { blob: { size: 16 }, durationMs: 40000, parts: 2, startTimeMs: fixtureTime + 60000 },
      ] };
    },
  };
  app.route((url) => {
    if (url.pathname.includes('exportrecording.cgi')) {
      return { ok: true, headers: { get: () => 'video/x-matroska' }, body: 'mkv' };
    }
    return recordings(3,
      recording('a', fixtureTime, fixtureTime + 20000),
      recording('b', fixtureTime + 60000, fixtureTime + 80000),
      recording('c', fixtureTime + 90000, fixtureTime + 110000));
  });
  await app.doExport(fixtureTime, fixtureTime + 120000);
  assert.deepEqual(Array.from(starts), [fixtureTime, fixtureTime + 60000, fixtureTime + 90000]);
  assert.equal(app.downloads.length, 2, 'one merged file per parameter block');
  assert.match(app.names[0], /_p1_/);
  assert.match(app.names[1], /_p2_/);
  assert.match(app.element('expInfo').textContent, /exp\.files/);
  assert.match(app.element('expInfo').textContent, /"files":2/);
  assert.equal(app.element('expHint').classList.contains('hidden'), false);
  assert.match(app.element('expHint').textContent, /exp\.multiFormat/);
});

test('the old quick clip button is gone', async () => {
  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  assert.doesNotMatch(html, /btnQuickClip|exp\.quick/);
});

test('an export stops before review if the camera will not return all matching recordings', async () => {
  const app = await browser();
  // Full first page, more matches reported, but the camera ignores startatresultnumber.
  const rows = Array.from({ length: 5000 }, (_, i) => recording(`part${i}`, fixtureTime + i));
  app.route(() => recordings(6000, ...rows));
  await app.doExport(fixtureTime, fixtureTime + 30000);
  assert.match(app.element('expInfo').textContent, /err.incomplete/);
  assert.equal(app.messages.length, 0);
  assert.equal(app.downloads.length, 0);
});

test('a viewer can see active recording even without access to the disk list', async () => {
  const app = await browser();
  app.route((url) => {
    if (url.pathname.endsWith('/disks/list.cgi')) return bad(403);
    if (url.pathname.endsWith('/record/list.cgi')) return recordings(1, recording('active', Date.now() - 60000, null, { recordingstatus: 'recording' }));
  });
  await app.loadStorage();
  await app.refreshActiveRecording();
  assert.match(app.element('storageStatus').textContent, /storage.forbidden/);
  assert.equal(app.element('storageNone').classList.contains('hidden'), true, 'an unreachable API is not a missing card');
  assert.equal(app.state.recordingNow.get(1), true);
});


// ---------------------------------------------------------------- Regressions (review 2026-11-27)

const ticks = async (n = 10) => { for (let i = 0; i < n; i++) await tick(); };
const localInput = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};
function twoChannels(app) {
  app.state.channelCount = 2;
  app.state.channels = [{ camera: 1, name: 'K1' }, { camera: 2, name: 'K2' }];
  app.state.sourceCatalog = ['1', '2'];
}

test('the bandwidth adds up the per-track bitrates the stream library reports', async () => {
  const app = await browser();
  // media-stream-library: one value per track (video, audio).
  app.state.tiles[0].pipeline.bitrate = [2_000_000, 128_000];
  assert.equal(app.totalBitrate(), 2_128_000);
  app.setStreamInfo(true);
  app.updateBandwidth();
  assert.match(app.element('netRate').textContent, /2\.1 Mbit\/s/);
});

test('skipping forward in live view keeps the running streams', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  const running = tile.pipeline;
  app.skipForwardAll(5000);
  assert.equal(tile.pipeline, running);
  assert.equal(tile.mode, 'live');
});

test('a layout change keeps a pause and the current layout does not reconnect', async () => {
  const app = await browser();
  twoChannels(app);
  app.setLayout('1');
  const live = app.state.tiles[0].pipeline;
  app.setLayout('1');
  assert.equal(app.state.tiles[0].pipeline, live, 'same layout must not reconnect');

  app.element('btnPause').events.click();
  const pausedAt = app.state.tiles[0].pausedAt;
  app.setLayout('2');
  for (const tile of app.state.tiles.slice(0, 2)) {
    assert.equal(tile.visible, true);
    assert.equal(tile.mode, 'paused');
    assert.equal(tile.pipeline, null);
    assert.equal(tile.pausedAt, pausedAt);
  }
});

test('zooming a paused tile keeps it paused', async () => {
  const app = await browser();
  twoChannels(app);
  app.setLayout('2');
  app.element('btnPause').events.click();
  app.element('tile1').events.dblclick({});
  assert.equal(app.state.tiles[1].mode, 'paused');
  assert.equal(app.state.tiles[1].pipeline, null);
  app.element('tile1').events.dblclick({});
  assert.equal(app.state.tiles[0].channel, 1);
  assert.ok(app.state.tiles.slice(0, 2).every((tile) => tile.mode === 'paused' && tile.pipeline == null));
});

test('ambiguous source choices belong to their tile', async () => {
  const app = await browser();
  twoChannels(app);
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  app.state.layoutSize = 2;
  app.route(() => recordings(1, recording('nosource', fixtureTime, undefined, { source: '' })));
  await app.playAt(fixtureTime + 10000, { tile: app.state.tiles[0] });
  await app.playAt(fixtureTime + 10000, { tile: app.state.tiles[1] });
  const list = app.element('sourceChoiceList').options;
  assert.equal(list.length, 1, 'only the active tile lists its choices');

  app.element('tile1').events.pointerdown();
  assert.equal(list.length, 1);
  assert.match(app.element('sourceChoiceHint').textContent, /^K2: /);
  list[0].events.click();
  assert.equal(app.state.tiles[1].pipeline.parameters[0], 'recordingid=nosource');
  assert.equal(app.state.tiles[0].pipeline, null, 'the other tile still waits for its own choice');
  assert.equal(app.element('sourceChoices').classList.contains('hidden'), true);
});

test('a deliberately emptied tile stays empty after a reload', async () => {
  const app = await browser({
    session: { layout: '2', channels: [1, null], active: 0 },
    route: (url) => (url.searchParams.get('group') === 'Properties.Image.NbrOfViews'
      ? 'root.Properties.Image.NbrOfViews=2' : undefined),
  });
  await ticks();
  assert.equal(app.state.tiles[1].visible, true);
  assert.equal(app.state.tiles[1].channel, null);
});

test('only an RTSP rejection disables audio, and only for this session', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  app.element('tileAudio').events.click();
  assert.equal(app.local.get('minivms.audio.1'), '1');
  tile.pipeline.rtsp.onError(new Error('RTSP/1.0 415 Unsupported Media Type'));
  tile.pipeline.rtsp.onError(new Error('RTSP/1.0 415 Unsupported Media Type'));
  assert.equal(tile.audio, false);
  assert.equal(app.local.get('minivms.audio.1'), '1', 'the saved preference stays');

  const other = await browser();
  const second = other.state.tiles[0];
  other.element('tileAudio').events.click();
  other.win.mediaStreamLibrary.Html5VideoPipeline = class { constructor() { throw new Error('websocket'); } };
  other.goLive();
  assert.equal(second.audio, true, 'a connection failure is not an audio problem');
  assert.equal(second.streamStatus, 'error');
});

test('a recording without an audio track is requested without audio', async () => {
  const app = await browser();
  app.element('tileAudio').events.click();
  app.route(() => recordings(1, recording('silent')));
  await app.playAt(fixtureTime + 1000);
  assert.ok(app.state.pipeline.parameters.includes('audio=0'));
  app.route(() => recordings(1, recording('loud', fixtureTime, fixtureTime + 60000, {}, [xml('audio')])));
  await app.playAt(fixtureTime + 2000);
  assert.ok(app.state.pipeline.parameters.includes('audio=1'));
});

test('a drawn export range never reaches into the future', async () => {
  const app = await browser();
  const now = Date.now();
  app.setView(now - 300000, now + 100000, { fetch: false });
  app.element('btnExport').events.click();       // live: the view stays as it is
  assert.deepEqual([app.state.viewStart, app.state.viewEnd], [now - 300000, now + 100000]);
  const canvas = app.element('timeline');
  const x = (time) => ((time - app.state.viewStart) / (app.state.viewEnd - app.state.viewStart)) * 800;
  canvas.events.pointerdown({ isPrimary: true, button: 0, pointerId: 1, offsetX: x(now - 120000), offsetY: 40 });
  canvas.events.pointermove({ isPrimary: true, button: 0, pointerId: 1, offsetX: 790, offsetY: 40 });
  assert.ok(app.state.selEnd <= Date.now());
  assert.ok(app.state.selEnd - app.state.selStart >= 59000);
  const endX = ((app.state.selEnd - app.state.viewStart) / (app.state.viewEnd - app.state.viewStart)) * 800;
  canvas.events.pointerdown({ isPrimary: true, button: 0, pointerId: 2, offsetX: endX, offsetY: 40 });
  canvas.events.pointermove({ isPrimary: true, button: 0, pointerId: 2, offsetX: 790, offsetY: 40 });
  assert.ok(app.state.selEnd <= Date.now());
});

test('the production script has no debug logging', () => {
  const js = readFileSync(require.resolve('../app/html/app.js'), 'utf8');
  assert.doesNotMatch(js, /console\.log\(/);
});

test('light and dark mode follow the saved choice and refresh the timeline colors', async () => {
  const app = await browser();
  const root = app.win.document.documentElement;
  assert.equal(root.dataset.theme, 'dark'); // no system preference reported -> dark
  app.setTheme('light');
  assert.equal(root.dataset.theme, 'light');
  assert.equal(app.local.get('minivms.theme'), 'light');
  app.setTheme('dark');
  assert.equal(root.dataset.theme, 'dark');
  app.setTheme('nonsense');
  assert.equal(app.local.get('minivms.theme'), 'system');

  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  const css = readFileSync(require.resolve('../app/html/style.css'), 'utf8');
  // The theme is set before the first paint, and both palettes define the canvas colors.
  assert.ok(html.indexOf("localStorage.getItem('minivms.theme')") < html.indexOf('style.css'));
  for (const theme of ['dark', 'light']) {
    const block = css.match(new RegExp(`:root\\[data-theme="${theme}"\\][^{]*\\{([^}]*)\\}`))[1];
    for (const token of ['--bg', '--text', '--muted', '--accent', '--tl-bg', '--tl-future', '--tl-hatch', '--accent-strong', '--tl-playhead', '--sel', '--tl-night-rgb', '--tl-night-alpha', '--tl-day-rgb', '--tl-day-alpha']) {
      assert.match(block, new RegExp(`${token}:`), `${theme} ${token}`);
    }
  }
});

test('one text size: the stylesheet sets no other font size than the shared token', () => {
  const css = readFileSync(require.resolve('../app/html/style.css'), 'utf8');
  const sizes = [...css.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1].trim());
  // The only exception is the step number drawn inside the skip icons.
  assert.deepEqual([...new Set(sizes)].sort(), ['11px', 'var(--fs)']);
  assert.match(css, /--fs:\s*15px/);
});

test('one weight: the stylesheet only uses the shared weight token', () => {
  const css = readFileSync(require.resolve('../app/html/style.css'), 'utf8');
  const weights = [...css.matchAll(/font-weight:\s*([^;]+);/g)].map((m) => m[1].trim());
  // The only exception is the step number drawn inside the skip icons.
  assert.deepEqual([...new Set(weights)].sort(), ['700', 'var(--fw)']);
  assert.match(css, /--fw:\s*600/);
});

test('the export bar summarizes recordings instead of listing single clips', () => {
  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  assert.doesNotMatch(html, /id="expLinks"/);
  assert.doesNotMatch(html, /id="expMerge"|id="expPwEnable"/);
  assert.ok(html.indexOf('id="expInfo"') > html.indexOf('id="selectionBar"'));
  assert.ok(html.indexOf('id="expInfo"') < html.indexOf('id="inspector"'));
});

test('the export options popover closes on an outside press', async () => {
  const app = await browser();
  const options = app.element('exportOptions');
  options.open = true;
  app.win.document.events.pointerdown.forEach((fn) => fn({ target: app.element('elsewhere') }));
  assert.equal(options.open, false);
  options.open = true;
  app.win.document.events.pointerdown.forEach((fn) => fn({ target: options }));
  assert.equal(options.open, true, 'a press inside keeps it open');
});

test('a click into a gap moves the shared clock to the earliest footage of any tile', async () => {
  const app = await browser();
  twoChannels(app);
  const [overview, landscape] = app.state.tiles;
  landscape.channel = 2;
  landscape.visible = true;
  app.state.layoutSize = 2;
  const T = fixtureTime;
  // Overview records later than Landscape; the click lands before both.
  app.route(() => recordings(2,
    recording('later', T + 120000, T + 180000, { source: '1' }),
    recording('earlier', T + 60000, T + 90000, { source: '2' }),
  ));
  app.setView(T - 60000, T + 240000, { fetch: false });
  const canvas = app.element('timeline');
  const click = { isPrimary: true, button: 0, pointerId: 1, offsetX: 160, offsetY: 40 };
  canvas.events.pointerdown(click);
  canvas.events.pointerup(click);
  await ticks();

  assert.equal(landscape.pipeline.parameters[0], 'recordingid=earlier');
  assert.equal(landscape.startWall, T + 60000);
  assert.equal(overview.mode, 'paused', 'the overview must not run ahead to its own recording');
  assert.equal(overview.pausedAt, T + 60000);
  assert.equal(overview.noRecording, true);
  assert.equal(overview.waitingFor.id, 'later');

  // The shared clock is still before the overview footage: it keeps waiting.
  landscape.streamStatus = 'playing';
  landscape.startWall = T + 80000;
  app.followSharedClock();
  assert.equal(overview.mode, 'paused');

  // Pausing now holds the waiting tile at the shared time, and resuming keeps them together.
  app.element('btnPause').events.click();
  assert.equal(overview.pausedAt, T + 80000);
  assert.equal(overview.waitingFor, null);
  app.element('btnPause').events.click();
  await ticks();
  assert.equal(landscape.pipeline.parameters[0], 'recordingid=earlier');
  assert.equal(landscape.startWall, T + 80000);
  assert.equal(overview.waitingFor.id, 'later');

  // Once the clock reaches the overview recording, the overview starts by itself.
  landscape.streamStatus = 'playing';
  landscape.startWall = T + 125000;
  app.followSharedClock();
  assert.equal(overview.mode, 'playback');
  assert.equal(overview.pipeline.parameters[0], 'recordingid=later');
  assert.equal(overview.startWall, T + 125000);
});

test('the export bar shows the footage inside a range, not the gaps between clips', async () => {
  const app = await browser();
  app.route(() => recordings(2,
    recording('first', fixtureTime, fixtureTime + 60000),
    recording('second', fixtureTime + 180000, fixtureTime + 240000),
  ));
  app.setView(fixtureTime, fixtureTime + 300000, { fetch: false });
  await app.refreshRecordings();
  app.element('btnExport').events.click();
  app.state.selStart = fixtureTime;
  app.state.selEnd = fixtureTime + 240000;          // 4 min wall time, 2 min footage
  app.syncSelectionInputs();
  assert.match(app.element('selStats').textContent, /exp\.footage/);
  assert.match(app.element('selStats').textContent, /"n":2/);
  assert.match(app.element('selStats').textContent, /2 min 00 s/);
});

test('a long export range shows a warning in the export bar', async () => {
  const app = await browser();
  twoChannels(app);
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  app.route(() => recordings(2,
    recording('one', fixtureTime, fixtureTime + 40 * 60000, { source: '1' }),
    recording('two', fixtureTime, fixtureTime + 40 * 60000, { source: '2' }),
  ));
  app.setView(fixtureTime, fixtureTime + 40 * 60000, { fetch: false });
  await app.refreshRecordings();
  app.state.selStart = fixtureTime;
  app.state.selEnd = fixtureTime + 20 * 60000;    // 20 min x 2 channels: fine
  app.syncSelectionInputs();
  assert.equal(app.element('selWarn').classList.contains('hidden'), true);
  app.state.selEnd = fixtureTime + 40 * 60000;    // 40 min x 2 channels = 80 min
  app.syncSelectionInputs();
  assert.equal(app.element('selWarn').classList.contains('hidden'), false);
  assert.match(app.element('selWarn').textContent, /exp\.long/);
});

test('a seek into a gap jumps silently to the next recording', async () => {
  const app = await browser();
  app.route(() => recordings(1, recording('next', fixtureTime + 60000, fixtureTime + 120000)));
  await app.playAt(fixtureTime);
  assert.equal(app.state.startWall, fixtureTime + 60000);
  assert.doesNotMatch(app.element('toast').textContent, /jumpTo/);
});

test('the timeline folds to one strip in live view and unfolds for archive and export', async () => {
  const app = await browser();
  twoChannels(app);
  const [first, second] = app.state.tiles;
  second.channel = 2;
  second.visible = true;
  app.goLive(true, second);
  app.state.recordingsByChannel.set(1, { recs: [{ id: 'a', type: 'continuous', start: 1, stop: 2 }], unknown: [], complete: true });
  app.state.recordingsByChannel.set(2, { recs: [{ id: 'b', type: 'triggered', start: 1, stop: 2 }], unknown: [], complete: true });
  // Live: one merged lane with every channel's footage, slimmer than a normal lane.
  let lanes = app.timelineLanes();
  assert.equal(lanes.length, 1);
  assert.equal(JSON.stringify(lanes[0].recs.map((r) => r.id)), '["a","b"]');
  assert.ok(app.laneGeometry(0).height < 36);

  app.element('btnPause').events.click();        // archive
  lanes = app.timelineLanes();
  assert.equal(JSON.stringify(lanes.map((lane) => lane.channel)), '[1,2]');
  assert.equal(app.laneGeometry(0).height, 36);

  app.goLive(true, first);
  app.goLive(true, second);
  assert.equal(app.timelineLanes().length, 1);
  app.element('btnExport').events.click();       // export always shows the lanes
  assert.equal(app.timelineLanes().length, 2);
});

test('the tile tab shows a state dot, the channel name and the time; no big live badge', async () => {
  const app = await browser();
  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  const css = readFileSync(require.resolve('../app/html/style.css'), 'utf8');
  const tab = html.match(/<div id="tileLabel"[^>]*>(.*?)<\/div>/)[1];
  assert.match(tab, /class="tile-dot"/);
  assert.match(tab, /id="tileName"/);
  assert.match(tab, /id="clock"/);
  assert.match(css, /\.badge\s*\{[^}]*clip: rect\(0, 0, 0, 0\)/, 'badge only for screen readers');

  const tile = app.state.tiles[0];
  app.element('video').events.playing();
  assert.equal(tile.el.getAttribute?.('data-state') ?? 'live', 'live');
  assert.equal(tile.el.classList.contains('recording'), false);

  // The camera records channel 1 right now: the live dot turns red.
  app.route(() => recordings(1, recording('now', Date.now() - 60000, null, { recordingstatus: 'recording' })));
  await app.refreshActiveRecording();
  assert.equal(app.state.recordingNow.get(1), true);
  assert.equal(tile.el.classList.contains('recording'), true);
  // Playback is never "recording".
  app.route(() => recordings(1, recording('clip')));
  await app.playAt(fixtureTime + 1000);
  app.element('video').events.playing();
  assert.equal(tile.el.classList.contains('recording'), false);
});

test('model and host name stay; serial, firmware, clock and addresses need diagnostics', async () => {
  const app = await browser();
  const info = JSON.stringify({ data: { propertyList: {
    ProdFullName: 'AXIS M4317-PLVE Panoramic Camera', ProdShortName: 'AXIS M4317-PLVE', SerialNumber: 'B8A44F000001', Version: '12.6.85',
  } } });
  const network = JSON.stringify({ data: {
    system: { hostname: { hostname: 'axis-b8a44f000001' } },
    devices: [{ IPv4: { addresses: [{ address: '192.168.1.20' }] }, IPv6: { addresses: [{ address: 'fe80::1' }, { address: '2001:db8::20' }] } }],
  } });
  app.route((url) => {
    if (url.pathname.endsWith('/basicdeviceinfo.cgi')) return info;
    if (url.pathname.endsWith('/network_settings.cgi')) return network;
  });
  await app.loadDeviceInfo();
  const pairs = (rows) => Object.fromEntries(rows.reduce((acc, el, i) => (i % 2 ? acc : [...acc, [el.textContent, rows[i + 1].textContent]]), []));
  const green = pairs(app.element('deviceInfo').options);
  assert.equal(green['device.model'], 'AXIS M4317-PLVE Panoramic Camera');
  assert.equal(green['device.hostname'], 'axis-b8a44f000001');
  assert.equal(green['device.serial'], undefined, 'serial only with diagnostics on');
  assert.equal(green['device.firmware'], undefined);
  assert.equal(green['device.ipv4'], undefined);
  assert.equal(green['device.ipv6'], undefined);
  assert.equal(app.element('deviceName').textContent, 'AXIS M4317-PLVE · B8A44F000001');

  app.setStreamInfo(true);
  const shown = pairs(app.element('deviceInfo').options);
  assert.equal(shown['device.serial'], 'B8A44F000001');
  assert.equal(shown['device.firmware'], '12.6.85');
  assert.equal(shown['device.ipv4'], '192.168.1.20');
  assert.equal(shown['device.ipv6'], 'fe80::1\n2001:db8::20');

  // Without rights for the network API the Network parameters still help.
  app.route((url) => {
    if (url.pathname.endsWith('/network_settings.cgi')) return bad(403);
    if (url.searchParams.get('group') === 'Network') {
      return 'root.Network.eth0.IPAddress=10.0.0.5\nroot.Network.eth0.IPv6.IPAddresses=2001:db8::5\nroot.Network.HostName=cam';
    }
  });
  await app.loadDeviceInfo();
  const fallback = pairs(app.element('deviceInfo').options);
  assert.equal(fallback['device.ipv4'], '10.0.0.5');
  assert.equal(fallback['device.ipv6'], '2001:db8::5');
  assert.equal(fallback['device.hostname'], 'cam');
});

test('the tile clock says today or yesterday instead of the date', async () => {
  const app = await browser();
  const now = new Date();
  now.setHours(12, 24, 42, 0);
  const today = now.getTime();
  assert.equal(app.fmtDayTime(today), 'day.today 12:24:42');
  assert.equal(app.fmtDayTime(today - 24 * 3600000), 'day.yesterday 12:24:42');
  assert.match(app.fmtDayTime(today - 3 * 24 * 3600000), /^\d\d\.\d\d\.\d{4} 12:24:42$/);
});

test('the timeline background is darkest at night and lightest in the afternoon', async () => {
  const app = await browser();
  const at = (h) => new Date(2026, 10, 27, h).getTime();
  assert.ok(Math.abs(app.nightness(at(2)) - 1) < 1e-9);
  assert.ok(Math.abs(app.nightness(at(14))) < 1e-9);
  assert.ok(app.nightness(at(22)) > app.nightness(at(18)));
  assert.ok(app.nightness(at(6)) > app.nightness(at(10)));
  // Blue at night, yellow by day, neutral at dawn and dusk (no mix of both).
  assert.equal(app.daylightTint(at(2)).rgb, '0, 0, 0');
  assert.equal(app.daylightTint(at(14)).rgb, '255, 200, 60');
  assert.ok(Math.abs(app.daylightTint(at(2)).alpha - 0.35) < 1e-9);
  assert.ok(app.daylightTint(at(8)).alpha < 1e-9 && app.daylightTint(at(20)).alpha < 1e-9);
  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  assert.doesNotMatch(html, /statusChip|recordingIndicator/, 'no redundant recording chip in the top bar');
});

test('dragging the playhead scrubs and seeks once on release', async () => {
  const app = await browser();
  const T = fixtureTime + 120000;
  app.route(() => recordings(1, recording('clip', fixtureTime, fixtureTime + 600000)));
  await app.playAt(T);
  app.setView(fixtureTime, fixtureTime + 400000, { fetch: false });   // 500 ms per pixel
  const canvas = app.element('timeline');
  const xT = (T - fixtureTime) / 500;
  app.requests.length = 0;
  canvas.events.pointerdown({ isPrimary: true, button: 0, pointerId: 1, offsetX: xT, offsetY: 40 });
  canvas.events.pointermove({ isPrimary: true, button: 0, pointerId: 1, offsetX: xT + 120, offsetY: 40 });
  assert.equal(app.state.scrubTime, T + 60000);
  assert.deepEqual([app.state.viewStart, app.state.viewEnd], [fixtureTime, fixtureTime + 400000], 'no panning');
  assert.equal(app.requests.length, 0, 'no lookup while dragging');
  canvas.events.pointerup({ isPrimary: true, button: 0, pointerId: 1, offsetX: xT + 120, offsetY: 40 });
  await ticks();
  assert.equal(app.state.scrubTime, null);
  assert.equal(app.state.startWall, T + 60000);
});

test('the live strip stays on today and the archive switch leaves live', async () => {
  const app = await browser();
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  // The app opens on today.
  assert.equal(app.state.viewStart, today.getTime());
  const canvas = app.element('timeline');
  canvas.events.pointerdown({ isPrimary: true, button: 0, pointerId: 1, offsetX: 100, offsetY: 40 });
  canvas.events.pointermove({ isPrimary: true, button: 0, pointerId: 1, offsetX: 300, offsetY: 40 });
  canvas.events.pointerup({ isPrimary: true, button: 0, pointerId: 1, offsetX: 300, offsetY: 40 });
  assert.equal(app.state.viewStart, today.getTime(), 'live view is not panned');

  app.route(() => recordings(1, recording('recent', Date.now() - 3600000, Date.now() - 1000)));
  app.element('btnArchive').events.click();
  await ticks();
  assert.equal(app.state.mode, 'playback');
  assert.ok(Math.abs(app.state.startWall - (Date.now() - 60000)) < 5000);
  app.element('btnLive').events.click();
  assert.equal(app.state.mode, 'live');
});

test('the connection graphs cover three minutes and leave a gap for a failed ping', async () => {
  const app = await browser();
  const now = 1_000_000_000;
  const samples = [
    { t: now - 4 * 60000, v: 99 },       // outside the window: clipped left of 0
    { t: now - 90000, v: 10 }, { t: now - 60000, v: 20 },
    { t: now - 30000, v: null },
    { t: now, v: 40 },
  ];
  const { line, area } = app.sparkPath(samples, now, 300, 48, 20);
  assert.equal((line.match(/M/g) || []).length, 2, 'the failed ping splits the line');
  assert.match(line, /M150\.0,/, 'a sample 90 s ago sits in the middle');
  assert.match(line, /L300\.0,/, 'now is the right edge');
  assert.ok(area.endsWith('Z'));
  const empty = app.sparkPath([], now, 300, 48, 20);
  assert.equal(empty.line + empty.area, '');
});

test('playback asks the camera for the absolute start time, not a clip offset', async () => {
  const app = await browser();
  const sent = [];
  app.win.mediaStreamLibrary.Html5VideoPipeline = class {
    constructor(opts) {
      this.parameters = opts.rtsp.parameters;
      this.rtsp = { play() {}, _enqueue: (command) => sent.push(command) };
      this.ready = Promise.resolve();
    }
    close() {}
  };
  const start = Date.UTC(2026, 10, 27, 9, 0, 0);
  app.route(() => recordings(1, recording('long', start, start + 3600000)));
  await app.playAt(start + 20 * 60000 + 250);
  // The library would send npt=<offset>; the camera gets the wall time instead.
  app.state.pipeline.rtsp._enqueue({ method: 'PLAY', headers: { Range: 'npt=1200.25-' } });
  app.state.pipeline.rtsp._enqueue({ method: 'DESCRIBE' });
  assert.equal(sent[0].headers.Range, 'clock=20261127T092000Z-');
  assert.equal(sent[1].method, 'DESCRIBE');
});

test('the clock follows the stream time even if a camera starts at the clip start', async () => {
  const app = await browser();
  const start = fixtureTime;
  app.route(() => recordings(1, recording('long', start, start + 3600000)));
  await app.playAt(start + 20 * 60000);
  const tile = app.state.tiles[0];
  // The camera ignored the seek: the first frame is the beginning of the clip.
  tile.pipeline.onSync(start);
  tile.video.currentTime = 30;
  assert.equal(app.state.tiles[0].syncWall, start);
  assert.equal(app.state.rec.id, 'long');
  // Entering the export mode leaves the timeline and the playhead where they are.
  const view = [app.state.viewStart, app.state.viewEnd];
  app.element('btnExport').events.click();
  assert.equal(app.state.selectMode, true);
  assert.equal(app.state.selStart, null);
  assert.deepEqual([app.state.viewStart, app.state.viewEnd], view);
});

test('the Live switch turns on when the last tile to go live is not the active one', async () => {
  const app = await browser();
  twoChannels(app);
  app.state.tiles[1].channel = 2;
  app.state.tiles[1].visible = true;
  for (const tile of app.state.tiles.slice(0, 2)) { tile.mode = 'playback'; tile.streamStatus = 'connecting'; }
  app.updateModeUi();
  assert.equal(app.element('btnArchive').classList.contains('active'), true);
  // No stream reaches "playing" (as on a phone without picture): the switch alone must follow.
  app.element('btnLive').events.click();
  await tick();
  assert.equal(app.element('btnLive').classList.contains('active'), true);
  assert.equal(app.element('btnArchive').classList.contains('active'), false);
});

test('iPhone: ManagedMediaSource stands in for MediaSource and AirPlay is off on the video', async () => {
  class ManagedMediaSource {}
  const app = await browser({ mediaSource: null, managedMediaSource: ManagedMediaSource });
  app.goLive(true, app.state.tiles[0]);
  assert.equal(app.win.MediaSource, ManagedMediaSource);
  assert.equal(app.state.tiles[0].video.disableRemotePlayback, true);
  assert.ok(app.state.tiles[0].pipeline);
});

test('a browser without any MediaSource gets a clear message instead of a timeout', async () => {
  const app = await browser({ mediaSource: null });
  app.goLive(true, app.state.tiles[0]);
  assert.equal(app.state.tiles[0].streamStatus, 'error');
  assert.equal(app.state.tiles[0].pipeline, null);
});

test('an aborted early play() (Safari) is retried when the video can play, not reported', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  let calls = 0;
  tile.video.play = async () => {
    calls += 1;
    if (calls === 1) throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });
  };
  app.goLive(true, tile);
  await tick(); await tick();
  assert.notEqual(tile.streamStatus, 'error');
  assert.equal(calls, 1);
  tile.video.events.canplay();
  await tick();
  assert.equal(calls, 2);
});

test('G.711 from an intercom is decoded and played in step with the video', async () => {
  const app = await browser();
  const started = [];
  app.win.AudioContext = class {
    constructor() { this.state = 'running'; this.currentTime = 10; this.destination = {}; }
    resume() { return Promise.resolve(); }
    createGain() { return { connect() {}, disconnect() {} }; }
    createBuffer(ch, length, rate) {
      const data = new Float32Array(length);
      return { duration: length / rate, rate, getChannelData: () => data, data };
    }
    createBufferSource() { return { connect() {}, start(at) { started.push({ at, buffer: this.buffer }); } }; }
  };
  const tile = app.state.tiles[0];
  app.element('tileAudio').events.click();
  const tap = tile.pipeline.tap;
  assert.equal(typeof tap, 'function');
  tap({ type: 5, sdp: { media: [
    { type: 'video', rtpmap: { payloadType: 96, encodingName: 'H264', clockrate: 90000 } },
    { type: 'audio', rtpmap: { payloadType: 0, encodingName: 'PCMU', clockrate: 8000 } },
  ] } });
  Object.assign(tile.video, { muted: false, paused: false, currentTime: 4,
    buffered: { length: 1, end: () => 4.3 } });
  const packet = (payload) => Uint8Array.from([0x80, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, ...payload]);
  tap({ type: 2, data: packet(new Array(160).fill(0xff)) });
  tap({ type: 2, data: packet([0x00, 0x80]) });
  tap({ type: 2, data: Uint8Array.from([0x80, 96, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 9]) });   // video
  assert.equal(started.length, 2);
  assert.ok(Math.abs(started[0].at - 10.3) < 1e-9);          // delayed by the video buffer
  assert.ok(Math.abs(started[1].at - 10.32) < 1e-9);         // gapless after 160 samples
  assert.equal(started[0].buffer.data[0], 0);                 // μ-law 0xff is silence
  assert.ok(started[1].buffer.data[0] < -0.98 && started[1].buffer.data[1] > 0.98);
  tile.video.paused = true;
  tap({ type: 2, data: packet([1, 2]) });
  assert.equal(started.length, 2);
});

test('an audio codec the browser cannot play turns audio off with a hint', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  app.element('tileAudio').events.click();
  tile.pipeline.tap({ type: 5, sdp: { media: [{ type: 'audio', rtpmap: { payloadType: 97, encodingName: 'opus', clockrate: 48000 } }] } });
  assert.equal(tile.audioFailed, true);
  assert.match(app.element('toast').textContent, /tile\.audio\.codec.*OPUS/);
});

test('on iPhone the G.711 sound ignores the silent switch and starts on a tap', async () => {
  const app = await browser();
  const started = [];
  let resumed = 0;
  app.win.navigator = { audioSession: { type: 'auto' } };
  app.win.AudioContext = class {
    constructor() { this.state = 'suspended'; this.currentTime = 0; this.sampleRate = 48000; this.destination = {}; }
    resume() { resumed++; this.state = 'running'; return Promise.resolve(); }
    createGain() { return { connect() {}, disconnect() {} }; }
    createBuffer(ch, length, rate) {
      if (rate < 22050) throw new Error('NotSupportedError');   // old Safari
      const data = new Float32Array(length);
      return { duration: length / rate, getChannelData: () => data };
    }
    createBufferSource() { return { connect() {}, start(at) { started.push({ at, buffer: this.buffer }); } }; }
  };
  const tile = app.state.tiles[0];
  app.element('tileAudio').events.click();
  assert.equal(app.win.navigator.audioSession.type, 'playback');
  assert.equal(resumed, 1);
  tile.pipeline.tap({ type: 5, sdp: { media: [{ type: 'audio', rtpmap: { payloadType: 8, encodingName: 'PCMA', clockrate: 8000 } }] } });
  Object.assign(tile.video, { muted: false, paused: false, currentTime: 0, buffered: { length: 0 } });
  tile.pipeline.tap({ type: 2, data: Uint8Array.from([0x80, 8, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0xd5, 0x55]) });
  assert.equal(started.length, 1);
  assert.equal(started[0].buffer.duration, 2 / 8000);         // resampled to 48 kHz, same length
  // A broken packet must not throw into the video stream.
  tile.pipeline.tap({ type: 2, data: null });
});

test('an open tile menu closes on a press outside of it', async () => {
  const app = await browser();
  const menu = app.element('tileOptions');
  menu.open = true;
  menu.contains = (node) => node === menu;
  const press = (target) => app.win.document.events.pointerdown.forEach((fn) => fn({ target }));
  press(menu);
  assert.equal(menu.open, true);
  press(app.element('timeline'));
  assert.equal(menu.open, false);
});

test('the settings sheet can be pinned so the page makes room for it', async () => {
  const app = await browser();
  const classes = new Set();
  app.win.document.body = { classList: {
    toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)), contains: (c) => classes.has(c) } };
  app.element('btnInspector').events.click();
  app.element('btnInspectorPin').events.click();
  assert.ok(classes.has('inspector-pinned') && classes.has('inspector-open'));
  assert.equal(app.local.get('minivms.inspectorPinned'), '1');
  app.element('btnInspectorPin').events.click();
  assert.equal(classes.has('inspector-pinned'), false);
  const css = readFileSync(require.resolve('../app/html/style.css'), 'utf8');
  assert.match(css, /body\.inspector-pinned\.inspector-open \{ padding-right/);
});

test('a tile takes the aspect ratio of its stream', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  const props = {};
  tile.el.style.setProperty = (k, v) => { props[k] = v; };
  Object.assign(tile.video, { videoWidth: 0, videoHeight: 0 });
  tile.video.events.loadedmetadata();
  assert.equal(props['--ar'], undefined, '16:9 from the stylesheet until the size is known');
  Object.assign(tile.video, { videoWidth: 1280, videoHeight: 960 });
  tile.video.events.resize();
  assert.equal(props['--ar'], '1.3333');
  const css = readFileSync(require.resolve('../app/html/style.css'), 'utf8');
  assert.match(css, /--ar: 1\.7778/);
});

test('the stream info overlay shows resolution, frame rate, codec, bitrate, profile and audio', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  const sdp = { media: [
    { type: 'video', rtpmap: { payloadType: 96, encodingName: 'H264', clockrate: 90000 }, fmtp: { parameters: { 'profile-level-id': '640029' } } },
    { type: 'audio', rtpmap: { payloadType: 0, encodingName: 'PCMU', clockrate: 8000 } },
  ] };
  const info = app.describeSdp(sdp);
  assert.equal(info.videoCodec, 'H.264 High 4.1');
  assert.equal(info.videoTrack, 0);
  assert.equal(info.audioCodec, 'G.711 μ-law 8 kHz');

  assert.equal(app.element('streamInfo').classList.contains('hidden'), true, 'off by default');
  tile.pipeline.tap({ type: 5, sdp });
  tile.pipeline.framerate = [25];
  tile.pipeline.bitrate = [3200000];
  Object.assign(tile.video, { videoWidth: 1920, videoHeight: 1080 });
  tile.mode = 'live';
  tile.streamed = { auto: false, profile: 'Quality', res: '' };
  tile.profile = 'auto';
  const lines = app.streamInfoLines(tile);
  assert.equal(lines.length, 6, 'every value on its own line');
  assert.equal(lines[0], '1920×1080');
  assert.equal(lines[1], '25 fps');
  assert.equal(lines[2], 'H.264 High 4.1');
  assert.equal(lines[3], '3.2 Mbit/s');
  assert.match(lines[4], /info\.profile\.auto.*Quality/);
  assert.equal(lines[5], 'info.audio.off');

  app.setStreamInfo(true);
  assert.equal(app.local.get('minivms.streamInfo'), '1');
  assert.equal(app.element('streamInfo').classList.contains('hidden'), false);
  assert.equal(app.element('streamInfo').textContent.split('\n')[0], '1920×1080');
});

test('diagnostics show the camera load from stats.json under Device', async () => {
  const app = await browser();
  let sample = { t: 1000, cpu: 235, cores: 2, load1: 0.42, memTotal: 1000000, memAvailable: 400000, temp: 51500, rx: 0, tx: 1000000 };
  app.route((url) => (url.pathname.endsWith('/stats.json') ? JSON.stringify(sample) : undefined));
  const d = app.deviceLoad(sample, { t: 700, tx: 250000 });
  assert.equal(d.cpu, 23.5);
  assert.equal(d.mem, 60);
  assert.equal(d.temp, 51.5);
  assert.equal(d.txRate, 2000000, '750 kB in 3 s = 2 Mbit/s');

  assert.equal(app.element('diagDetails').classList.contains('hidden'), true, 'only with diagnostics on');
  app.setStreamInfo(true);
  assert.equal(app.element('diagDetails').classList.contains('hidden'), false);
  await app.updateDeviceLoad();
  assert.equal(app.element('deviceLoadData').classList.contains('hidden'), false);
  assert.equal(app.element('devCpu').textContent, '24 %');
  assert.equal(app.element('devTemp').textContent, '52 °C');
  assert.match(app.element('devLoadAvg').textContent, /0\.42.*"cores":2/);

  app.route((url) => (url.pathname.endsWith('/stats.json') ? { ok: false } : undefined));
  await app.updateDeviceLoad();
  assert.equal(app.element('deviceLoadMissing').classList.contains('hidden'), false, 'no file: a short note');
  assert.equal(app.element('deviceLoadData').classList.contains('hidden'), true);
});

test('load dots turn orange near a limit and red beyond it', async () => {
  const app = await browser();
  const sample = (over) => JSON.stringify({
    t: 1000, cpu: 235, cores: 4, load1: 0.42, memTotal: 1000000, memAvailable: 400000,
    temp: 51500, rx: 0, tx: 1000000, ...over,
  });
  let current = sample({});
  app.route((url) => (url.pathname.endsWith('/stats.json') ? current : undefined));
  app.setStreamInfo(true);
  await new Promise((r) => setTimeout(r, 0));       // the fetch from switching on settles
  await app.updateDeviceLoad();
  const level = (id) => ({
    warn: app.element(id).classList.contains('warn'),
    bad: app.element(id).classList.contains('bad'),
    unknown: app.element(id).classList.contains('unknown'),
  });
  for (const id of ['devTempLed', 'devCpuLed', 'devMemLed', 'devLoadLed']) {
    assert.deepEqual(level(id), { warn: false, bad: false, unknown: false }, id);
  }

  // 72 °C, 75 % CPU, 90 % RAM, 0.8 load per core: warm, but only the RAM is at its limit.
  current = sample({ t: 2000, temp: 72000, cpu: 750, memAvailable: 100000, load1: 3.2 });
  await app.updateDeviceLoad();
  assert.deepEqual(level('devTempLed'), { warn: true, bad: false, unknown: false });
  assert.deepEqual(level('devCpuLed'), { warn: true, bad: false, unknown: false });
  assert.deepEqual(level('devMemLed'), { warn: false, bad: true, unknown: false });
  assert.deepEqual(level('devLoadLed'), { warn: true, bad: false, unknown: false });

  current = sample({ t: 3000, temp: 85000, cpu: 950, memAvailable: 50000, load1: 4.5 });
  await app.updateDeviceLoad();
  for (const id of ['devTempLed', 'devCpuLed', 'devMemLed', 'devLoadLed']) {
    assert.equal(app.element(id).classList.contains('bad'), true, id);
  }

  // A value the camera does not report stays gray instead of turning green.
  current = sample({ t: 4000, temp: null });
  await app.updateDeviceLoad();
  assert.equal(app.element('devTempLed').classList.contains('unknown'), true);
});

test('the outgoing display is a 15 s mean; the animation shows the rest after the browser', async () => {
  const app = await browser();
  let sample = { t: 1000, cpu: 235, cores: 2, load1: 0.42, memTotal: 1000000, memAvailable: 400000, temp: 51500, rx: 0, tx: 1000000 };
  app.route((url) => (url.pathname.endsWith('/stats.json') ? JSON.stringify(sample) : undefined));
  app.setStreamInfo(true);
  await new Promise((r) => setTimeout(r, 0));       // the fetch from switching on settles
  app.state.tiles[0].pipeline.bitrate = 1_500_000;
  sample = { ...sample, t: 1300, tx: 1750000 };      // 750 kB in 3 s = 2 Mbit/s
  await app.updateDeviceLoad();
  assert.match(app.element('devTx').textContent, /net\.out\.rate.*2\.0 Mbit\/s/);

  app.state.tiles[0].pipeline.bitrate = 3_000_000;   // the stream to this browser is included
  app.updateBandwidth();
  assert.equal(app.remainingRate(), 0, 'nothing left beside the browser stream');
  assert.match(app.element('devTx').textContent, /net\.out\.rate.*2\.0 Mbit\/s/);

  sample = { ...sample, t: 1600, tx: 4750000 };      // 3 MB in 3 s = 8 Mbit/s in total
  await app.updateDeviceLoad();
  assert.match(app.element('devTx').textContent, /net\.out\.rate.*5\.0 Mbit\/s/, 'mean of 2 and 8');
  app.updateBandwidth();
  assert.equal(app.remainingRate(), 5_000_000, '8 Mbit/s total minus 3 Mbit/s to the browser');
  assert.equal(app.flow.out.target, app.flowTarget(2_500_000), 'animation mean of 0 and 5 Mbit/s');
});

test('the incoming figure counts camera downloads and the branch subtracts them', async () => {
  const app = await browser();
  app.route((url) => {
    if (url.pathname.includes('exportrecording.cgi')) return fileResponse(new Uint8Array(3_750_000));
    return recordings(1, recording('clip', fixtureTime, fixtureTime + 20000));
  });
  app.setStreamInfo(true);
  await app.doExport(fixtureTime, fixtureTime + 30000);
  // 3.75 MB within the 15 s window are 2 Mbit/s.
  assert.equal(Math.round(app.downloadRate()), 2_000_000);
  app.updateBandwidth();
  assert.match(app.element('netRate').textContent, /net\.rate.*2\.0 Mbit\/s/);
  assert.equal(app.remainingRate(undefined, 5_000_000), 3_000_000, 'the download is browser traffic');
});

test('the 15 s display window forgets old samples and separates incoming from remaining', async () => {
  const app = await browser();
  app.sampleRate('in', 10_000_000, 1000);
  app.sampleRate('in', 20_000_000, 2000);
  assert.equal(app.averageRate('in'), 15_000_000);
  app.sampleRate('in', 0, 20000);                    // both earlier samples are older than 15 s
  assert.equal(app.averageRate('in'), 0);

  assert.equal(app.remainingRate(4_000_000, 6_000_000), 2_000_000);
  assert.equal(app.remainingRate(6_000_000, 6_000_000), 0);
  assert.equal(app.remainingRate(8_000_000, 6_000_000), 0, 'never negative');
  assert.equal(app.remainingRate(4_000_000, null), null, 'no camera sample, no figure');
});

test('the flow stops when the moving average is zero and follows new traffic', async () => {
  const app = await browser();
  app.setStreamInfo(true);
  app.updateBandwidth();                             // no stream: mean 0
  assert.equal(app.flow.in.target, 0);

  app.state.tiles[0].pipeline.bitrate = 10_000_000;
  app.updateBandwidth();                             // mean of 0 and 10 = 5 Mbit/s
  assert.ok(Math.abs(app.flow.in.target - 20.632) < 0.01);
  assert.equal(app.flowStep(0.45), true, 'a target above zero keeps the loop alive');
});

test('on a phone only the active tile streams; the pager hands the stream over', async () => {
  const app = await browser({ phone: true });
  app.state.channels = [{ camera: 1 }, { camera: 2 }];
  app.applyLayout();
  app.goLiveAll();
  const [first, second] = app.state.tiles;
  assert.equal(first.visible && second.visible, true);
  assert.ok(first.pipeline, 'the active tile streams');
  assert.equal(second.pipeline, null, 'the hidden tile does not');
  app.element('pagerNext').events.click();
  assert.equal(app.state.active, 1);
  assert.equal(first.pipeline, null);
  assert.ok(second.pipeline);
  assert.ok(second.pipeline.parameters.includes('camera=2'));
});

test('one shared clock; a tile shows its own time only when it differs', async () => {
  const app = await browser();
  app.state.channels = [{ camera: 1 }, { camera: 2 }];
  app.applyLayout();
  app.goLiveAll();
  const tick = app.intervals.find((i) => i.ms === 250);
  tick.fn();
  assert.notEqual(app.element('sharedClock').textContent, '');
  assert.equal(app.element('clock').classList.contains('in-sync'), true);
  assert.equal(app.element('clock2').classList.contains('in-sync'), true);
  const second = app.state.tiles[1];
  second.mode = 'paused';
  second.pausedAt = Date.now() - 3600000;
  tick.fn();
  assert.equal(app.element('clock2').classList.contains('in-sync'), false, 'an hour behind: its own clock');
});

test('fullscreen has a visible exit for phones without Esc', async () => {
  const app = await browser();
  app.element('btnTheater').events.click();
  assert.equal(app.state.theater, true);
  app.element('btnTheaterExit').events.click();
  assert.equal(app.state.theater, false);
  const css = readFileSync(require.resolve('../app/html/style.css'), 'utf8');
  assert.match(css, /body\.theater \.theater-exit \{/);
  const i18n = readFileSync(require.resolve('../app/html/i18n.js'), 'utf8');
  assert.equal(/pinch/i.test(i18n), false, 'no promise of pinch zoom');
});

test('a tile that gets a channel joins the mode of the others (no live beside archive)', async () => {
  const app = await browser();
  app.state.channels = [{ camera: 1 }, { camera: 2 }, { camera: 3 }];
  app.state.layout = '4';
  app.applyLayout();
  app.goLiveAll();
  const empty = app.state.tiles[3];
  assert.equal(empty.channel, null);
  empty.mode = 'paused';
  empty.pausedAt = Date.now() - 6 * 3600000;     // an old hold time from before
  const select = app.element('tileChannel4');
  select.value = '1';
  select.events.change();
  assert.equal(empty.mode, 'live', 'the others are live, so is the new tile');
  assert.ok(!empty.pipeline.parameters.some((p) => p.startsWith('recordingid=')));
});

test('automatic stream size: a sparse ladder of camera resolutions, chosen by tile pixels', async () => {
  const app = await browser();
  const list = '3840x2160,2688x1512,1920x1080,1280x960,1280x720,1024x576,800x450,640x480,640x360,480x270,320x180';
  assert.equal(app.resolutionLadder(list).map((r) => `${r.w}x${r.h}`).join(','), '480x270,800x450,1280x720,1920x1080,3840x2160');
  app.route((url) => (url.searchParams.get('group') === 'Properties.Image.Resolution' ? `root.Properties.Image.Resolution=${list}` : undefined));
  await app.loadResolutions();
  const tile = app.state.tiles[0];
  tile.profile = 'auto';
  tile.resolution = '';
  tile.video.clientWidth = 800;                                  // 800 device pixels
  assert.ok(app.liveParameters(tile).includes('resolution=800x450'));
  assert.equal(app.liveParameters(tile).some((p) => p.startsWith('streamprofile=')), false);
  app.win.devicePixelRatio = 2;                                  // retina: 1600 px
  assert.ok(app.liveParameters(tile).includes('resolution=1920x1080'));
  tile.resolution = '640x360';                                   // a manual choice wins
  assert.ok(app.liveParameters(tile).includes('resolution=640x360'));
  tile.resolution = '';

  // A bigger tile switches up only after the size has been stable for 2 s.
  app.goLive(true, tile);
  tile.streamStatus = 'playing';
  const before = tile.pipeline;
  tile.video.clientWidth = 1900;                                 // 3800 px
  app.followTileSizes(1000);
  app.followTileSizes(2500);
  assert.equal(tile.pipeline, before, 'not yet: size must hold 2 s');
  app.followTileSizes(3100);
  assert.notEqual(tile.pipeline, before);
  assert.ok(tile.pipeline.parameters.includes('resolution=3840x2160'));
  // Slightly smaller is not enough to step down (hysteresis).
  tile.streamStatus = 'playing';
  const big = tile.pipeline;
  tile.video.clientWidth = 1700;                                 // 3400 px, 3400*1.25 > 1920
  app.followTileSizes(4000);
  app.followTileSizes(6100);
  assert.equal(tile.pipeline, big);
});


test('zooming a tile in the archive keeps its position (no restart at the clip start)', async () => {
  const app = await browser();
  app.state.layout = '2';
  app.applyLayout();
  Object.assign(app.state.tiles[1], { channel: 1, channelTouched: true });   // same channel twice
  const start = fixtureTime;
  app.route(() => recordings(1, recording('clip', start, start + 60000)));
  await app.playAt(start + 30000, { tile: app.state.tiles[0] });
  const tile = app.state.tiles[0];
  const pipeline = tile.pipeline;
  assert.equal(tile.mode, 'playback');
  app.element('tile0').events.dblclick({});
  assert.equal(app.state.zoomTile, 0);
  app.element('tile0').events.dblclick({});
  assert.equal(tile.pipeline, pipeline, 'the zoomed tile never reconnects');
  assert.equal(tile.mode, 'playback');
});

test('connection figures are fetched only with diagnostics on; settings end with version and source link', async () => {
  const app = await browser();
  app.requests.length = 0;
  for (const i of app.intervals.filter((x) => x.ms === 5000)) await i.fn();
  assert.equal(app.requests.some((u) => u.pathname.endsWith('ping.txt')), false, 'no ping while off');
  app.setStreamInfo(true);
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(app.requests.some((u) => u.pathname.endsWith('ping.txt')), 'ping once switched on');

  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  const order = ['settings.device', 'id="btnHelp"', 'settings.streamInfo', 'class="about"'];
  const positions = order.map((key) => html.indexOf(key));
  assert.ok(positions.every((p) => p > 0));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions, 'help, then diagnostics, then version');
  assert.ok(html.includes('https://github.com/reschcloud/microvms-acap'));
});

test('the camera\'s PLAY answer fixes the start time when the stream sends no original time', async () => {
  const app = await browser();
  const rec = { start: Date.UTC(2026, 10, 28, 14, 37, 5), stop: Date.UTC(2026, 10, 28, 14, 37, 55) };
  assert.equal(app.cameraPlayStart(['20261128T143705Z', ''], rec), rec.start);
  assert.equal(app.cameraPlayStart(['20261128T143707.500Z', ''], rec), rec.start + 2500);
  assert.equal(app.cameraPlayStart(['3.5', ''], rec), rec.start + 3500, 'npt counts from the recording start');
  assert.equal(app.cameraPlayStart(undefined, rec), null);

  app.route(() => recordings(1, recording('clip', fixtureTime, fixtureTime + 60000)));
  await app.playAt(fixtureTime + 30000);
  const tile = app.state.tiles[0];
  assert.equal(typeof tile.pipeline.rtsp.onPlay, 'function');
  tile.pipeline.rtsp.onPlay(['20261024T100000Z', '']);      // camera: starts at the clip start
  tile.baseCt = 0;
  tile.video.currentTime = 4;
  assert.equal(app.currentWall(tile), fixtureTime + 4000, 'the clock follows the camera, not the request');
});

test('changing the layout keeps the streams of tiles that keep their channel', async () => {
  const app = await browser();
  app.state.channels = [{ camera: 1 }, { camera: 2 }];
  app.state.channelCount = 2;
  app.setLayout('2');
  app.goLiveAll();
  const first = app.state.tiles[0].pipeline;
  app.setLayout('4');
  assert.equal(app.state.tiles[0].pipeline, first, 'no reconnect for a tile that stays');
  app.setLayout('1');
  assert.equal(app.state.tiles[0].pipeline, first);
});

test('the camera\'s PLAY answer wins over a stream clock that runs early', async () => {
  const app = await browser();
  app.route(() => recordings(1, recording('clip', fixtureTime, fixtureTime + 60000)));
  await app.playAt(fixtureTime + 40000);
  const tile = app.state.tiles[0];
  tile.syncWall = fixtureTime - 15000 + 60000;                 // NTP inside the recording window, but early
  tile.pipeline.rtsp.onPlay(['20261024T100030Z', '']);          // camera: key frame at +30 s
  tile.baseCt = 0.5;
  tile.video.currentTime = 2.5;
  assert.equal(app.currentWall(tile), fixtureTime + 32000);
});

test('the computer clock is compared with the camera and a real deviation warns', async () => {
  const app = await browser();
  const base = Date.UTC(2026, 10, 28, 12, 0, 0);
  // Camera says 12:00:00 (true time somewhere in 12:00:00.000-.999), round trip 100 ms.
  assert.equal(app.clockOffset(base, base + 200, base + 300).off, false, '0.25 s: within the whole-second resolution');
  assert.equal(app.clockOffset(base, base + 1400, base + 1500).off, false, 'not provably more than 1 s');
  const ahead = app.clockOffset(base, base + 5000, base + 5100);
  assert.equal(ahead.off, true);
  assert.ok(ahead.offset > 4000);
  assert.equal(app.clockOffset(base, base - 3000, base - 2900).off, true, 'behind as well');

  app.route((url) => (url.pathname.endsWith('/time.cgi')
    ? JSON.stringify({ data: { dateTime: new Date(Date.now() - 20000).toISOString().replace(/\.\d+Z$/, 'Z') } })
    : undefined));
  await app.checkClock();
  assert.match(app.element('toast').textContent, /clock\.warnAhead.*"s":2[01]/);
  assert.match(app.state.device.clock, /clock\.ahead/);
});

test('the measured offset makes "now" follow the camera clock', async () => {
  const app = await browser();
  const ahead = 40000;                 // camera clock is 40 s ahead of the computer
  app.route((url) => (url.pathname.endsWith('/time.cgi')
    ? JSON.stringify({ data: { dateTime: new Date(Date.now() + ahead).toISOString().replace(/\.\d+Z$/, 'Z') } })
    : undefined));
  await app.checkClock();
  assert.ok(app.state.clockOffset < -30000, `offset ${app.state.clockOffset}`);

  // Live time, seeks and the timeline boundary all use camera time now.
  const live = app.currentWall(app.state.tiles[0]);
  assert.ok(live > Date.now() + ahead - 2000 && live < Date.now() + ahead + 4000, `live ${live - Date.now()}`);

  app.requests.length = 0;
  await app.refreshRecordings();
  const list = app.requests.find((url) => url.pathname.endsWith('/record/list.cgi'));
  const end = Date.parse(list.searchParams.get('stoptime'));
  assert.ok(Math.abs(end - (Date.now() + ahead)) < 3000, `stoptime ${end - Date.now()}`);
});

test('the sound button shows only where the camera has audio', async () => {
  const app = await browser();
  assert.equal(app.element('tileAudio').classList.contains('hidden'), true, 'unknown: no sound button');
  app.route((url) => (url.searchParams.get('group') === 'Properties.Audio' ? 'root.Properties.Audio.Audio=yes' : undefined));
  await app.loadAudioSupport();
  assert.equal(app.element('tileAudio').classList.contains('hidden'), false);
  app.route((url) => (url.searchParams.get('group') === 'Properties.Audio' ? 'root.Properties.Audio.Audio=no' : undefined));
  await app.loadAudioSupport();
  assert.equal(app.element('tileAudio').classList.contains('hidden'), true);
});

test('the timeline moves on before the playhead leaves it', async () => {
  const app = await browser();
  const span = 60 * 60 * 1000;
  const wait = () => new Promise((r) => setTimeout(r, 5));
  let now = Date.now();
  app.setView(now - 0.5 * span, now + 0.5 * span);
  app.followPlayhead();
  await wait();
  app.followPlayhead();
  assert.equal(app.state.viewEnd - app.state.viewStart, span, 'in the middle: no move');
  const start = Date.now() - 0.97 * span;
  app.setView(start, start + span);
  app.followPlayhead();
  await wait();
  app.followPlayhead();
  now = Date.now();
  assert.ok(app.state.viewStart > start, 'the view moved on');
  assert.ok(Math.abs((now - app.state.viewStart) / span - 0.75) < 0.01, 'live lands at three quarters');
  assert.equal(app.state.viewEnd - app.state.viewStart, span, 'zoom kept');

  const away = Date.now() - 3 * span;   // the user looks at the past: the view stays
  app.setView(away, away + span);
  app.followPlayhead();
  await wait();
  app.followPlayhead();
  assert.equal(app.state.viewStart, away);
});

test('a playhead outside the view gets an end chevron that jumps to its day', async () => {
  const app = await browser();
  const tile = app.state.tiles[0];
  // Playback on a day before the shown one: the playhead is off the left edge.
  tile.mode = 'paused';
  tile.pausedAt = fixtureTime - 2 * 86400000;
  app.setView(fixtureTime, fixtureTime + 3600000, { fetch: false });
  app.draw();
  assert.equal(app.element('tlJumpLeft').classList.contains('hidden'), false);
  assert.equal(app.element('tlJumpRight').classList.contains('hidden'), true);

  app.element('tlJumpLeft').events.click();
  const day = new Date(tile.pausedAt);
  day.setHours(0, 0, 0, 0);
  assert.equal(app.state.viewStart, day.getTime(), 'the view shows the playhead day');
  assert.equal(app.element('tlJumpLeft').classList.contains('hidden'), true);

  // The other end works the same way when the playhead is in the future of the view.
  tile.pausedAt = fixtureTime + 3 * 86400000;
  app.setView(fixtureTime, fixtureTime + 3600000, { fetch: false });
  app.draw();
  assert.equal(app.element('tlJumpRight').classList.contains('hidden'), false);
  assert.equal(app.element('tlJumpLeft').classList.contains('hidden'), true);
});

test('previous / next clip jump to clip starts on the shared clock', async () => {
  const app = await browser();
  const t0 = fixtureTime;
  const clips = [recording('a', t0, t0 + 60000), recording('b', t0 + 120000, t0 + 150000), recording('c', t0 + 300000, t0 + 330000)];
  const queries = [];
  app.route((url) => {
    if (!url.pathname.endsWith('/record/list.cgi')) return undefined;
    queries.push(url.searchParams.get('sortorder'));
    return recordings(clips.length, ...clips);
  });
  await app.playAt(t0 + 130000);                    // inside clip b, 10 s in
  const tile = app.state.tiles[0];
  assert.equal(tile.rec.id, 'b');

  await app.stepClip(1);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(tile.rec.id, 'c', 'next clip');
  assert.equal(tile.startWall, t0 + 300000);
  assert.ok(queries.includes('ascending'));

  tile.cameraStart = null; tile.syncWall = null; tile.baseCt = 0; tile.video.currentTime = 10;   // 10 s into c
  await app.stepClip(-1);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(tile.startWall, t0 + 300000, 'more than 3 s in: back to the start of the current clip');
  assert.ok(queries.includes('descending'));

  tile.video.currentTime = 0;                        // right at the start of c
  await app.stepClip(-1);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(tile.rec.id, 'b', 'at the start: the clip before');
});

// --- Anonymous viewing (ADR 0025) ---------------------------------------------

/**
 * A camera with anonymous viewing. `anonymousCan` lists what it allows without a login;
 * `loggedIn` says whether this browser holds a login (sent unless credentials are omitted).
 */
function anonymousCamera({ loggedIn = false, anonymousCan = ['usergroup'], seen } = {}) {
  const kind = (url) => (url.pathname.endsWith('/usergroup.cgi') ? 'usergroup'
    : url.pathname.endsWith('/record/list.cgi') ? 'archive'
      : url.pathname.endsWith('/disks/list.cgi') ? 'storage'
        : url.pathname.endsWith('/network_settings.cgi') || url.pathname.endsWith('/pwdgrp.cgi') ? 'admin' : 'live');
  return (url, opts) => {
    seen?.push({ path: url.pathname, credentials: opts?.credentials });
    if (url.pathname.endsWith('ping.txt')) return 'ok';
    const user = loggedIn && opts?.credentials !== 'omit';
    const what = kind(url);
    if (what === 'usergroup') {
      if (user) return 'root\nadmin operator viewer ptz';
      return anonymousCan.includes('usergroup') ? 'anonymous\nviewer' : bad(401);
    }
    if (what === 'live' || user || anonymousCan.includes(what)) return null;
    return bad(401);
  };
}

test('a page that needs a login keeps the full app', async () => {
  const app = await browser();
  assert.equal(app.access.anonymous, false);
  assert.equal(app.access.archive, true);
  assert.equal(app.element('btnLogin').classList.contains('hidden'), true);
});

test('an anonymous visitor without archive rights gets live only, and no request can open a dialog', async () => {
  const seen = [];
  const app = await browser({ route: anonymousCamera({ seen }) });
  assert.equal(app.access.anonymous, true);
  assert.equal(app.access.archive, false);
  assert.equal(app.state.hasRecordings, false);
  assert.equal(app.element('btnLogin').classList.contains('hidden'), false);
  assert.equal(app.element('btnArchive').disabled, true);
  // Only the identity check asks with credentials, and only after the camera
  // answered the same question without them.
  const withLogin = seen.filter((r) => r.credentials !== 'omit' && !r.path.endsWith('ping.txt'));
  assert.deepEqual(withLogin.map((r) => r.path), ['/axis-cgi/usergroup.cgi']);

  app.requests.length = 0;
  await app.playAt(fixtureTime);
  await app.refreshRecordings();
  assert.equal(app.requests.some((u) => u.pathname.endsWith('/record/list.cgi')), false);
  assert.equal(app.activeTile().mode, 'live');
});

test('an anonymous visitor sees the archive and storage when the camera allows them', async () => {
  const seen = [];
  const app = await browser({ route: anonymousCamera({ anonymousCan: ['usergroup', 'archive', 'storage'], seen }) });
  assert.equal(app.access.anonymous, true);
  assert.equal(app.access.archive, true);
  assert.equal(app.element('btnLogin').classList.contains('hidden'), false);   // a login may still add rights
  assert.equal(app.state.storageState, 'ready');
  assert.ok(seen.some((r) => r.path.endsWith('/record/list.cgi') && r.credentials === 'omit'));
  assert.equal(seen.some((r) => /record|disks|network/.test(r.path) && r.credentials !== 'omit'), false);
});

test('a logged-in browser on a camera with anonymous viewing keeps the full app', async () => {
  const app = await browser({ route: anonymousCamera({ loggedIn: true }) });
  assert.equal(app.access.anonymous, false);
  assert.equal(app.element('btnLogin').classList.contains('hidden'), true);
});

test('when usergroup.cgi needs a login, only a hint leads to a request with credentials', async () => {
  const seen = [];
  const anonymous = await browser({ route: anonymousCamera({ anonymousCan: [], seen }) });
  assert.equal(anonymous.access.anonymous, true);
  assert.equal(seen.some((r) => r.credentials === 'same-origin' && r.path.startsWith('/axis-cgi/')), false);

  // Opened from the camera's own pages: the identity check may use the login.
  const fromCamera = await browser({ route: anonymousCamera({ anonymousCan: [], loggedIn: true }), referrer: 'https://camera.invalid/camera/index.html' });
  assert.equal(fromCamera.access.anonymous, false);

  // A remembered login that is gone falls back to anonymous and is forgotten.
  const expired = await browser({ route: anonymousCamera({ anonymousCan: [] }), stored: { 'minivms.login': '1' } });
  assert.equal(expired.access.anonymous, true);
  assert.equal(expired.local.get('minivms.login'), '0');
});

test('the login button needs a real login, not an archive that answers anyway', async () => {
  const open = ['usergroup', 'archive'];
  const app = await browser({ route: anonymousCamera({ anonymousCan: open }) });
  app.requests.length = 0;
  await app.login();                                   // dialog cancelled: still anonymous
  assert.equal(app.reloads.length, 0);
  assert.notEqual(app.local.get('minivms.login'), '1');
  assert.ok(app.requests.some((u) => u.pathname.endsWith('/network_settings.cgi')));

  app.route(anonymousCamera({ anonymousCan: open, loggedIn: true }));
  await app.login();
  assert.equal(app.local.get('minivms.login'), '1');
  assert.equal(app.reloads.length, 1);
});

test('a login through a protected usergroup.cgi counts', async () => {
  const app = await browser({ route: anonymousCamera({ anonymousCan: [] }) });
  app.route(anonymousCamera({ anonymousCan: [], loggedIn: true }));
  await app.login();
  assert.equal(app.reloads.length, 1);
});

test('an external source adds its channels and streams directly to the camera', async () => {
  const SRC_ID = 's_0123456789abcdef';
  const app = await browser({ route: (url) => {
    if (url.pathname.endsWith('/sources.cgi')) {
      return JSON.stringify({ sources: [{
        id: SRC_ID, name: 'Einfahrt', url: 'https://192.0.2.20', channels: 1,
        capabilities: 31, online: true, ntpConfigured: true,
      }] });
    }
    if (url.pathname === '/local/microvms/vapix.cgi') {
      const remote = new URL(url.searchParams.get('url'), 'https://camera.invalid');
      if (remote.pathname.endsWith('/param.cgi')) {
        const group = remote.searchParams.get('group');
        if (group === 'Properties.Image.NbrOfViews') return 'root.Properties.Image.NbrOfViews=1';
        if (group === 'Image') return 'root.Image.I0.Name=Hof';
      }
      if (remote.pathname.endsWith('/streamprofile.cgi')) return JSON.stringify({ data: { streamProfile: [] } });
      if (remote.pathname.endsWith('/record/list.cgi')) return recordings(0);
    }
  } });
  const extId = app.win.MicroVms.channelId(SRC_ID, 1);
  assert.equal(extId, 10001);
  assert.equal(app.state.channels.length, 2);
  assert.equal(app.win.MicroVms.channelName(extId), 'Einfahrt · Hof');
  const info = app.win.MicroVms.channelInfo(extId);
  assert.equal(info.source, SRC_ID);
  assert.equal(info.camera, 1);
  assert.equal(info.name, 'Hof');
  assert.equal(info.sourceName, 'Einfahrt');
  const tile = app.activeTile();
  tile.channel = extId;
  tile.profile = 'auto';
  tile.resolution = '';
  app.goLive(true, tile);
  const ws = tile.pipeline.opts.ws;
  assert.equal(ws.uri, 'wss://192.0.2.20/rtsp-over-websocket');
  assert.equal(ws.tokenUri, `/local/microvms/stream-token.cgi?source=${SRC_ID}`);
  assert.equal(tile.pipeline.opts.rtsp.hostname, '192.0.2.20');
  assert.ok(tile.pipeline.parameters.some((p) => p === 'camera=1'));

  // The scheme that delivered a picture is kept over an outage.
  const { video } = tile;
  tile.streamStatus = 'connecting';
  app.win.location.protocol = 'http:';
  app.goLive(true, tile);
  assert.match(tile.pipeline.opts.ws.uri, /^ws:/);
  video.events.playing();
  tile.lose('silent');
  for (let i = 0; i < 2; i++) {
    app.timers.at(-1).fn();                        // retry
    assert.match(tile.pipeline.opts.ws.uri, /^ws:/);
    app.timers.at(-1).fn();                        // times out again
  }

  app.requests.length = 0;
  await app.loadChannels();
  assert.ok(app.requests.some((u) => u.pathname === '/local/microvms/vapix.cgi'
    && u.searchParams.get('source') === SRC_ID
    && u.searchParams.get('url').startsWith('/axis-cgi/param.cgi')));
});

/** Hub sources and their proxied camera answers; `list` may change during a test. */
function hubRoute(list, extra = () => undefined) {
  return (url, opts) => {
    const own = extra(url, opts);
    if (own !== undefined) return own;
    if (url.pathname.endsWith('/usergroup.cgi')) return 'someone\nadmin';
    if (url.pathname.endsWith('/sources.cgi')) return JSON.stringify({ sources: list() });
    if (url.pathname.endsWith('/sources-edit.cgi')) return JSON.stringify({ ok: true });
    if (url.pathname.endsWith('/vapix.cgi')) {
      const remote = new URL(url.searchParams.get('url'), 'https://camera.invalid');
      const src = list().find((s) => s.id === url.searchParams.get('source'));
      const group = remote.searchParams.get('group');
      if (group === 'Image') return `root.Image.I0.Name=${src.name}`;
      if (group === 'Properties.Image.NbrOfViews') return 'root.Properties.Image.NbrOfViews=1';
      if (group === 'Properties.Image.Resolution') return `root.Properties.Image.Resolution=${src.resolutions || ''}`;
    }
  };
}
const hubSource = (n, more = {}) => ({
  id: `s_${String(n).padStart(16, '0')}`, name: `Kamera ${n}`, url: `https://192.0.2.${n}`, slot: n - 1,
  channels: 1, capabilities: 31, online: true, ntpConfigured: true, ...more,
});

test('removing a source never leaves its picture under another name', async () => {
  let list = [hubSource(1), hubSource(2)];
  const app = await browser({ route: hubRoute(() => list) });
  for (let i = 0; i < 6; i++) await tick();
  const [local, one, two] = app.state.tiles;
  assert.deepEqual([local.channel, one.channel, two.channel], [1, 10001, 11001]);
  const kept = local.pipeline;
  const old = one.pipeline;
  assert.match(old.opts.ws.uri, /192\.0\.2\.1\//);

  list = [hubSource(2)];
  const remove = app.element('sourcesList').options[0].options.at(-1);
  remove.events.click();
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(one.channel, 11001);
  assert.notEqual(one.pipeline, old);
  assert.match(one.pipeline.opts.ws.uri, /192\.0\.2\.2\//, 'the picture belongs to the name');
  assert.equal(two.pipeline, null, 'an emptied tile shows nothing');
  assert.equal(local.pipeline, kept, 'other tiles keep their stream');
  assert.equal(app.win.MicroVms.channelId('s_0000000000000001', 1), null, 'a removed source has no channel');

  // The next camera reuses the slot, so the channel number stays the same.
  list = [hubSource(9, { slot: 1 })];
  const before = one.pipeline;
  await app.win.MicroVms.reloadSources();
  assert.equal(one.channel, 11001);
  assert.notEqual(one.pipeline, before);
  assert.match(one.pipeline.opts.ws.uri, /192\.0\.2\.9\//);
});

test('a source that does not answer delays neither the live view nor the timeline of the others', async () => {
  const hang = new Promise(() => {});
  const app = await browser({ route: hubRoute(() => [hubSource(1)], (url) => {
    if (url.pathname.endsWith('/vapix.cgi')) return hang;
    if (url.pathname.endsWith('/record/list.cgi')) return recordings(1, recording('a'));
  }) });
  for (let i = 0; i < 6; i++) await tick();
  assert.ok(app.state.tiles[0].pipeline, 'the local tile streams');
  assert.ok(app.state.tiles[1].pipeline, 'the external tile tries, too');
  assert.equal(app.state.recordingsByChannel.get(1)?.recs.length, 1);
});

test('polling leaves an unreachable source alone and keeps its last recordings', async () => {
  let down = false;
  const app = await browser({ route: hubRoute(() => [hubSource(1)], (url) => {
    if (!url.pathname.endsWith('/vapix.cgi')) return undefined;
    if (down) return bad(504);
    if (url.searchParams.get('url').includes('/record/list.cgi?starttime')) return recordings(1, recording('ext'));
    if (url.searchParams.get('url').includes('listentity=source')) return bad(400);
  }) });
  for (let i = 0; i < 8; i++) await tick();
  const proxied = () => app.requests.filter((u) => u.pathname.endsWith('/vapix.cgi')).length;
  const poll = app.intervals.find((x) => x.ms === 30000).fn;
  app.setView(Date.now() - 3600000, Date.now() + 3600000, { fetch: false });
  app.requests.length = 0;
  poll();
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(proxied(), 1, 'one call per camera and poll');
  down = true;
  poll();
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(app.state.recordingsByChannel.get(10001).recs[0].id, 'ext');
  assert.equal(app.state.recordingsByChannel.get(10001).complete, false);
  assert.match(app.element('timelineStatus').textContent, /tl\.sourceFailed.*Kamera 1/);
  app.requests.length = 0;
  poll();
  for (let i = 0; i < 8; i++) await tick();
  assert.equal(proxied(), 0, 'the source rests');
  await app.sourceFetch('s_0000000000000001', '/axis-cgi/com/ptz.cgi?camera=1&move=home');
  assert.equal(proxied(), 1, 'what a user asks for goes through');
});

test('a failing hub answer keeps the known sources', async () => {
  let ok = true;
  const app = await browser({ route: hubRoute(() => [hubSource(1)], (url) => (
    url.pathname.endsWith('/sources.cgi') && !ok ? bad(500) : undefined)) });
  for (let i = 0; i < 6; i++) await tick();
  ok = false;
  await app.win.MicroVms.reloadSources();
  assert.equal(app.state.sources.length, 1);
  assert.equal(app.state.channels.length, 2);
});

test('an external tile asks for resolutions of its own camera', async () => {
  const app = await browser({ route: hubRoute(() => [hubSource(1, { resolutions: '1600x1200,800x600' })], (url) => {
    if (url.pathname === '/axis-cgi/param.cgi' && url.searchParams.get('group') === 'Properties.Image.Resolution') {
      return 'root.Properties.Image.Resolution=1920x1080,1280x720,640x360';
    }
  }) });
  for (let i = 0; i < 6; i++) await tick();
  const res = (tile) => tile.pipeline.parameters.find((p) => p.startsWith('resolution='));
  assert.equal(res(app.state.tiles[0]), 'resolution=1280x720');
  assert.equal(res(app.state.tiles[1]), 'resolution=800x600');
});

test('adding a source prepends https and keeps inputs after an error', async () => {
  let posted = null;
  const app = await browser({ route: (url, opts) => {
    if (url.pathname.endsWith('/sources-edit.cgi')) {
      posted = Object.fromEntries(new URLSearchParams(opts.body));
      return { ok: false, status: 502, json: async () => ({ error: 'firmware' }) };
    }
  } });
  app.element('sourceName').value = 'Einfahrt';
  app.element('sourceUrl').value = '192.0.2.20';
  app.element('sourceRootUser').value = 'root';
  app.element('sourceRootPassword').value = 'secret';
  app.element('sourceForm').events.submit({ preventDefault() {} });
  await tick();
  await tick();
  assert.equal(posted.url, 'https://192.0.2.20');
  assert.equal(posted.root_password, 'secret');
  assert.equal(app.element('sourceUrl').value, 'https://192.0.2.20', 'the field shows the added scheme');
  assert.equal(app.element('sourceName').value, 'Einfahrt', 'the form stays filled after an error');
  assert.equal(app.element('sourceRootUser').value, 'root');
  assert.equal(app.element('sourceRootPassword').value, 'secret');
  assert.match(app.element('sourceStatus').textContent, /sources\.error\.firmware/);
});

test('the root credential fields are hidden from password managers', async () => {
  const html = readFileSync(require.resolve('../app/html/index.html'), 'utf8');
  const user = /<input id="sourceRootUser"[^>]*>/.exec(html)?.[0] || '';
  const pass = /<input id="sourceRootPassword"[^>]*>/.exec(html)?.[0] || '';
  assert.ok(user && pass);
  assert.match(user, /autocomplete="off"/);
  assert.match(user, /data-lpignore="true"/);
  assert.match(pass, /type="text"/);
  assert.doesNotMatch(pass, /type="password"/);
  assert.match(pass, /autocomplete="off"/);
  assert.match(pass, /data-lpignore="true"/);
  assert.match(pass, /class="secret-field"/);
});

test('a found Axis camera fills the form and NTP failures show their reason', async () => {
  let created = null;
  const app = await browser({ route: (url, opts) => {
    if (url.pathname.endsWith('/usergroup.cgi')) return 'someone\nadmin';
    if (url.pathname.endsWith('/sources.cgi')) {
      return JSON.stringify({ sources: created ? [created] : [] });
    }
    if (url.pathname.endsWith('/discover.cgi')) {
      return JSON.stringify({ cameras: [{
        ip: '192.0.2.50', url: 'https://192.0.2.50', name: 'Einfahrt',
        model: 'AXIS P3265-LVE', firmware: '11.11.77', serial: 'ACCC8E123456',
        source: 'ssdp', configured: false,
      }] });
    }
    if (url.pathname.endsWith('/sources-edit.cgi')) {
      const fields = Object.fromEntries(new URLSearchParams(opts.body));
      if (fields.op === 'create') {
        created = {
          id: 's_0123456789abcdef', name: fields.name, url: fields.url, slot: 0,
          channels: 1, capabilities: 31, ntpConfigured: false, ntpError: 'bind',
          clockOffsetMs: 0, credentials: true, online: true, lastError: '',
          model: 'AXIS P3265-LVE', firmware: '11.11.77',
        };
        return JSON.stringify({ source: created });
      }
    }
  } });
  assert.equal(app.element('btnHub').classList.contains('hidden'), false);
  app.element('btnHub').events.click();
  await tick();
  assert.equal(app.requests.some((u) => u.pathname.endsWith('/discover.cgi')), false,
    'opening the hub menu does not scan by itself');
  app.element('btnDiscover').events.click();
  await tick();
  await tick();
  await tick();
  const rows = app.element('discoveredList').options;
  assert.equal(rows.length, 1);
  const use = rows[0].options[1];
  use.events.click();
  assert.equal(app.element('sourceName').value, 'Einfahrt');
  assert.equal(app.element('sourceUrl').value, 'https://192.0.2.50');
  app.element('sourceRootPassword').value = 'secret';
  app.element('sourceForm').events.submit({ preventDefault() {} });
  await tick();
  await tick();
  await tick();
  assert.match(app.element('sourceStatus').textContent, /sources\.createdNtp/);
  assert.match(app.element('sourceStatus').textContent, /sources\.ntpError\.bind/);
  const sourceRows = app.element('sourcesList').options;
  assert.equal(sourceRows.length, 1);
  const detail = sourceRows[0].options[0].options[1].textContent;
  assert.match(detail, /sources\.ntpFailed/);
});

test('an added camera can be renamed inline', async () => {
  let stored = [{
    id: 's_0123456789abcdef', name: 'Alt', url: 'https://192.0.2.50', slot: 0,
    channels: 1, capabilities: 31, ntpConfigured: true, ntpError: '',
    clockOffsetMs: 0, credentials: true, online: true, lastError: '',
    model: 'AXIS P3265-LVE', firmware: '11.11.77',
  }];
  let renameBody = null;
  const app = await browser({ route: (url, opts) => {
    if (url.pathname.endsWith('/usergroup.cgi')) return 'someone\nadmin';
    if (url.pathname.endsWith('/sources.cgi')) return JSON.stringify({ sources: stored });
    if (url.pathname.endsWith('/sources-edit.cgi')) {
      const fields = Object.fromEntries(new URLSearchParams(opts.body));
      if (fields.op === 'rename') {
        renameBody = fields;
        stored = stored.map((src) => (src.id === fields.id ? { ...src, name: fields.name } : src));
        return JSON.stringify({ source: stored[0] });
      }
    }
  } });
  const row = app.element('sourcesList').options[0];
  const rename = row.options[1];
  rename.events.click();
  const editRow = app.element('sourcesList').options[0];
  const input = editRow.options[0];
  input.value = 'Einfahrt';
  await editRow.options[1].events.click();
  await tick();
  await tick();
  await tick();
  assert.equal(renameBody.op, 'rename');
  assert.equal(renameBody.id, 's_0123456789abcdef');
  assert.equal(renameBody.name, 'Einfahrt');
  assert.equal(app.element('sourcesList').options[0].options[0].options[0].textContent, 'Einfahrt');
});

// --- PTZ (ptz.js, ADR 0016/0029) ---------------------------------------------

/** Runs ptz.js for tile 0 on channel 1; `reply(params)` answers every ptz.cgi call. */
async function ptzApp(reply = () => undefined, { tiles = [{ index: 0, channel: 1, visible: true }] } = {}) {
  const nodes = new Map(), calls = [], toasts = [], frames = [];
  const listeners = {};
  let clock = 1000;
  let pads = [];
  const on = (type, fn) => { (listeners[type] ||= []).push(fn); };
  const element = (id) => {
    if (!nodes.has(id)) {
      const classes = new Set();
      nodes.set(id, {
        id, value: '50', textContent: '', innerHTML: '', dataset: {}, style: {}, events: {}, checked: true,
        classList: {
          add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
          toggle: (c, want) => (want ? classes.add(c) : classes.delete(c)),
        },
        addEventListener(type, fn) { this.events[type] = fn; },
        setAttribute() {}, appendChild() {}, contains: () => false, setPointerCapture() {},
        getBoundingClientRect: () => ({ top: 100, height: 100 }),
        get parentElement() { return element(`${id}Parent`); },
      });
    }
    return nodes.get(id);
  };
  const context = {
    document: { getElementById: element, querySelectorAll: () => [], addEventListener: on, createElement: () => element(Symbol('new')), activeElement: null },
    addEventListener: on,
    // A held key re-arms its timers for ever; they must not keep the test run alive.
    URLSearchParams, AbortController, AbortSignal, setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout, setInterval: () => 1, clearInterval() {},
    performance: { now: () => clock }, requestAnimationFrame: (fn) => { if (fn.name === 'padLoop') frames.push(fn); return 1; },
    navigator: { getGamepads: () => pads },
    I18N: { t: (key, vars) => key + (vars ? ` ${JSON.stringify(vars)}` : '') },
    fetch: async () => ({ ok: true, text: async () => 'someone\nptz' }),
    MicroVms: {
      mode: () => 'live', tiles: () => tiles, videos: () => [element('video')], toast: (msg) => toasts.push(msg),
      channelInfo: (camera) => ({ source: camera > 9999 ? 's_1' : 'local', camera: camera % 10000 }),
      sourceFetch: async (source, url, opts = {}) => {
        const params = Object.fromEntries(new URL(url, 'https://camera.invalid').searchParams);
        calls.push({ ...params, source, opts });
        const body = await reply(params, opts, source);
        if (body?.ok === false) return body;
        return { ok: true, status: 200, text: async () => body ?? (params.info ? 'continuouspantiltmove=\ncontinuouszoommove=\n' : '') };
      },
    },
  };
  context.window = context;
  vm.runInNewContext(readFileSync(require.resolve('../app/html/ptz.js'), 'utf8'), context);
  await sleep(5);
  const fire = (type, ev = {}) => (listeners[type] || []).forEach((fn) => fn({ preventDefault() {}, ...ev }));
  return {
    element, calls, toasts, fire,
    moves: () => calls.map((c) => c.continuouspantiltmove).filter(Boolean),
    arm: async () => { element('tilePtz').events.click({ stopPropagation() {} }); await sleep(5); calls.length = 0; },
    /** One animation frame of the joystick loop, `ms` after the last one. */
    stick(x, y, ms) {
      clock += ms;
      pads = [{ connected: true, axes: [x, y, 0], mapping: '' }];
      if (!frames.length) fire('gamepadconnected');
      frames.shift()?.();
    },
  };
}
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('a slow camera gets the newest PTZ move and the stop, not a backlog', async () => {
  let release;
  const app = await ptzApp((p) => (p.continuouspantiltmove === '50,0' ? new Promise((resolve) => { release = resolve; }) : undefined));
  await app.arm();
  app.fire('keydown', { code: 'KeyD' });
  app.fire('keydown', { code: 'KeyW' });
  app.fire('keyup', { code: 'KeyD' });
  await sleep(5);
  assert.deepEqual(app.moves(), ['50,0'], 'one request at a time');
  release('');
  await sleep(5);
  assert.deepEqual(app.moves(), ['50,0', '0,50'], 'only the newest move follows');
  app.fire('keyup', { code: 'KeyW' });
  await sleep(5);
  assert.deepEqual(app.moves(), ['50,0', '0,50', '0,0']);
});

test('a PTZ stop is repeated until the camera takes it and overtakes a stuck move', async () => {
  let fail = 2;
  const app = await ptzApp((p) => (p.continuouspantiltmove === '0,0' && fail-- > 0 ? bad(502) : undefined));
  await app.arm();
  app.fire('keydown', { code: 'KeyD' });
  app.fire('keyup', { code: 'KeyD' });
  await sleep(900);
  assert.deepEqual(app.moves(), ['50,0', '0,0', '0,0', '0,0']);
  assert.equal(app.toasts.length, 0);

  const stuck = await ptzApp((p, opts) => (p.continuouspantiltmove === '50,0' ? new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }) : undefined));
  await stuck.arm();
  stuck.fire('keydown', { code: 'KeyD' });
  stuck.fire('keyup', { code: 'KeyD' });
  await sleep(1600);
  assert.deepEqual(stuck.moves(), ['50,0', '0,0', '0,0'], 'sent twice: the move may still arrive');
});

test('leaving the page stops the camera with a request that outlives it', async () => {
  const app = await ptzApp((p) => (p.continuouspantiltmove === '50,0' ? new Promise(() => {}) : undefined));
  await app.arm();
  app.fire('keydown', { code: 'KeyD' });
  app.fire('pagehide');
  const stop = app.calls.find((c) => c.continuouspantiltmove === '0,0');
  assert.equal(stop?.opts.keepalive, true);
});

test('a joystick change within the pause or in small steps still reaches the camera', async () => {
  const app = await ptzApp();
  await app.arm();
  app.stick(0.5, 0, 200);
  app.stick(1, 0, 20);                 // within the 90 ms pause
  await sleep(1);
  assert.equal(app.moves().at(-1), '18,0');
  app.stick(1, 0, 80);                 // the stick rests there; the change goes out now
  await sleep(1);
  assert.equal(app.moves().at(-1), '50,0');
  for (let i = 1; i <= 5; i++) { app.stick(1 - i * 0.03, 0, 95); await sleep(1); }
  assert.notEqual(app.moves().at(-1), '50,0', 'slow drift');
  app.stick(0, 0, 10);
  await sleep(1);
  assert.equal(app.moves().at(-1), '0,0');
});

test('a dead camera neither delays the PTZ buttons of the others nor is asked every time', async () => {
  const tiles = [{ index: 0, channel: 10001, visible: true }, { index: 1, channel: 1, visible: true }];
  let answer;
  const app = await ptzApp((p, opts, source) => (source === 's_1' ? new Promise((resolve) => { answer = resolve; }) : undefined), { tiles });
  assert.equal(app.element('tilePtz2').classList.contains('hidden'), false);
  assert.ok(app.calls.some((c) => c.source === 's_1'));
  answer(bad(400));
  await sleep(5);
  assert.equal(app.element('tilePtz').classList.contains('hidden'), true);
  app.calls.length = 0;
  app.fire('microvms:tiles');
  await sleep(5);
  assert.equal(app.calls.length, 0);
});

// --- Markers (markers.js, ADR 0034/0035) -------------------------------------

/** Tiny XML tree for the SOAP responses markers.js reads. */
function miniXml(text) {
  const root = { localName: '#root', attrs: {}, children: [], textContent: '' };
  const stack = [root];
  for (const m of text.matchAll(/<(\/?)([A-Za-z0-9:]+)([^>]*?)(\/?)>|([^<]+)/g)) {
    if (m[5] !== undefined) { stack.at(-1).textContent += m[5]; continue; }
    if (m[1]) { stack.pop(); continue; }
    const node = { localName: m[2].split(':').pop(), attrs: {}, children: [], textContent: '' };
    for (const a of m[3].matchAll(/([A-Za-z0-9:_-]+)="([^"]*)"/g)) node.attrs[a[1]] = a[2];
    stack.at(-1).children.push(node);
    if (!m[4]) stack.push(node);
  }
  const finish = (node) => {
    node.getAttribute = (key) => node.attrs[key] ?? null;
    node.getElementsByTagName = () => {
      const out = [];
      const walk = (n) => { for (const c of n.children) { out.push(c); walk(c); } };
      walk(node);
      return out;
    };
    node.children.forEach(finish);
    return node;
  };
  return finish(root);
}

/** Runs markers.js with a tiny DOM, a stubbed MicroVms bridge and a mocked camera. */
async function markerPage({ service = true, groups = 'operator viewer', live = true, list = [], displayed = fixtureTime, oldest = new Map(), postDuration } = {}) {
  const nodes = new Map(), requests = [], toasts = [], shown = [], played = [];
  const element = (id) => {
    if (!nodes.has(id)) {
      const classes = new Set(id === 'markerTools' || id === 'markerBar' ? ['hidden'] : []);
      const children = [];
      nodes.set(id, {
        id, value: '', textContent: '', disabled: false, open: false, readOnly: false, events: {}, children,
        classList: {
          add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
          toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        },
        addEventListener(type, fn) { this.events[type] = fn; },
        appendChild: (n) => children.push(n), replaceChildren: () => { children.length = 0; },
        contains: (n) => n === nodes.get(id),
        focus() {},
      });
    }
    return nodes.get(id);
  };
  const docEvents = {};
  let stored = list.map((m) => ({ ...m }));
  let hook = null;
  const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });
  const context = {
    URLSearchParams, Date, Promise, Map, Set, Array, Number, String, Math, JSON, Error,
    DOMParser: class { parseFromString(text) { return miniXml(text); } },
    setTimeout() {}, setInterval() {},
    confirm: () => true,
    I18N: { t: (key, vars) => key + (vars ? ` ${JSON.stringify(vars)}` : '') },
    document: {
      visibilityState: 'visible',
      getElementById: element,
      createElement: () => element(Symbol('el')),
      addEventListener(type, fn) { (docEvents[type] ||= []).push(fn); },
    },
    addEventListener() {},
    fetch: async (href, init = {}) => {
      const url = new URL(href, 'https://camera.invalid/local/microvms/');
      const early = await hook?.(url, init);
      if (early) return early;
      const rawBody = typeof init.body === 'string' ? init.body : '';
      const isForm = /application\/x-www-form-urlencoded/.test(init.headers?.['Content-Type'] || '');
      const body = isForm ? Object.fromEntries(new URLSearchParams(rawBody)) : null;
      requests.push({ path: url.pathname, query: url.search, body, rawBody, headers: init.headers || {} });
      if (url.pathname.endsWith('/usergroup.cgi')) return { ok: true, text: async () => `someone\n${groups}\n` };
      if (url.pathname === '/vapix/services') {
        let text = '<root/>';
        if (rawBody.includes('GetActionConfigurations') && postDuration != null) {
          text = `<root><ActionConfiguration><ConfigurationID>c1</ConfigurationID><Name>Micro VMS marker ch1</Name>`
            + `<Parameter Name="post_duration" Value="${postDuration}"/></ActionConfiguration></root>`;
        } else if (rawBody.includes('GetActionRules') && postDuration != null) {
          text = '<root><ActionRule><RuleID>r1</RuleID><Name>Micro VMS marker ch1</Name><PrimaryAction>c1</PrimaryAction></ActionRule></root>';
        } else if (rawBody.includes('AddActionConfiguration')) {
          text = '<root><ConfigurationID>c2</ConfigurationID></root>';
        }
        return { ok: true, text: async () => text };
      }
      if (url.pathname.endsWith('/bookmarks.cgi') && !service) return json({ error: 'path' }, 404);
      if (url.pathname.endsWith('/bookmarks.cgi')) return json({ version: 1, bookmarks: stored.map((m) => ({ ...m })) });
      if (url.pathname.endsWith('/bookmarks-edit.cgi')) {
        if (body.op === 'create') {
          const bookmark = { id: `id${stored.length + 1}`, channel: Number(body.channel), time: Number(body.time), text: body.text, createdBy: 'someone' };
          stored.push(bookmark);
          return json({ bookmark });
        }
        if (body.op === 'update') {
          const m = stored.find((x) => x.id === body.id);
          m.text = body.text;
          return json({ bookmark: { ...m } });
        }
        if (body.op === 'delete') { stored = stored.filter((x) => x.id !== body.id); return json({ ok: true }); }
        if (body.op === 'prune') {
          const before = stored.length;
          stored = stored.filter((x) => !(x.channel === Number(body.channel) && x.time < Number(body.before)));
          return json({ removed: before - stored.length });
        }
      }
      return { ok: true, text: async () => '' };
    },
  };
  context.window = context;
  context.MicroVms = {
    toast: (msg, isError) => toasts.push({ msg, isError }),
    access: async () => 'user', credentials: () => 'same-origin',
    channel: () => 1, visibleChannels: () => [1], channels: () => [1, 2],
    channelName: (n) => `K${n}`, fmtDateTime: (ms) => new Date(ms).toISOString(),
    displayedTime: () => displayed, live: () => live, archive: () => true,
    setMarkers: (l) => shown.push(l), playAt: (time) => played.push(time),
    oldestRecordings: async () => oldest,
  };
  vm.runInNewContext(readFileSync(require.resolve('../app/html/markers.js'), 'utf8'), context);
  for (let i = 0; i < 4; i++) await tick();
  return {
    api: context.MicroVmsMarkers, element, requests, toasts, shown, played,
    stored: () => stored,
    emit: async (type, detail) => { for (const fn of docEvents[type] || []) await fn({ detail }); await tick(); },
    docPress: (target) => { for (const fn of docEvents.pointerdown || []) fn({ target }); },
    setHook: (fn) => { hook = fn; },
    setDisplayed: (t) => { displayed = t; }, setLive: (on) => { live = on; },
  };
}

test('b is the marker key and markers draw as flags in the ruler', async () => {
  const app = await browser();
  assert.equal(app.resolveShortcut({ key: 'b' }, {}), 'marker');
  assert.equal(app.resolveShortcut({ key: 'B' }, {}), 'marker');
  assert.equal(app.resolveShortcut({ key: 'b' }, { typing: true }), null);
  assert.equal(app.resolveShortcut({ key: 'b', ctrlKey: true }, {}), null);
  app.setView(fixtureTime, fixtureTime + 60000, { fetch: false });
  app.win.MicroVms.setMarkers([{ id: 'a', channel: 1, time: fixtureTime + 30000, text: 'Tor' }]);
  assert.equal(app.state.markers.length, 1);
  // A click on the flag opens the marker instead of seeking.
  let opened = null;
  app.win.document.dispatchEvent = (ev) => { if (ev?.detail?.id) opened = ev.detail.id; };
  app.win.CustomEvent = class { constructor(type, init) { this.type = type; this.detail = init?.detail; } };
  const canvas = app.element('timeline');
  const x = 400;   // 800 px wide view, the marker in the middle
  canvas.events.pointerdown({ isPrimary: true, button: 0, pointerId: 1, offsetX: x, offsetY: 10 });
  canvas.events.pointerup({ isPrimary: true, button: 0, pointerId: 1, offsetX: x, offsetY: 10 });
  assert.equal(opened, 'a');
});

test('the shown picture, not now, is the time of a live marker', async () => {
  const app = await browser();
  const tile = app.activeTile();
  tile.mode = 'live';
  const now = Date.now();
  tile.syncWall = now - 3000;
  tile.video.currentTime = 1;
  assert.ok(Math.abs(app.win.MicroVms.displayedTime() - (now - 2000)) < 200);
  tile.syncWall = now - 60 * 60 * 1000;   // implausible stream clock: fall back to now
  assert.ok(Math.abs(app.win.MicroVms.displayedTime() - now) < 200);
});

test('a live marker pulses the recording input and is written at once', async () => {
  const page = await markerPage();
  assert.equal(page.element('markerTools').classList.contains('hidden'), false);
  assert.equal(page.element('btnMark').disabled, false);
  page.requests.length = 0;
  await page.api.mark();
  await tick();
  const paths = page.requests.map((r) => `${r.path}${r.query}`);
  // The recording is triggered first: activate, then deactivate (a pulse).
  assert.equal(paths[0], '/axis-cgi/virtualinput/activate.cgi?schemaversion=1&port=32');
  assert.ok(paths.indexOf('/axis-cgi/virtualinput/deactivate.cgi?schemaversion=1&port=32') > 0);
  const create = page.requests.find((r) => r.body?.op === 'create');
  assert.deepEqual({ ...create.body }, { op: 'create', channel: '1', time: String(fixtureTime), text: '' });
  assert.equal(create.headers['X-Requested-With'], 'microvms', 'CSRF header');
  // The bar opens on the new marker; its text is saved as an update.
  assert.equal(page.element('markerBar').classList.contains('hidden'), false);
  page.element('markerText').value = 'Tor offen';
  await page.api.save();
  assert.equal(page.stored()[0].text, 'Tor offen');
  assert.equal(page.element('markerBar').classList.contains('hidden'), true);
});

test('an archive marker is a draft until it is saved', async () => {
  const page = await markerPage({ live: false });
  page.requests.length = 0;
  await page.api.mark();
  assert.equal(page.requests.length, 0, 'nothing written, no recording');
  assert.equal(page.element('btnMarkerDelete').textContent, 'marker.discard');
  const drawn = page.shown.at(-1);
  assert.equal(drawn.at(-1).draft, true);
  assert.equal(drawn.at(-1).time, fixtureTime);
  // The playhead moves on; the draft keeps its time.
  page.setDisplayed(fixtureTime + 90000);
  page.element('markerText').value = 'Ereignis';
  await page.api.save();
  assert.deepEqual(page.stored().map((m) => [m.time, m.text]), [[fixtureTime, 'Ereignis']]);
});

test('a slow save closes only its own bar and writes once', async () => {
  const page = await markerPage({ live: false });
  await page.api.mark();
  let release;
  page.setHook((url) => (url.pathname.endsWith('/bookmarks-edit.cgi') ? new Promise((resolve) => { release = () => resolve(null); }) : null));
  page.element('markerText').value = 'erste';
  const saving = page.api.save();
  await page.api.save();
  page.setDisplayed(fixtureTime + 90000);
  await page.api.mark();                       // a second draft while the first is written
  page.element('markerText').value = 'zweite';
  release();
  await saving;
  assert.deepEqual(page.stored().map((m) => m.text), ['erste']);
  assert.equal(page.element('markerText').value, 'zweite');
  assert.ok(page.api.markers.open.draft);
});

test('a failed poll keeps the known markers', async () => {
  const page = await markerPage({ list: [{ id: 'x', channel: 1, time: fixtureTime, text: 'a' }] });
  page.setHook(() => ({ ok: false, status: 502, json: async () => ({}) }));
  await page.api.reload();
  assert.equal(page.api.markers.list.length, 1);
  assert.equal(page.api.markers.available, true);
});

test('the recording rule is written once at a time and named when incomplete', async () => {
  const page = await markerPage({ groups: 'admin operator viewer', postDuration: 60000 });
  // Two channels, but only channel 1 has a rule.
  assert.match(page.element('markerRecordStatus').textContent, /marker\.record\.partial.*"2"/);
  page.requests.length = 0;
  page.element('markerRecord').events.change({ target: { value: '60' } });
  assert.equal(page.element('markerRecord').disabled, true);
  page.element('markerRecord').events.change({ target: { value: '120' } });
  for (let i = 0; i < 30; i++) await tick();
  assert.equal(page.requests.filter((q) => q.rawBody.includes('AddActionRule')).length, 2, 'one per channel');
  assert.equal(page.element('markerRecord').disabled, false);
});

test('viewers see markers but cannot set them', async () => {
  const page = await markerPage({ groups: 'viewer', list: [{ id: 'x', channel: 1, time: fixtureTime, text: 'a' }] });
  assert.equal(page.element('btnMark').disabled, true);
  page.requests.length = 0;
  await page.api.mark();
  assert.equal(page.requests.length, 0);
});

test('previous and next jump between markers of the visible channels', async () => {
  const list = [
    { id: 'a', channel: 1, time: fixtureTime - 60000, text: '' },
    { id: 'b', channel: 2, time: fixtureTime - 30000, text: '' },     // not visible
    { id: 'c', channel: 1, time: fixtureTime + 60000, text: '' },
  ];
  const page = await markerPage({ list });
  page.api.step(-1);
  page.api.step(1);
  assert.deepEqual(page.played, [fixtureTime - 60000, fixtureTime + 60000]);
});

test('markers older than the oldest recording of their channel are pruned', async () => {
  const list = [
    { id: 'old', channel: 1, time: fixtureTime - 1000, text: '' },
    { id: 'new', channel: 1, time: fixtureTime + 1000, text: '' },
    { id: 'other', channel: 2, time: fixtureTime - 1000, text: '' },   // channel 2 has no recordings
  ];
  const page = await markerPage({ list, oldest: new Map([[1, fixtureTime]]) });
  await page.api.prune();
  assert.deepEqual(page.stored().map((m) => m.id), ['new', 'other']);
  const prunes = page.requests.filter((r) => r.body?.op === 'prune');
  assert.deepEqual(prunes.map((r) => ({ ...r.body })), [{ op: 'prune', channel: '1', before: String(fixtureTime) }]);

  // A viewer never prunes.
  const viewer = await markerPage({ groups: 'viewer', list, oldest: new Map([[1, fixtureTime]]) });
  await viewer.api.prune();
  assert.equal(viewer.stored().length, 3);
});

test('the marker UI stays hidden without the camera service', async () => {
  const page = await markerPage({ service: false });
  assert.equal(page.element('markerTools').classList.contains('hidden'), true);
  assert.equal(page.api.markers.available, false);
});

test('a press outside the marker search closes it', async () => {
  const page = await markerPage();
  const search = page.element('markerSearch');
  search.open = true;
  page.docPress(search);
  assert.equal(search.open, true, 'a press inside keeps it open');
  page.docPress(page.element('videoGrid'));
  assert.equal(search.open, false);
});

test('the live-marker recording duration can be 30 seconds', async () => {
  const page = await markerPage({ groups: 'admin', postDuration: 30000 });
  const select = page.element('markerRecord');
  assert.equal(select.value, '30', 'an existing 30 s rule is shown as 30');
  page.requests.length = 0;
  select.events.change({ target: select });
  await tick();
  const adds = page.requests.filter((r) => r.rawBody.includes('AddActionConfiguration'));
  assert.equal(adds.length, 2, 'one action per channel');
  for (const r of adds) assert.match(r.rawBody, /Name="post_duration" Value="30000"/);
});
