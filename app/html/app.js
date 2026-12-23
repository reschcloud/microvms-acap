/*
 * Micro VMS – web UI for Axis cameras (ACAP)
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * Live:      RTSP over WebSocket (/rtsp-over-websocket) -> MSE, via media-stream-library
 * Playback:  same pipeline with recordingid + npt offset
 * Timeline:  /axis-cgi/record/list.cgi
 * Export:    /axis-cgi/record/export/exportrecording.cgi (Matroska, optional ZIP/AES-256)
 * Channels:  Properties.Image.NbrOfViews + Image.I#.Name/Enabled  -> RTSP/HTTP param camera=N
 * Streams:   /axis-cgi/streamprofile.cgi (list)                   -> RTSP param streamprofile=…
 *
 * All requests go to the camera's own origin, so the browser's existing
 * camera login is reused automatically.
 */
(() => {
  'use strict';

  const MSL = window.mediaStreamLibrary;
  // The build appends ?v=<manifest version> to every script URL (see Dockerfile).
  const APP_VERSION = (/[?&]v=([^&#]+)/.exec(document.currentScript?.src || '') || [])[1] || '';
  const { t } = window.I18N;
  const $ = (id) => document.getElementById(id);
  /** Tooltip and accessible name of an icon button; an empty text removes the tooltip. */
  function setTip(el, text, { label = true } = {}) {
    if (text) el.setAttribute('data-tip', text); else el.removeAttribute?.('data-tip');
    if (label && text) el.setAttribute('aria-label', text);
  }

  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const LIVE_THRESHOLD = 5000;   // click closer than 5 s to "now" => live
  const SKIP = 30 * 1000;
  const PAGE_SIZE = 5000;   // one request covers a normal day; larger ranges page below
  const MAX_PAGES = 10;
  const STORE = 'minivms.';       // preserve preferences on the same camera origin

  const state = {
    markers: [],                 // markers on the timeline (markers.js, ADR 0034)
    layout: 'auto',              // 'auto' | 1 | 2 | 4 | 6
    layoutSize: 1,               // resolved tile count
    resolutionLadder: [],        // camera resolutions for the automatic stream size
    tiles: [],                   // one pipeline controller per tile slot
    active: 0,
    mode: 'live',                // 'live' | 'playback' | 'paused'
    pipeline: null,
    generation: 0,               // guards against callbacks of old pipelines
    streamStatus: 'connecting',
    pendingSeek: null,
    manualRecording: null,
    rec: null,                   // recording currently playing
    startWall: 0,                // requested start time (ms)
    syncWall: null,              // NTP time of first frame (onSync)
    baseCt: null,                // video.currentTime at first frame (fallback)
    pausedAt: null,
    recordings: [],              // recordings of the selected channel
    hasRecordings: null,         // null = not known yet, false = the timeline found none
    recordingsByChannel: new Map(),
    unassignedRecordings: [],
    exportChannels: new Map(),   // channel -> export checkbox
    exportBoxes: [],             // { channel, input }: export checkboxes beside the lanes
    recordingNow: new Map(),     // channel -> the camera records it right now
    device: {},                  // model, serial, firmware, hostname, ipv4[], ipv6[]
    clockOffset: 0,              // computer time - camera time (ms), measured by checkClock
    cameraAudio: null,           // Properties.Audio.Audio: true, false or unknown (null)
    scrubTime: null,             // playhead position while it is dragged
    selectMode: false,           // export mode: dragging the timeline selects a range
    theater: false,
    zoomTile: null,              // id of the tile that fills the grid (double click), or null
    viewStart: 0,
    viewEnd: 0,
    selStart: null,
    selEnd: null,
    disks: null,
    storageState: 'loading',
    channelCount: 1,
    channels: [{ camera: 1, name: t('channel.default', { n: 1 }) }],
    channel: 1,                  // global channel id (local channel number for source local)
    sourceCatalog: [],
    streamProfiles: [],
    sources: [],                 // external cameras from the hub (/local/microvms/sources.cgi)
    sourcesAvailable: false,
    discovered: [],
    renamingSource: null,
    renamingBusy: false,
    channelInfoById: new Map(),  // global channel id -> { source, camera, name, sourceName }
    sourceChannels: new Map(),   // source id -> channel count (real VAPIX camera numbers)
    sourceCatalogs: new Map(),   // source id -> record source ids
    sourceProfiles: new Map(),   // source id -> stream profiles
    sourceLadders: new Map(),    // source id -> resolution ladder
    wsSchemes: new Map(),        // source id -> WebSocket scheme that delivered a picture
    streaming: false,            // the first streams were started
    localChannels: null,
    localRole: { admin: false, operator: false, viewer: true },
  };

  // ---------------------------------------------------------------- Tiles

  /**
   * Per-tile pipeline state. Six slots exist in the DOM; only state.layoutSize
   * of them are visible. Playback, retries and seeks stay identical per tile.
   */
  function createTile(index, channel = null) {
    return {
      id: index,
      el: $(`tile${index}`),
      video: $(index === 0 ? 'video' : `video${index + 1}`),
      channel,
      channelTouched: false,
      visible: index === 0,
      profile: 'auto',             // 'auto' or a stream profile name
      resolution: '',              // optional resolution override
      autoFallback: false,         // auto profile failed once -> camera default
      audio: false,                // audio track requested
      audioFailed: false,          // audio caused an RTSP error; retried muted
      audioAnyCodec: false,        // audiocodec=aac was rejected: take the camera's codec
      g711: null,                  // Web Audio output of the G.711 tap (gain node)
      muteUntilPlaying: false,     // unmute after the next playing event
      lastFrame: null,             // canvas with the last visible frame (pause/snapshot)
      picker: null,                // immediate channel chooser for empty tiles
      sourceChoices: null,         // { intent, time, choices } for an ambiguous lookup
      waitingFor: null,            // next recording to start when the shared clock reaches it
      noRecording: false,          // held at a time without footage
      pipeline: null,
      generation: 0,
      intent: null,
      endingIntent: null,
      streamTimer: null,
      streamStatus: 'connecting',
      pendingSeek: null,
      manualRecording: null,
      rec: null,
      mode: 'live',
      startWall: 0,
      syncWall: null,
      baseCt: null,
      pausedAt: null,
      retries: 0,                  // failed attempts since the stream last ran stably
      lastData: null,              // arrival of the last RTP/RTCP packet of this pipeline
      silentTicks: 0,              // consecutive watch ticks without packets or progress
      progress: null,              // { ct, at }: media time last seen moving
      playingSince: null,
      lose: null,                  // reports the current pipeline as dead (startPipeline)
      wsOpened: false,             // the WebSocket of this pipeline was open
      wsScheme: null,              // external stream: 'ws' | 'wss' currently tried
      wsAlternativeTried: false,   // external stream: retried with the other scheme once
      loggedPlaying: false,
      lastStreamLog: 0,
    };
  }

  const activeTile = () => state.tiles[state.active] || state.tiles[0];
  /** Phones show one tile at a time with a pager, so the grid choice does not apply there. */
  const phoneQuery = window.matchMedia?.('(max-width: 760px)');
  const onPhone = () => Boolean(phoneQuery?.matches);
  /**
   * Tiles that stream and follow the transport. A phone shows only the active tile,
   * so only that one streams there (data, battery, camera connections).
   */
  const visibleTiles = () => state.tiles.filter((tile) => tile.visible && tile.channel != null
    && (!onPhone() || tile.id === (state.active ?? activeTile().id))
    && (state.zoomTile == null || tile.id === state.zoomTile));
  const tileId = (tile, name) => (tile.id === 0 ? name : name + (tile.id + 1));

  for (let i = 0; i < 6; i++) state.tiles.push(createTile(i, i === 0 ? 1 : null));

  // Transitional accessors: existing call sites and tests read the active
  // tile as state.*. The real state lives in state.tiles[state.active].
  for (const key of ['channel', 'pipeline', 'generation', 'intent', 'endingIntent',
    'streamTimer', 'streamStatus', 'pendingSeek', 'manualRecording', 'rec', 'mode',
    'startWall', 'syncWall', 'baseCt', 'pausedAt']) {
    Object.defineProperty(state, key, {
      configurable: true,
      enumerable: true,
      get: () => activeTile()[key],
      set: (value) => { activeTile()[key] = value; },
    });
  }

  // ---------------------------------------------------------------- Utils

  const pad = (n, l = 2) => String(n).padStart(l, '0');
  const isoUtc = (ms) => new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
  /** Camera time ("now"): the camera's clock is authoritative for recordings and seeks. */
  function nowCamera() { return Date.now() - (state.clockOffset || 0); }
  const recStop = (r) => r.stop ?? (r.status === 'recording' ? nowCamera() : r.start);
  const startOfDay = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const shiftDay = (ms, n) => { const d = new Date(ms); d.setDate(d.getDate() + n); return d.getTime(); };
  const store = {
    get(k) { try { return localStorage.getItem(STORE + k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(STORE + k, v); } catch (e) { /* ignore */ } },
  };

  // ---- External sources (ADR 0038) -------------------------------------------
  // Channels are addressed by one global number: local channels keep their VAPIX
  // number, external channels get 10000 + sourceIndex * 1000 + camera. Everything
  // in the app keeps using a single numeric channel id; channelInfo() resolves
  // source and real VAPIX camera at the API boundary.
  const EXT_CHANNEL_BASE = 10000;
  const EXT_CHANNEL_STRIDE = 1000;
  const CAP_AUDIO = 1 << 4;
  const CAP_PTZ = 1 << 3;

  /** null for a source the hub no longer has: its markers belong to no channel. */
  function channelId(sourceId, camera) {
    if (!sourceId || sourceId === 'local') return Number(camera);
    const index = state.sources.findIndex((src) => src.id === sourceId);
    if (index < 0) return null;
    const src = state.sources[index];
    const slot = Number.isInteger(src.slot) ? src.slot : index;
    return EXT_CHANNEL_BASE + slot * EXT_CHANNEL_STRIDE + Number(camera);
  }

  function channelInfo(channel) {
    const known = state.channelInfoById.get(channel);
    if (known) return known;
    const entry = state.channels.find((c) => c.camera === channel);
    if (entry?.source && entry.source !== 'local') {
      return { source: entry.source, camera: entry.realCamera ?? Number(channel), name: entry.name, sourceName: entry.sourceName || '' };
    }
    return { source: 'local', camera: Number(channel) || 1, name: entry?.name || '' };
  }

  const sourceOfChannel = (channel) => channelInfo(channel).source;
  function sourceById(id) {
    if (!id || id === 'local') return null;
    return state.sources.find((src) => src.id === id) || null;
  }
  function sourceNameOf(id) {
    if (!id || id === 'local') return '';
    return sourceById(id)?.name || id;
  }
  function sourceChannelCount(sourceId) {
    if (!sourceId || sourceId === 'local') return state.channelCount;
    return state.sourceChannels.get(sourceId) || sourceById(sourceId)?.channels || 1;
  }
  function sourceCatalogOf(sourceId) {
    if (!sourceId || sourceId === 'local') return state.sourceCatalog;
    return state.sourceCatalogs.get(sourceId) || [];
  }
  function firstChannelOfSource(sourceId) {
    const entry = state.channels.find((c) => (c.source || 'local') === (sourceId || 'local'));
    return entry ? channelInfo(entry.camera).camera : 1;
  }
  function profilesFor(sourceId) {
    if (!sourceId || sourceId === 'local') return state.streamProfiles;
    return state.sourceProfiles.get(sourceId) || [];
  }

  /**
   * All camera API calls go through this boundary. The local camera keeps its
   * same-origin URLs; an external source is proxied by the hub (hu VAPIX only,
   * media streams connect directly to the camera from the browser).
   */
  function sourceFetch(sourceId, url, opts = {}) {
    if (!sourceId || sourceId === 'local') {
      return fetch(url, { credentials: credentialsMode(), cache: 'no-store', ...opts });
    }
    if (!sourceById(sourceId)) {
      return Promise.reject(Object.assign(new Error(`unknown source ${sourceId}`), { status: 404 }));
    }
    // Background polling leaves a source alone that did not answer; users' actions get through.
    if (opts.background && sourceResting(sourceId)) {
      return Promise.reject(Object.assign(new Error(t('sources.offline')), { status: 503, resting: true }));
    }
    const method = String(opts.method || 'GET').toUpperCase();
    const params = new URLSearchParams({ source: sourceId, url });
    if (opts.transfer) params.set('transfer', opts.transfer);
    const headers = { ...(opts.headers || {}), 'X-Requested-With': 'microvms' };
    return fetch(`/local/microvms/vapix.cgi?${params}`, {
      method,
      headers,
      body: method === 'GET' ? undefined : opts.body,
      signal: opts.signal,
      credentials: credentialsMode(),
      cache: 'no-store',
      ...(opts.keepalive ? { keepalive: true } : {}),
    }).then((res) => {
      noteSource(sourceId, res.status !== 504);   // 504: the hub could not reach it
      return res;
    }, (err) => {
      // Ours to cancel, not the camera's fault; a timeout is.
      if (err?.name !== 'AbortError') noteSource(sourceId, false);
      throw err;
    });
  }

  // A source that does not answer costs the hub and the browser a timeout per call.
  const REST_FIRST_MS = 30 * 1000;
  const REST_MAX_MS = 5 * MIN;
  const sourceRest = new Map();   // source id -> { failures, until }

  function noteSource(id, ok) {
    if (ok) { sourceRest.delete(id); return; }
    const failures = (sourceRest.get(id)?.failures || 0) + 1;
    // Parallel calls fail together: that is one failure, not many.
    if (sourceResting(id)) return;
    sourceRest.set(id, { failures, at: Date.now(), until: Date.now() + Math.min(REST_MAX_MS, REST_FIRST_MS * 2 ** (failures - 1)) });
  }
  const justFailed = (id) => Date.now() - (sourceRest.get(id)?.at ?? -Infinity) < 15 * 1000;
  const sourceResting = (id) => (sourceRest.get(id)?.until || 0) > Date.now();

  /** 16 hex digits naming one file transfer through the hub; '' for the local camera. */
  function newTransfer(sourceId) {
    if (!sourceId || sourceId === 'local') return '';
    return Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  }

  /**
   * A file cut off between camera and hub ends like a complete one: the status line
   * was sent long before. The hub knows better, so ask it before trusting the file.
   */
  async function assertTransferComplete(transfer, signal) {
    if (!transfer) return;
    const res = await fetch(`/local/microvms/vapix.cgi?transfer=${transfer}`, {
      headers: { 'X-Requested-With': 'microvms' }, credentials: credentialsMode(), cache: 'no-store', signal,
    });
    const answer = res.ok ? await res.json() : null;
    if (answer?.state !== 'ok') throw new Error(t('exp.truncated'));
  }

  /** The same bytes, but the stream fails at its end if the transfer was cut off. */
  function checkedBody(body, transfer, signal) {
    if (!transfer) return body;
    const reader = body.getReader();
    return new ReadableStream({
      async pull(controller) {
        const { done, value } = await reader.read();
        if (!done) { controller.enqueue(value); return; }
        await assertTransferComplete(transfer, signal);
        controller.close();
      },
      cancel: (reason) => reader.cancel(reason),
    });
  }

  /** Reports browser-side stream events to the Hub service log (syslog). */
  function reportClientLog(sourceId, event, detail = '') {
    if (!sourceId || sourceId === 'local') return;
    const body = new URLSearchParams({
      source: sourceId, event: String(event).slice(0, 48), detail: String(detail).slice(0, 480),
    }).toString();
    try {
      fetch('/local/microvms/client-log.cgi', {
        method: 'POST',
        credentials: credentialsMode(),
        cache: 'no-store',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'microvms' },
        body,
      }).catch(() => {});
    } catch (e) { /* logging must never break playback */ }
  }

  // ---- Access (ADR 0025) ------------------------------------------------------
  // With anonymous viewing on, the camera serves this page without a login. The app
  // then shows what the camera allows an anonymous visitor, no more and no less: the
  // camera decides, the app only follows. An anonymous page sends every request
  // without credentials, because a 401 on a request with credentials would open the
  // browser's login dialog.

  const access = { anonymous: false, archive: true };
  let accessReady = Promise.resolve('user');
  const credentialsMode = () => (access.anonymous ? 'omit' : 'same-origin');
  const USERGROUP = '/axis-cgi/usergroup.cgi';
  const ARCHIVE_PROBE = '/axis-cgi/record/list.cgi?maxnumberofresults=1';
  // Requests an anonymous visitor is refused, so they bring up the login dialog. They
  // sit in /axis-cgi/ itself: browsers then send the login on to usergroup.cgi.
  const LOGIN_REQUESTS = [
    [USERGROUP],
    ['/axis-cgi/network_settings.cgi', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiVersion: '1.0', method: 'getNetworkInfo' }) }],
    ['/axis-cgi/pwdgrp.cgi?action=get'],
  ];

  async function probe(url, credentials, init = {}) {
    try {
      const res = await fetch(url, { ...init, credentials, cache: 'no-store' });
      return { ok: res.ok, status: res.status, text: res.ok ? String(await res.text()) : '' };
    } catch (e) { return { ok: false, status: 0, text: '' }; }
  }

  /** Came from the camera's own web pages, or logged in here before. */
  function loginHint() {
    if (store.get('login') === '1') return true;
    try {
      const from = new URL(document.referrer);
      return from.origin === location.origin && !from.pathname.startsWith('/local/microvms/');
    } catch (e) { return false; }
  }

  /**
   * Does the camera see a logged-in user? The user the camera reports with this
   * browser's login is compared with the one it reports without. `prompt` allows a
   * request that may bring up the login dialog.
   */
  async function loggedIn({ prompt = false } = {}) {
    const anonymous = await probe(USERGROUP, 'omit');
    if (!anonymous.ok && !prompt) return false;   // asking with credentials could open a dialog
    const me = await probe(USERGROUP, 'same-origin');
    return me.ok && (!anonymous.ok || me.text.trim() !== anonymous.text.trim());
  }

  /**
   * 'user' or 'anonymous'. Only a camera that serves this page without a login can
   * give 'anonymous'; everywhere else the app behaves as before.
   */
  async function detectAccess() {
    if (!(await probe(`ping.txt?t=${Date.now()}`, 'omit')).ok) return 'user';
    // Anonymous viewing is on. With a hint of a login the check may ask for it again.
    const hint = loginHint();
    if (await loggedIn({ prompt: hint })) return 'user';
    if (hint) store.set('login', '0');
    return 'anonymous';
  }

  async function applyAccess(mode) {
    access.anonymous = mode === 'anonymous';
    // A logged-in user's rights show in the answers as before; an anonymous visitor
    // gets the archive only when the camera lists recordings without a login.
    access.archive = !access.anonymous || (await probe(ARCHIVE_PROBE, 'omit')).ok;
    document.body?.classList?.toggle('anonymous', access.anonymous);
    document.body?.classList?.toggle('no-archive', !access.archive);
    $('btnLogin').classList.toggle('hidden', !access.anonymous);
    if (!access.archive) state.hasRecordings = false;   // grays playback and the archive
  }

  /** The login button: a refused request brings up the browser's login dialog. */
  async function login() {
    for (const [url, init] of LOGIN_REQUESTS) {
      const res = await probe(url, 'same-origin', init);
      // Refused even after the dialog: cancelled, or a wrong login.
      if (res.status === 401 || res.status === 403) break;
      // The login is cached now, so asking with it opens no second dialog.
      if (await loggedIn({ prompt: true })) {
        store.set('login', '1');
        saveSessionSnapshot();
        location.reload();
        return;
      }
      // Answered without a login: this request cannot ask for one, try the next.
    }
    toast(t('login.failed'), true);
  }

  function fmtTime(ms, withSeconds = true) {
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}${withSeconds ? ':' + pad(d.getSeconds()) : ''}`;
  }
  function fmtDate(ms) {
    const d = new Date(ms);
    return window.I18N.lang === 'de'
      ? `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()}`
      : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  const fmtDateTime = (ms) => `${fmtDate(ms)} ${fmtTime(ms)}`;
  /** Short day words for the tile clock; other days keep the full date. */
  function fmtDayTime(ms) {
    const day = startOfDay(ms);
    const today = startOfDay(nowCamera());
    const word = day === today ? t('day.today') : day === shiftDay(today, -1) ? t('day.yesterday') : fmtDate(ms);
    return `${word} ${fmtTime(ms)}`;
  }
  function fmtOffset(ms) {
    const offset = -new Date(ms).getTimezoneOffset();
    return `UTC${offset >= 0 ? '+' : '−'}${pad(Math.trunc(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  }
  function fmtStamp(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  }
  /** Camera host for file names: the network hostname, else the address in the browser. */
  function hostLabel() {
    const raw = state.device.hostname
      || (typeof location !== 'undefined' && location.hostname)
      || '';
    const clean = String(raw).replace(/[^\w.-]+/g, '_').replace(/^[-_.]+|[-_.]+$/g, '');
    return clean || 'camera';
  }
  function toLocalInput(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function toDateInput(ms) {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  const fromLocalInput = (s) => (s ? new Date(s).getTime() : NaN);
  function fmtDuration(ms) {
    const s = Math.round(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    return h ? `${h} h ${pad(m)} min` : `${m} min ${pad(s % 60)} s`;
  }
  function fmtBytes(n) {
    if (n > 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
    return `${(n / 1024 ** 2).toFixed(1)} MB`;
  }

  let toastTimer = null;
  function toast(msg, isError = false) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.toggle('error', isError);
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), isError ? 6000 : 3000);
  }

  function videoMsg(tile, msg) {
    const el = $(tileId(tile, 'videoMsg'));
    if (!msg) { el.classList.add('hidden'); return; }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  /** Every camera call ends: with the caller's signal or after 12 s. */
  function withTimeout(signal) {
    if (!AbortSignal.timeout || (signal && !AbortSignal.any)) return signal;
    const timeout = AbortSignal.timeout(12000);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  async function fetchText(url, opts, source = 'local') {
    const res = await sourceFetch(source, url, { ...opts, signal: withTimeout(opts?.signal) });
    if (!res.ok) throw Object.assign(new Error(`${res.status} ${res.statusText} (${url.split('?')[0]})`), { status: res.status });
    return res.text();
  }

  async function fetchXml(url, opts, source = 'local') {
    const text = await fetchText(url, opts, source);
    const doc = new DOMParser().parseFromString(text, 'text/xml');
    if (doc.getElementsByTagName('parsererror').length) throw new Error(t('err.xml'));
    return doc;
  }

  function xmlElement(doc, name) {
    const el = doc.getElementsByTagName(name)[0];
    if (!el) throw new Error(t('err.xml'));
    return el;
  }

  async function fetchParams(group, source = 'local', opts = undefined) {
    const text = await fetchText(`/axis-cgi/param.cgi?action=list&group=${encodeURIComponent(group)}`, opts, source);
    const out = {};
    text.split(/\r?\n/).forEach((l) => {
      const i = l.indexOf('=');
      if (i > 0 && !/^#|^Error/i.test(l)) out[l.slice(0, i).trim()] = l.slice(i + 1).trim();
    });
    return out;
  }

  function download(url, filename) {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || '';   // always set, otherwise the browser navigates away
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  /**
   * Fetch a camera file through the page so its bytes reach the traffic figure,
   * and keep it in memory until it is saved. Exports and snapshots used to be
   * browser-native downloads, whose bytes no page can see (ADR 0028).
   */
  async function fetchCameraFile(url, { signal, onProgress, failMessage, source = 'local' } = {}) {
    const transfer = newTransfer(source);
    const res = await sourceFetch(source, url, { signal, transfer });
    const type = res.headers?.get?.('content-type') || '';
    if (!res.ok || !res.body || /xml|html|json|text\/plain/i.test(type)) {
      await res.body?.cancel?.();
      if (res.status === 503 && source !== 'local') throw new Error(t('sources.error.busy'));
      throw new Error(failMessage ? failMessage(res.status) : `HTTP ${res.status}`);
    }
    // Folded into Blobs on the way: the browser can move those to disk, and a long
    // export does not have to fit into the memory of a phone.
    const blobs = [];
    let chunks = [];
    let pending = 0;
    let bytes = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      chunks.push(value);
      bytes += value.byteLength;
      pending += value.byteLength;
      if (pending >= 8 * 1024 * 1024) { blobs.push(new Blob(chunks)); chunks = []; pending = 0; }
      recordDownload(value.byteLength);
      onProgress?.(bytes);
    }
    await assertTransferComplete(transfer, signal);
    return { blob: new Blob([...blobs, ...chunks], { type }), bytes };
  }

  /** Fetch a camera file, count it for the diagnostics and save it under `name`. */
  async function downloadCameraFile(url, name, opts) {
    const { blob } = await fetchCameraFile(url, opts);
    const objectUrl = URL.createObjectURL(blob);
    download(objectUrl, name);
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10 * MIN);
  }

  // ------------------------------------------------------------ Channels & streams

  const multiChannel = () => state.channelCount > 1;

  function autoLayoutSize() {
    const n = state.channels.length || state.channelCount || 1;
    return n <= 1 ? 1 : n === 2 ? 2 : n <= 4 ? 4 : 6;
  }

  const resolvedLayout = () =>
    (state.layout === 'auto' || phoneQuery?.matches ? autoLayoutSize() : Number(state.layout) || 1);

  function channelOptionText(c) {
    const info = channelInfo(c.camera);
    if (info.source && info.source !== 'local') {
      const source = sourceByName(info.source);
      const multi = sourceChannelCount(info.source) > 1;
      const name = c.name || t('channel.default', { n: info.camera });
      return multi ? `${source}: ${info.camera} · ${name}` : `${source} · ${name}`;
    }
    return multiChannel() && c.name !== t('channel.default', { n: c.camera }) ? `${c.camera}: ${c.name}` : c.name;
  }
  const sourceByName = (id) => sourceById(id)?.name || id;

  function loadLayoutPreference() {
    const saved = store.get('layout');
    if (['auto', '1', '2', '4', '6'].includes(saved)) state.layout = saved;
  }

  function syncLayoutControls() {
    const select = $('layoutSelect');
    if (select) select.value = String(state.layout);
    document.querySelectorAll?.('#layoutSeg [data-layout]').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.layout === String(state.layout)));
    });
  }

  function applyLayout() {
    const size = resolvedLayout();
    state.layoutSize = size;
    if (state.zoomTile != null && (state.zoomTile >= size || onPhone())) state.zoomTile = null;
    const zoomed = state.zoomTile != null;
    $('videoGrid').className = zoomed ? 'video-grid layout-1 zoomed' : `video-grid layout-${size}`;

    for (const tile of state.tiles) {
      const visible = tile.id < size;
      if (tile.visible && !visible) {
        tile.intent?.abort();
        stopPipeline(tile);
      }
      tile.visible = visible;
      tile.el.classList.toggle('hidden', !visible);
      tile.el.classList.toggle('zoom-hidden', zoomed && tile.id !== state.zoomTile);
      if (!visible) continue;
      const before = tile.channel;
      if (!tile.channelTouched) {
        const next = state.channels[tile.id] ? state.channels[tile.id].camera : null;
        if (next !== tile.channel) {
          tile.channel = next;
          loadTilePreferences(tile);
        }
      } else if (tile.channel != null && !state.channels.some((c) => c.camera === tile.channel)) {
        tile.channel = null;
        tile.channelTouched = false;
      }
      // Another channel, or another camera behind a reused channel number: the old
      // picture must not stay under the new name.
      if (tile.pipeline && (tile.channel !== before || sourceOfChannel(tile.channel) !== tile.streamSource)) {
        tile.intent?.abort();
        clearTileVideo(tile);
      }
      if (tile.channel == null && before != null) {
        tile.mode = 'paused';
        tile.rec = null;
        setStreamStatus(tile, 'idle', t('tile.empty'));
      }
    }

    const active = state.active == null ? null : state.tiles[state.active];
    if (state.active != null && (!active || !active.visible)) {
      setActiveTile(state.tiles.find((tile) => tile.visible) || state.tiles[0]);
    }
    keepSoleCameraSelected();
    state.tiles.forEach((tile) => {
      tile.el.classList.toggle('active', tile.id === state.active);
      renderTileMenu(tile);
    });
    syncLayoutControls();
    renderPager();
    updateAllTileUi();
    updateModeUi(activeTile());
    resizeCanvas();
  }

  /**
   * Runs a change that may give tiles other channels. Tiles that keep their channel
   * keep their stream (no reconnect, no jump); the others join the shared time.
   */
  function keepStreams(change) {
    const shared = sharedTime(activeTile());
    const before = new Map(state.tiles.map((tile) => [tile, { channel: tile.channel, pipeline: tile.pipeline, mode: tile.mode }]));
    change();
    const tiles = visibleTiles();
    const fresh = tiles.filter((tile) => {
      const was = before.get(tile);
      const kept = was.channel === tile.channel && was.mode === tile.mode && tile.pendingSeek == null
        && (tile.pipeline ? tile.pipeline === was.pipeline : tile.mode === 'paused' || tile.retryNow);
      return !kept;
    });
    if (fresh.length === tiles.length) restoreSharedTime(shared);
    else fresh.forEach((tile) => restoreTile(tile, shared));
  }

  // ------------------------------------------------------------ Stream profiles

  function profileParam(profile, key) {
    try { return new URLSearchParams(profile.parameters || '').get(key); } catch (e) { return null; }
  }

  function profilePixels(profile) {
    const m = /^(\d+)x(\d+)$/i.exec(profileParam(profile, 'resolution') || '');
    return m ? Number(m[1]) * Number(m[2]) : null;
  }

  function profileBitrate(profile) {
    const n = Number(profileParam(profile, 'bitrate'));
    return Number.isFinite(n) ? n : 0;
  }

  /** Profiles with a usable resolution, smallest first. */
  function rankedProfiles(source = 'local') {
    return profilesFor(source)
      .map((profile, index) => ({ profile, index, pixels: profilePixels(profile), bitrate: profileBitrate(profile) }))
      .filter((p) => p.pixels != null)
      .sort((a, b) => a.pixels - b.pixels || a.bitrate - b.bitrate || a.index - b.index);
  }

  /** Tiles that show a channel; the small profile only pays off above two streams. */
  const activeStreamCount = () => state.tiles.filter((tile) => tile.visible && tile.channel != null).length;
  const SMALL_STREAMS_ABOVE = 2;

  /** Up to two streams get the largest resolvable profile, more streams the smallest. */
  function autoProfileName(source = 'local') {
    const ranked = rankedProfiles(source);
    if (!ranked.length) return '';
    return (activeStreamCount() > SMALL_STREAMS_ABOVE ? ranked[0] : ranked[ranked.length - 1]).profile.name;
  }

  /** A channel added or removed can cross the threshold: restart live tiles whose auto profile changed. */
  function refreshAutoProfiles(except = null) {
    for (const tile of state.tiles) {
      const streamed = tile.streamed;
      if (tile === except || !tile.visible || tile.channel == null || !streamed || streamed.auto) continue;
      if (streamed.profile !== effectiveProfile(tile)) restartTileIfLive(tile);
    }
  }

  // ---- Automatic resolution by tile size -------------------------------------
  // Live tiles on "automatic" ask the camera for the smallest resolution that fills
  // the picture sharply (resolution=WxH in the RTSP request; nothing is stored on
  // the camera). Only a sparse ladder of the camera's own resolutions is used, so
  // clients with similar windows request identical streams the camera can share.

  const RES_STABLE_MS = 2000;   // a new tile size must hold this long before a switch
  const RES_DOWN_MARGIN = 1.25; // switch down only with this much room to spare

  /** Sparse ladder (each rung >= 1.5x wider) of the resolutions in the native aspect ratio. */
  function resolutionLadder(list) {
    const all = String(list || '').split(',')
      .map((v) => /^\s*(\d+)x(\d+)\s*$/i.exec(v)).filter(Boolean)
      .map((m) => ({ w: Number(m[1]), h: Number(m[2]) })).filter((r) => r.w > 0 && r.h > 0);
    if (!all.length) return [];
    const native = all.reduce((a, b) => (b.w * b.h > a.w * a.h ? b : a));
    const ratio = native.w / native.h;
    const same = all.filter((r) => Math.abs(r.w / r.h - ratio) < 0.02).sort((a, b) => a.w - b.w);
    const ladder = [];
    for (const r of same) {
      if (r.w < 480 && r !== native) continue;
      if (!ladder.length || r.w >= ladder[ladder.length - 1].w * 1.5) ladder.push(r);
    }
    if (ladder[ladder.length - 1] !== native) {
      // The native size always belongs to the ladder; it replaces a rung that is too close.
      if (ladder.length && native.w < ladder[ladder.length - 1].w * 1.25) ladder.pop();
      ladder.push(native);
    }
    return ladder;
  }

  async function fetchLadder(source = 'local', opts = undefined) {
    const p = await fetchParams('Properties.Image.Resolution', source, opts);
    return resolutionLadder(p['root.Properties.Image.Resolution'] ?? p['Properties.Image.Resolution']);
  }

  async function loadResolutions() {
    try { state.resolutionLadder = await fetchLadder(); } catch (e) { state.resolutionLadder = []; }
    state.sourceLadders.set('local', state.resolutionLadder);
  }

  const resText = (r) => `${r.w}x${r.h}`;
  const isAutoStream = (tile) => (!tile.profile || tile.profile === 'auto') && !tile.resolution;

  /** Device pixels the picture of a tile covers in width. */
  function tilePixelWidth(tile) {
    const css = tile.video?.clientWidth || tile.el?.clientWidth || 0;
    return css * (window.devicePixelRatio || 1);
  }

  /** Resolutions of the camera behind a tile. */
  function ladderOf(tile) {
    const source = tile.channel == null ? 'local' : sourceOfChannel(tile.channel);
    return (source === 'local' ? state.resolutionLadder : state.sourceLadders.get(source)) || [];
  }

  /** The smallest rung that fills `need` device pixels (10 % upscaling is fine). */
  function rungFor(need, ladder = state.resolutionLadder) {
    if (!ladder.length) return null;
    if (!(need > 0)) return [...ladder].reverse().find((r) => r.w <= 1920) || ladder[0];
    return ladder.find((r) => r.w >= need * 0.9) || ladder[ladder.length - 1];
  }

  function autoResolution(tile) {
    if (!isAutoStream(tile) || tile.autoFallback) return null;
    return rungFor(tilePixelWidth(tile), ladderOf(tile));
  }

  /** What a live request of this tile asks for: auto resolution, or profile plus manual resolution. */
  function liveChoice(tile) {
    const res = autoResolution(tile);
    if (res) return { auto: true, profile: '', res: resText(res) };
    return { auto: false, profile: effectiveProfile(tile), res: tile.resolution || '' };
  }

  /** 1 s tick: follow a changed tile size once it has been stable for a moment. */
  function followTileSizes(now = Date.now()) {
    for (const tile of visibleTiles()) {
      const streamed = tile.streamed;
      if (!streamed?.auto || tile.mode !== 'live' || tile.pendingSeek != null || tile.streamStatus !== 'playing') continue;
      const need = Math.round(tilePixelWidth(tile));
      if (tile.resNeed !== need) { tile.resNeed = need; tile.resNeedSince = now; continue; }
      if (now - tile.resNeedSince < RES_STABLE_MS) continue;
      const current = Number(streamed.res.split('x')[0]);
      const up = rungFor(need, ladderOf(tile));
      const down = rungFor(need * RES_DOWN_MARGIN, ladderOf(tile));
      const target = up && up.w > current ? up : (down && down.w < current ? down : null);
      if (target && resText(target) !== streamed.res) goLive(true, tile);
    }
  }

  function effectiveProfile(tile) {
    const source = tile.channel == null ? 'local' : sourceOfChannel(tile.channel);
    const profiles = profilesFor(source);
    if (tile.profile && tile.profile !== 'auto' && profiles.some((p) => p.name === tile.profile)) {
      return tile.profile;
    }
    return tile.autoFallback ? '' : autoProfileName(source);
  }

  function loadTilePreferences(tile) {
    forgetFailures(tile);
    tile.loggedPlaying = false;
    tile.audioFailed = false;
    tile.audioAnyCodec = false;
    tile.profile = 'auto';
    tile.resolution = '';
    if (tile.channel == null) return;
    const savedProfile = store.get(`stream.${tile.channel}`);
    if (savedProfile && (savedProfile === 'auto' || profilesFor(sourceOfChannel(tile.channel)).some((p) => p.name === savedProfile))) {
      tile.profile = savedProfile;
    }
    tile.resolution = store.get(`resolution.${tile.channel}`) || '';
    tile.audio = store.get(`audio.${tile.channel}`) === '1';
    tile.muteUntilPlaying = tile.audio;
    applyTileMuted(tile);
  }

  /** A fresh start: nothing learned from earlier failures of this tile applies. */
  function forgetFailures(tile) {
    tile.autoFallback = false;
    tile.wsScheme = null;
    tile.wsAlternativeTried = false;
    tile.retries = 0;
  }

  function saveTilePreferences(tile) {
    if (tile.channel == null) return;
    store.set(`stream.${tile.channel}`, tile.profile || 'auto');
    store.set(`resolution.${tile.channel}`, tile.resolution || '');
  }

  function renderTileMenu(tile) {
    const chSel = $(tileId(tile, 'tileChannel'));
    chSel.replaceChildren();
    if (state.layoutSize > 1) {
      const empty = document.createElement('option');
      empty.value = '';
      empty.textContent = t('tile.empty');
      chSel.appendChild(empty);
    }
    for (const c of state.channels) {
      const o = document.createElement('option');
      o.value = String(c.camera);
      o.textContent = channelOptionText(c);
      chSel.appendChild(o);
    }
    chSel.value = tile.channel == null ? '' : String(tile.channel);

    const source = tile.channel == null ? 'local' : sourceOfChannel(tile.channel);
    const profiles = profilesFor(source);
    const ladder = state.sourceLadders.get(source) || (source === 'local' ? state.resolutionLadder : []);
    const streamSel = $(tileId(tile, 'tileStream'));
    streamSel.replaceChildren();
    const auto = document.createElement('option');
    auto.value = '';
    auto.textContent = ladder?.length ? t('tile.stream.autoSize')
      : autoProfileName(source) ? `${t('tile.stream.auto')} – ${autoProfileName(source)}` : t('tile.stream.auto');
    streamSel.appendChild(auto);
    for (const p of profiles) {
      const o = document.createElement('option');
      o.value = p.name;
      o.textContent = p.name;
      o.title = [p.description, p.parameters, profilePixels(p) == null ? t('tile.stream.unknown') : '']
        .filter(Boolean).join(' – ');
      streamSel.appendChild(o);
    }
    streamSel.value = tile.profile && tile.profile !== 'auto' ? tile.profile : '';
    streamSel.disabled = !profiles.length || tile.channel == null;

    const resSel = $(tileId(tile, 'tileResolution'));
    resSel.value = tile.resolution || '';
    resSel.disabled = tile.channel == null;
    const resRow = $(tileId(tile, 'tileResolutionRow'));
    if (resRow) resRow.classList.toggle('hidden', profiles.length > 0);

    updateTileLabel(tile);
    updateTileAudio(tile);
    announceTiles();
  }

  /** Tells add-ons (ptz.js) once per task that channels or visible tiles changed. */
  let tilesAnnounced = false;
  function announceTiles() {
    if (tilesAnnounced) return;
    tilesAnnounced = true;
    Promise.resolve().then(() => {
      tilesAnnounced = false;
      document.dispatchEvent(new CustomEvent('microvms:tiles'));
    });
  }

  function ensureChannelPicker(tile) {
    if (tile.picker) return tile.picker;
    const picker = document.createElement('div');
    picker.id = tileId(tile, 'tileChannelPicker');
    picker.className = 'channel-picker hidden';
    picker.setAttribute('role', 'listbox');
    picker.addEventListener('pointerdown', (ev) => ev.stopPropagation());
    tile.el.appendChild(picker);
    tile.picker = picker;
    return picker;
  }

  function hideChannelPicker(tile) {
    tile.picker?.classList.add('hidden');
  }

  function openChannelPicker(tile) {
    if (!tile || !tile.visible) return;
    setActiveTile(tile);
    for (const other of state.tiles) if (other !== tile) hideChannelPicker(other);
    const picker = ensureChannelPicker(tile);
    picker.replaceChildren();
    const title = document.createElement('div');
    title.className = 'channel-picker-title';
    title.textContent = t('tile.pickChannel');
    picker.appendChild(title);

    const addChoice = (camera, text) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'channel-choice';
      button.value = camera == null ? '' : String(camera);
      button.textContent = text;
      if (camera === tile.channel) button.classList.add('active');
      button.addEventListener('click', (ev) => {
        ev?.stopPropagation?.();
        hideChannelPicker(tile);
        setTileChannel(tile, camera);
      });
      picker.appendChild(button);
    };

    for (const channel of state.channels) addChoice(channel.camera, channelOptionText(channel));
    if (state.layoutSize > 1) addChoice(null, t('tile.empty'));
    picker.classList.remove('hidden');
  }

  /**
   * Double click: one tile fills the grid and back. The zoomed tile keeps its stream
   * (no reload, no jump); the other tiles only stop and rejoin the shared time when
   * the zoom ends. The layout and channel assignment stay untouched.
   */
  function toggleTileZoom(tile) {
    if (!tile || tile.channel == null || onPhone()) return;
    if (state.zoomTile != null) {
      const zoomed = state.tiles[state.zoomTile] || tile;
      const shared = sharedTime(zoomed);
      state.zoomTile = null;
      applyLayout();
      setActiveTile(zoomed);
      for (const other of visibleTiles()) if (other !== zoomed) restoreTile(other, shared);
      refreshRecordings();
      return;
    }
    if (state.layoutSize <= 1) return;
    setActiveTile(tile);
    state.zoomTile = tile.id;
    for (const other of state.tiles) {
      if (other === tile) continue;
      other.intent?.abort();
      stopPipeline(other);
    }
    applyLayout();
    refreshRecordings();
  }

  function wireTile(tile) {
    tile.el.addEventListener('pointerdown', () => setActiveTile(tile));
    tile.el.addEventListener('dblclick', (ev) => {
      if (ev?.target?.closest?.('button, summary, details, select, input, .channel-picker, .ptz-card')) return;
      toggleTileZoom(tile);
    });
    tile.video.addEventListener('playing', () => onTilePlaying(tile));
    // The tile takes the stream's aspect ratio (16:9 until the first frame says otherwise).
    for (const type of ['loadedmetadata', 'resize']) {
      tile.video.addEventListener(type, () => applyStreamAspect(tile));
    }
    for (const type of ['loadeddata', 'timeupdate']) {
      tile.video.addEventListener(type, () => {
        if (tile.pipeline && tile.streamStatus !== 'playing' && !tile.video.paused) onTilePlaying(tile);
      });
    }

    const chSel = $(tileId(tile, 'tileChannel'));
    chSel.addEventListener('change', () => setTileChannel(tile, chSel.value ? Number(chSel.value) : null));

    const streamSel = $(tileId(tile, 'tileStream'));
    streamSel.addEventListener('change', () => {
      tile.profile = streamSel.value || 'auto';
      tile.autoFallback = false;
      saveTilePreferences(tile);
      renderTileMenu(tile);
      restartTileIfLive(tile);
    });

    const resSel = $(tileId(tile, 'tileResolution'));
    resSel.addEventListener('change', () => {
      tile.resolution = resSel.value || '';
      saveTilePreferences(tile);
      renderTileMenu(tile);
      restartTileIfLive(tile);
    });

    $(tileId(tile, 'tileSnapshot')).addEventListener('click', (ev) => {
      ev?.stopPropagation?.();
      takeSnapshot(tile);
    });
    const audioBtn = $(tileId(tile, 'tileAudio'));
    audioBtn.addEventListener('click', () => setTileAudio(tile, !tile.audio));
    const emptyCta = $(tileId(tile, 'tileEmptyCta'));
    emptyCta.addEventListener('click', (ev) => {
      ev?.stopPropagation?.();
      openChannelPicker(tile);
    });
    updateTileAudio(tile);
    applyTileMuted(tile);
  }

  function restartTileIfLive(tile) {
    if (!tile.visible || tile.channel == null) return;
    if (tile.mode === 'live' && tile.pendingSeek == null) goLive(true, tile);
  }

  function setTileChannel(tile, cam) {
    if (cam != null && !state.channels.some((c) => c.camera === cam) && !(cam >= 1 && cam <= state.channelCount)) return;
    if (cam === tile.channel) { renderTileMenu(tile); return; }
    const wall = tile.pendingSeek ?? currentWall(tile);
    const wasLive = tile.mode === 'live' && tile.pendingSeek == null;
    // All tiles share one mode and time: a tile with a new channel (also a slot that
    // was empty) joins the others instead of resuming its own, possibly stale, time.
    const others = visibleTiles().filter((other) => other !== tile);
    const shared = others.length ? sharedTimeOf(others) : null;
    const prev = tile.channel;
    tile.channel = cam;
    tile.channelTouched = true;
    hideChannelPicker(tile);
    loadTilePreferences(tile);
    renderTileMenu(tile);
    if (tile === activeTile() && cam != null) store.set('channel', String(cam));

    if (cam == null) {
      tile.intent?.abort();
      stopPipeline(tile);
      tile.mode = 'paused';
      tile.rec = null;
      tile.pausedAt = wall;
      setStreamStatus(tile, 'idle', t('tile.empty'));
    } else if (shared) {
      clearTileVideo(tile);
      restoreTile(tile, shared);
    } else if (wasLive) {
      goLive(true, tile);
    } else {
      playAt(wall, { clearOldStream: true, tile });
    }
    if ((prev == null) !== (cam == null)) refreshAutoProfiles(tile);

    updateAllTileUi();
    updateModeUi(activeTile());
    if (tile === activeTile()) {
      document.dispatchEvent(new CustomEvent('microvms:channel', { detail: { channel: cam, previous: prev } }));
      state.recordings = [];
      state.unassignedRecordings = [];
      draw();
    }
    if (tile.visible) {
      refreshRecordings();
      refreshActiveRecording();   // every visible channel shows its own recording dot
    }
    keepSoleCameraSelected();
  }

  /** Legacy entry point: change the channel of the active tile. */
  function setChannel(cam) {
    setTileChannel(activeTile(), cam);
  }

  /**
   * Video channels (multi-sensor cameras, encoders, view areas, quad views).
   * Image.I<n> corresponds to camera=<n+1>.
   */
  async function loadChannels() {
    let count = 1;
    try {
      const p = await fetchParams('Properties.Image.NbrOfViews');
      count = parseInt(p['root.Properties.Image.NbrOfViews'] || p['Properties.Image.NbrOfViews'], 10) || 1;
    } catch (e) { /* single channel */ }

    const localChannels = [];
    let names = {};
    try { names = await fetchParams('Image'); } catch (e) { /* names optional */ }
    const get = (i, key) => names[`root.Image.I${i}.${key}`] ?? names[`Image.I${i}.${key}`];
    for (let i = 0; i < count; i++) {
      if ((get(i, 'Enabled') || 'yes').toLowerCase() === 'no') continue;
      const name = get(i, 'Name');
      localChannels.push({ camera: i + 1, name: name || t('channel.default', { n: i + 1 }) });
    }
    if (!localChannels.length) localChannels.push({ camera: 1, name: t('channel.default', { n: 1 }) });
    state.channelCount = Math.max(1, count);
    state.localChannels = localChannels;
    composeChannels();
    const saved = parseInt(store.get('channel'), 10);
    const wanted = state.channels.some((c) => c.camera === saved) ? saved : state.channels[0].camera;
    const target = state.tiles.find((tile) => tile.visible && tile.channel === wanted);
    if (target && !state.streaming) setActiveTile(target);
    syncLayoutControls();
    // External cameras answer when they can; nothing here waits for them.
    for (const src of state.sources) loadSourceDetails(src);
  }

  /**
   * The channel list from what is known right now: the local channels plus, for every
   * source, the details it reported last (this session or an earlier one), else the
   * channel count stored in the hub. An offline source stays selectable.
   */
  function composeChannels() {
    const channels = (state.localChannels || []).map((c) => ({ ...c, source: 'local' }));
    const infos = new Map(channels.map((c) => [c.camera, { source: 'local', camera: c.camera, name: c.name, sourceName: '' }]));
    state.sourceChannels.set('local', state.channelCount);
    for (const src of state.sources) {
      const details = sourceDetails(src);
      const count = details.count || src.channels || 1;
      const cameras = details.cameras?.length ? details.cameras
        : Array.from({ length: count }, (_, i) => ({ camera: i + 1, name: '' }));
      for (const c of cameras) {
        const gid = channelId(src.id, c.camera);
        const name = c.name || t('channel.default', { n: c.camera });
        channels.push({ camera: gid, realCamera: c.camera, source: src.id, sourceName: src.name, name });
        infos.set(gid, { source: src.id, camera: c.camera, name, sourceName: src.name });
      }
      state.sourceChannels.set(src.id, count);
      state.sourceProfiles.set(src.id, details.profiles || []);
      state.sourceLadders.set(src.id, details.ladder || []);
    }
    state.channels = channels;
    state.channelInfoById = infos;
    if (state.streaming) keepStreams(applyLayout); else applyLayout();
  }

  // Kept over a reload, so an external tile starts with the right size at once.
  const sourceDetailsById = new Map();
  function sourceDetails(src) {
    if (!sourceDetailsById.has(src.id)) {
      let known = {};
      try { known = JSON.parse(store.get(`source.${src.id}`) || '{}') || {}; } catch (e) { /* start without */ }
      sourceDetailsById.set(src.id, known);
    }
    return sourceDetailsById.get(src.id);
  }

  /** Channels, stream profiles and resolutions of one source; parts that fail stay as known. */
  async function loadSourceDetails(src) {
    if (src.detailsLoading) return;
    src.detailsLoading = true;
    const known = sourceDetails(src);
    const next = { ...known };
    const part = async (load) => { try { await load(); return true; } catch (e) { return false; } };
    const background = { background: true };
    const results = await Promise.all([
      part(async () => {
        const p = await fetchParams('Properties.Image.NbrOfViews', src.id, background);
        const n = parseInt(p['root.Properties.Image.NbrOfViews'] || p['Properties.Image.NbrOfViews'], 10);
        if (n > 0) next.count = Math.min(SOURCE_MAX_CHANNELS_UI, n);
      }),
      part(async () => { next.names = await fetchParams('Image', src.id, background); }),
      part(async () => { next.profiles = await fetchStreamProfiles(src.id, background); }),
      part(async () => { next.ladder = await fetchLadder(src.id, background); }),
    ]);
    src.detailsLoading = false;
    src.detailsLoaded = results.every(Boolean);
    if (!state.sources.includes(src)) return;         // removed or reloaded meanwhile
    if (next.names) {
      const get = (i, key) => next.names[`root.Image.I${i}.${key}`] ?? next.names[`Image.I${i}.${key}`];
      next.cameras = Array.from({ length: next.count || src.channels || 1 }, (_, i) => i)
        .filter((i) => (get(i, 'Enabled') || 'yes').toLowerCase() !== 'no')
        .map((i) => ({ camera: i + 1, name: get(i, 'Name') || '' }));
      delete next.names;
    }
    const text = JSON.stringify(next);
    if (text === JSON.stringify(known)) return;
    sourceDetailsById.set(src.id, next);
    store.set(`source.${src.id}`, text);
    composeChannels();
    for (const tile of state.tiles) {
      if (tile.channel == null || sourceOfChannel(tile.channel) !== src.id) continue;
      const choice = tile.streamed;
      const preference = store.get(`stream.${tile.channel}`);
      if (preference && (next.profiles || []).some((p) => p.name === preference)) tile.profile = preference;
      renderTileMenu(tile);
      // Started before the camera's sizes were known: ask for the right one now.
      const now = tile.visible && tile.mode === 'live' && tile.pipeline && choice ? liveChoice(tile) : null;
      if (now && (now.res !== choice.res || now.profile !== choice.profile)) restartTileIfLive(tile);
    }
  }
  const SOURCE_MAX_CHANNELS_UI = 64;

  async function fetchStreamProfiles(source = 'local', opts = {}) {
    const text = await fetchText('/axis-cgi/streamprofile.cgi', {
      ...opts,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiVersion: '1.0', method: 'list', params: { streamProfileName: [] } }),
    }, source);
    const raw = JSON.parse(text).data?.streamProfile;
    return Array.isArray(raw) ? raw : [];
  }

  /** Profiles of the local camera; an external source brings its own (loadSourceDetails). */
  async function loadStreamProfiles() {
    try { state.streamProfiles = await fetchStreamProfiles(); } catch (e) { state.streamProfiles = []; }
    state.sourceProfiles.set('local', state.streamProfiles);
    for (const tile of state.tiles) {
      if (tile.pipeline) { renderTileMenu(tile); continue; }
      loadTilePreferences(tile);
      renderTileMenu(tile);
    }
  }

  function channelName(cam = state.channel) {
    const entry = state.channels.find((c) => c.camera === cam);
    const info = channelInfo(cam);
    const name = entry?.name || t('channel.default', { n: info.camera });
    return info.source && info.source !== 'local' ? `${sourceNameOf(info.source)} · ${name}` : name;
  }


  // ------------------------------------------------------------ VAPIX recordings

  function recordingType(el) {
    const type = (el.getAttribute('recordingtype') || '').trim().toLowerCase();
    if (type === 'continuous' || type === 'scheduled') return type;
    if (type === 'triggered' || type === 'event') return 'triggered';
    // A missing type with an explicit event trigger is not a continuous recording.
    // eventid alone is not evidence: continuous profiles may have arbitrary event IDs.
    const trigger = (el.getAttribute('eventtrigger') || '').trim();
    return !type && trigger && !/^(?:none|false|0)$/i.test(trigger) ? 'triggered' : 'other';
  }

  function parseRecordings(container) {
    return Array.from(container.getElementsByTagName('recording')).map((el) => {
      const video = el.getElementsByTagName('video')[0];
      const source = (el.getAttribute('source') || video?.getAttribute('source') || '').trim();
      const id = el.getAttribute('recordingid');
      const start = Date.parse(el.getAttribute('starttime'));
      const end = el.getAttribute('stoptime');
      const stop = end ? Date.parse(end) : null;
      const status = el.getAttribute('recordingstatus') || '';
      if (!id || !Number.isFinite(start) || (stop != null && (!Number.isFinite(stop) || stop < start))) {
        throw new Error(t('err.xml'));
      }
      return {
        id,
        disk: el.getAttribute('diskid'),
        start, stop, status, source,
        type: recordingType(el),
        hasAudio: Boolean(el.getElementsByTagName('audio')[0]),
      };
    });
  }

  const CATALOG_EVERY = 10 * MIN;       // recording source names hardly ever change
  const catalogAsked = new Map();       // source id -> time of the last answer or refusal

  /** Recording source names of the cameras in view (or of `sources`), rarely asked again. */
  async function loadRecordingSources(sources = [...new Set(timelineChannels().map(sourceOfChannel))]) {
    if (!access.archive) return;
    const due = sources.filter((source) => !(Date.now() - (catalogAsked.get(source) ?? -Infinity) < CATALOG_EVERY));
    await Promise.all(due.map(async (source) => {
      try {
        const doc = await fetchXml('/axis-cgi/record/list.cgi?listentity=source', { background: true }, source);
        catalogAsked.set(source, Date.now());
        const list = Array.from(xmlElement(doc, 'sources').getElementsByTagName('source'), (el) => el.textContent.trim());
        state.sourceCatalogs.set(source, list);
        if (source === 'local') state.sourceCatalog = list;
      } catch (e) {
        // Some cameras don't report source identifiers; an unreachable one may later.
        const unreachable = sourceResting(source) || ['AbortError', 'TimeoutError', 'TypeError'].includes(e.name);
        if (!unreachable) catalogAsked.set(source, Date.now());
      }
    }));
  }

  function selectChannel(rows, channel) {
    const info = channelInfo(channel);
    const count = sourceChannelCount(info.source);
    const catalog = sourceCatalogOf(info.source);
    const evidence = new Set([...catalog, ...rows.map((r) => r.source)]);
    const zero = evidence.has('0');
    const one = evidence.has(String(count));
    // A device that knows only one numbered source records just one channel: the first enabled one.
    const numbered = [...evidence].filter((s) => /^\d+$/.test(s));
    const sole = numbered.length === 1 && catalog.includes(numbered[0]) ? numbered[0] : null;
    const recs = [], unknown = [];
    for (const r of rows) {
      if (/^quad$/i.test(r.source)) continue; // not one of the numbered channels
      if (count <= 1) { recs.push(r); continue; }
      const n = /^\d+$/.test(r.source) ? Number(r.source) : NaN;
      const mapped = zero !== one ? n + (zero ? 1 : 0) : r.source === sole ? firstChannelOfSource(info.source) : NaN;
      if (mapped >= 1 && mapped <= count) {
        if (mapped === info.camera) recs.push(r);
      } else if (!Number.isFinite(n) || n > count || n === info.camera || n + 1 === info.camera) {
        unknown.push(r);
      }
    }
    return { recs, unknown };
  }

  async function listRecordings(from, to, { channel = state.channel, signal } = {}) {
    const source = sourceOfChannel(channel);
    await loadRecordingSources([source]);
    const { rows, complete } = await listRecordingRows(from, to, { signal, source });
    return { ...selectChannel(rows, channel), complete };
  }

  /** All recordings in a range, every source (paged); the channel split is selectChannel's job. */
  async function listRecordingRows(from, to, { signal, source = 'local', background = false } = {}) {
    if (to != null && to < from) return { rows: [], complete: true };
    const p = new URLSearchParams({ starttime: isoUtc(from), sortorder: 'ascending', maxnumberofresults: String(PAGE_SIZE) });
    if (to != null) p.set('stoptime', isoUtc(to));
    const seen = new Map();
    for (let page = 0; ; page++) {
      signal?.throwIfAborted();
      // Axis pages with the index of the first result; IDs deduplicate an overlapping boundary.
      if (page) p.set('startatresultnumber', String(seen.size));
      const doc = await fetchXml(`/axis-cgi/record/list.cgi?${p}`, { signal, background }, source);
      const container = doc.getElementsByTagName('recordings')[0];
      const rows = parseRecordings(doc);
      const before = seen.size;
      for (const r of rows) seen.set(`${r.disk}/${r.id}`, r);
      const raw = container?.getAttribute('numberofrecordings');
      const reported = raw && /^\d+$/.test(raw) ? Number(raw) : null;
      // Only ask for another page when this one was full and the camera reports more.
      const more = rows.length >= PAGE_SIZE && (reported == null || seen.size < reported);
      if (!more) return { rows: [...seen.values()], complete: true };
      // A camera that ignores startatresultnumber must not blank the whole timeline.
      if (seen.size === before || page + 1 >= MAX_PAGES) return { rows: [...seen.values()], complete: false };
    }
  }

  async function findRecordingAtOrAfter(time, options, exclude) {
    const source = options.source || sourceOfChannel(options.channel);
    // The other tiles wait for this answer: do not sit out a timeout just seen.
    if (justFailed(source)) throw new Error(t('sources.offline'));
    const p = new URLSearchParams({ starttime: isoUtc(time), sortorder: 'ascending', maxnumberofresults: '200' });
    const doc = await fetchXml(`/axis-cgi/record/list.cgi?${p}`, { signal: options.signal }, source);
    const different = (r) => !exclude || r.id !== exclude.id || r.disk !== exclude.disk;
    const overlaps = (r) => different(r) && r.start <= time && time < recStop(r);
    const { recs, unknown } = selectChannel(parseRecordings(doc), options.channel);
    const containing = recs.filter(overlaps);
    const choices = unknown.filter(overlaps);
    if (options.preferUnassigned && choices.length) return { choices };
    if (containing.length) return { rec: containing.find((r) => r.type === 'continuous') || containing[0] };
    if (choices.length) return { choices };
    const later = (r) => different(r) && r.start > time && r.start <= nowCamera() && recStop(r) > r.start;
    const next = recs.find(later);
    const earlier = unknown.filter((r) => later(r) && (!next || r.start <= next.start));
    return earlier.length ? { choices: earlier } : { rec: next };
  }

  // ---- Previous / next clip ---------------------------------------------------
  // Clips are the recordings of the visible channels (events and continuous parts)
  // as the camera lists them, not only the part the timeline shows.

  const CLIP_RESTART = 3000;    // more than 3 s into a clip: "previous" goes to its start

  async function clipRecordings(params, signal) {
    const channels = [...new Set(visibleTiles().map((tile) => tile.channel))];
    const sources = [...new Set(channels.map(sourceOfChannel))];
    const rowsBySource = new Map();
    await Promise.all(sources.map(async (source) => {
      const doc = await fetchXml(`/axis-cgi/record/list.cgi?${new URLSearchParams(params)}`, { signal }, source);
      rowsBySource.set(source, parseRecordings(doc));
    }));
    return channels.flatMap((channel) => selectChannel(rowsBySource.get(sourceOfChannel(channel)) || [], channel).recs);
  }

  /** Start of the next clip after `time`, or of the clip `time` is in / the one before it. */
  async function clipTarget(direction, time, signal) {
    if (direction > 0) {
      const recs = await clipRecordings({ starttime: isoUtc(time), sortorder: 'ascending', maxnumberofresults: '200' }, signal);
      const starts = recs.map((r) => r.start).filter((start) => start > time + 1000 && start <= nowCamera());
      return starts.length ? Math.min(...starts) : null;
    }
    const recs = await clipRecordings({
      starttime: isoUtc(time - 7 * DAY), stoptime: isoUtc(time), sortorder: 'descending', maxnumberofresults: '200',
    }, signal);
    const starts = recs.map((r) => r.start).filter((start) => start < time - CLIP_RESTART);
    return starts.length ? Math.max(...starts) : null;
  }

  let clipAbort = null;
  async function stepClip(direction) {
    const tiles = visibleTiles();
    if (!tiles.length) return;
    const time = sharedClockTime(tiles);
    clipAbort?.abort();
    const abort = new AbortController();
    clipAbort = abort;
    try {
      const target = await clipTarget(direction, time, abort.signal);
      if (abort.signal.aborted) return;
      if (target == null) { toast(t(direction > 0 ? 'clip.noNext' : 'clip.noPrev')); return; }
      // Keep the zoom, but bring the clip into view.
      if (target < state.viewStart || target >= state.viewEnd) {
        const span = state.viewEnd - state.viewStart;
        setView(target - span / 2, target + span / 2);
      }
      playAtAll(target);
    } catch (e) {
      if (!abort.signal.aborted) toast(t('toast.recListFailed', { msg: e.message }), true);
    }
  }

  // ------------------------------------------------------------ Pipeline

  function newPlaybackIntent(tile = activeTile()) {
    tile.intent?.abort();
    tile.intent = new AbortController();
    tile.pendingSeek = null;
    tile.manualRecording = null;
    tile.waitingFor = null;
    if (tile.sourceChoices) {
      tile.sourceChoices = null;
      if (tile === activeTile()) renderSourceChoices();
    }
    return tile.intent;
  }

  /** The source list belongs to one tile; the sidebar card shows the active tile's list. */
  function renderSourceChoices() {
    const tile = activeTile();
    const list = $('sourceChoiceList');
    list.replaceChildren();
    const offer = tile.sourceChoices;
    $('sourceChoices').classList.toggle('hidden', !offer);
    if (!offer) return;
    const { intent, time, choices } = offer;
    for (const [i, rec] of choices.slice(0, 12).entries()) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = t('video.sourceChoice', {
        n: i + 1, when: fmtDateTime(rec.start), source: rec.source || t('video.sourceMissing'),
      });
      button.addEventListener('click', () => {
        if (!isCurrentIntent(intent, tile)) return;
        newPlaybackIntent(tile);
        tile.manualRecording = rec;
        startRecording(tile, rec, Math.max(rec.start, time));
      });
      list.appendChild(button);
    }
    const hint = t(choices.length > 12 ? 'video.sourceLimited' : 'video.sourceHint');
    $('sourceChoiceHint').textContent = state.layoutSize > 1 ? `${channelName(tile.channel)}: ${hint}` : hint;
  }

  const isCurrentIntent = (intent, tile = activeTile()) =>
    tile.intent === intent && !intent.signal.aborted;

  function stopPipeline(tile = activeTile()) {
    tile.generation++;
    clearTimeout(tile.streamTimer);
    tile.streamTimer = null;
    if (tile.pipeline) {
      try { tile.pipeline.close(); } catch (e) { /* ignore */ }
      tile.pipeline = null;
    }
    if (tile.g711) {
      try { tile.g711.disconnect(); } catch (e) { /* ignore */ }
      tile.g711 = null;
    }
  }

  function setStreamStatus(tile, status, msg = '') {
    tile.streamStatus = status;
    videoMsg(tile, tile.pendingSeek == null ? msg : t('video.seeking'));
    updateModeUi(tile);
  }

  /** RFC 2326 absolute time, e.g. 20261127T101500.250Z */
  // Whole seconds only ("20261128T153705Z"): a fraction may be ignored by the camera,
  // which then plays from the start of the clip.
  const rtspClock = (ms) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');

  /** "20261128T153705Z" or "20261128T153705.250Z" -> ms, else null. */
  function parseRtspClock(text) {
    const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\.\d+)?Z$/.exec(String(text || '').trim());
    if (!m) return null;
    return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) + Math.round(Number(m[7] || 0) * 1000);
  }

  /**
   * Where the camera says a recording session starts (Range of the PLAY answer):
   * an absolute clock time, or an npt offset from the start of the recording.
   */
  function cameraPlayStart(range, rec) {
    const first = Array.isArray(range) ? range[0] : null;
    const clock = parseRtspClock(first);
    if (clock != null) return clock;
    const npt = Number(first);
    return rec && first !== '' && first != null && Number.isFinite(npt) ? rec.start + npt * 1000 : null;
  }

  /**
   * Axis plays recordings from an absolute time (Range: clock=…); the stream
   * library only sends a relative npt offset, which the camera ignores for
   * recordings, so playback started at the beginning of the clip. Rewrite the
   * PLAY request of this one session (the library is vendored and pinned).
   */
  function seekByClock(rtsp, startMs) {
    const enqueue = typeof rtsp?._enqueue === 'function' ? rtsp._enqueue.bind(rtsp) : null;
    if (!enqueue) return;
    rtsp._enqueue = (command) => enqueue(command?.method === 'PLAY'
      ? { ...command, headers: { ...command.headers, Range: `clock=${rtspClock(startMs)}-` } }
      : command);
  }

  /**
   * iPhone Safari has no MediaSource, only ManagedMediaSource (iOS 17.1+). The vendored
   * stream library calls `new MediaSource`, so alias it once. ManagedMediaSource only
   * opens when remote playback (AirPlay) is off on the video element.
   */
  function mediaSourceAvailable() {
    if (!window.MediaSource && window.ManagedMediaSource) window.MediaSource = window.ManagedMediaSource;
    return Boolean(window.MediaSource);
  }

  /** The status line of a rejected RTSP response, e.g. "400 Bad Request". */
  function rtspReason(err) {
    const line = String(err?.message || err || '').split(/\r?\n/)[0].trim();
    return line.replace(/^RTSP\/\d\.\d\s+/, '') || (err?.code ? String(err.code) : '');
  }

  // ---- Recovery (ADR 0043) ------------------------------------------------------
  // A stream that fails or falls silent is asked for again, for as long as the tile
  // should show it: a control room has nobody to press "Live" after a network outage.

  const RETRY_FIRST_MS = 2000;
  const RETRY_MAX_MS = 60 * 1000;
  const RETRY_REJECTED_MS = 60 * 1000;  // the camera answered "no": do not hammer it
  const STABLE_MS = 30 * 1000;          // running this long forgets earlier failures
  const SILENT_MS = 8000;               // cameras send RTCP every few seconds even without motion
  const STALLED_MS = 15000;             // packets arrive, but the picture does not move
  const SILENT_TICKS = 3;               // a late timer (sleep, hidden tab) is not a dead stream

  /** 2, 4, 8 … 60 s with ±25 %, so that many tiles and browsers do not come back at once. */
  function retryDelay(retries, rejected = false) {
    const base = rejected ? RETRY_REJECTED_MS : Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** Math.min(retries, 10));
    return Math.round(base * (0.75 + Math.random() * 0.5));
  }

  function retryStream(tile, wall) {
    // Start over with the scheme that worked before, or with the default order.
    tile.wsScheme = null;
    tile.wsAlternativeTried = false;
    if (tile.mode === 'live') { goLive(false, tile); return; }
    const time = sharedClockRunning(tile) ? sharedClockTime(visibleTiles().filter((other) => other !== tile)) : wall;
    playAt(time, { tile, reuseManual: true });
  }

  function scheduleRetry(tile, wall, rejected) {
    const intent = tile.intent;
    const closedGen = tile.generation;
    const run = () => {
      if (tile.generation !== closedGen || !isCurrentIntent(intent, tile)) return;
      clearTimeout(tile.streamTimer);
      tile.retryNow = null;
      retryStream(tile, wall);
    };
    tile.streamTimer = setTimeout(run, retryDelay(tile.retries, rejected));
    tile.retryNow = rejected ? null : run;
    tile.retries++;
  }

  /** Back online or back in view: do not sit out the rest of a long wait. */
  function retryWaiting() {
    for (const tile of visibleTiles()) if (!tile.pipeline) tile.retryNow?.();
  }

  const LAG_JUMP_S = 8;
  const LAG_CATCH_UP_S = 2.5;
  const LAG_DONE_S = 1;

  /** Seconds of video that are buffered ahead of the picture. */
  function bufferLag(video) {
    const b = video?.buffered;
    return b?.length ? b.end(b.length - 1) - (video.currentTime || 0) : 0;
  }

  /** Live view falls behind after every hiccup; nothing else ever brings it back. */
  function catchUpLive(tile) {
    const { video } = tile;
    const lag = bufferLag(video);
    if (lag > LAG_JUMP_S) {
      video.currentTime = video.buffered.end(video.buffered.length - 1) - 0.5;
      video.playbackRate = 1;
    } else if (lag > LAG_CATCH_UP_S) video.playbackRate = 1.1;
    else if (lag < LAG_DONE_S && video.playbackRate !== 1) video.playbackRate = 1;
  }

  /** 1 s tick: finds dead streams, forgets old failures and keeps live view live. */
  function superviseStreams(now = Date.now()) {
    const hidden = document.visibilityState === 'hidden';   // browsers may stop hidden pictures
    for (const tile of visibleTiles()) {
      if (!tile.pipeline || tile.streamStatus !== 'playing' || tile.pendingSeek != null || tile.lastData == null) continue;
      const ct = tile.video.currentTime || 0;
      if (hidden || tile.progress?.ct !== ct) tile.progress = { ct, at: now };
      // Recorded footage may arrive ahead of time: silence matters once it is used up.
      const silent = now - tile.lastData > SILENT_MS && (tile.mode === 'live' || bufferLag(tile.video) < 0.5);
      const stalled = now - tile.progress.at > STALLED_MS;
      tile.silentTicks = silent || stalled ? tile.silentTicks + 1 : 0;
      if (tile.silentTicks >= SILENT_TICKS) {
        const end = tile.rec?.stop;
        if (tile.mode === 'playback' && end != null && Math.abs(currentWall(tile) - end) < 5000) onRecordingEnded(tile);
        else tile.lose?.(silent ? 'silent' : 'stalled');
        continue;
      }
      if (now - (tile.playingSince ?? now) > STABLE_MS) tile.retries = 0;
      if (tile.mode === 'live' && !tile.video.paused) catchUpLive(tile);
    }
  }

  function startPipeline(tile, parameters, offsetSec, clockStart = null) {
    stopPipeline(tile);
    const gen = tile.generation;
    const video = tile.video;
    tile.syncWall = null;
    tile.baseCt = null;
    tile.lastFrame = null;
    tile.noRecording = false;
    tile.lastData = null;
    tile.silentTicks = 0;
    tile.progress = null;
    tile.playingSince = null;
    tile.wsOpened = false;
    video.playbackRate = 1;
    tile.el.classList.remove('no-recording');
    setStreamStatus(tile, 'connecting', t('video.connecting'));
    if (!MSL?.Html5VideoPipeline) { setStreamStatus(tile, 'error', t('video.libMissing')); return; }
    if (!mediaSourceAvailable()) { setStreamStatus(tile, 'error', t('video.noMse')); return; }
    if (window.ManagedMediaSource && window.MediaSource === window.ManagedMediaSource) video.disableRemotePlayback = true;
    const requestedAudio = parameters.includes('audio=1');
    const sourceInfo = channelInfo(tile.channel);
    const external = sourceById(sourceInfo.source);
    tile.streamSource = sourceInfo.source;
    const logStream = (event, detail = '') => {
      if (!external) return;
      if (event === 'stream-fail') {
        const now = Date.now();
        if (now - (tile.lastStreamLog || 0) < 1500) return;
        tile.lastStreamLog = now;
      }
      reportClientLog(external.id, event,
        `ch=${sourceInfo.camera} mode=${tile.mode} scheme=${tile.wsScheme || '-'} ${detail}`.trim());
    };
    const fail = (msg, { reconnect = false, rejected = false, reason = '', stage = '' } = {}) => {
      if (gen !== tile.generation) return;
      logStream(stage === 'close' ? 'stream-close' : 'stream-fail',
        `stage=${stage || '?'} msg=${msg}${reason ? ` reason=${reason}` : ''}${reconnect ? ' reconnect=1' : ''}`);
      const lastWall = currentWall(tile);
      const hadData = tile.lastData != null;
      const opened = tile.wsOpened;
      const known = external ? state.wsSchemes.get(external.id) : null;
      stopPipeline(tile);
      const isPlayback = tile.mode === 'playback';
      if (isPlayback) {
        // Keep the time on screen: nothing of the dead stream may define it any more.
        tile.startWall = lastWall;
        tile.syncWall = tile.baseCt = tile.cameraStart = null;
      }
      const waiting = tile.pendingSeek == null && (tile.mode === 'live' || isPlayback);
      if (reconnect && waiting) {
        setStreamStatus(tile, 'connecting', t('video.reconnect'));
        scheduleRetry(tile, lastWall, false);
      } else if (rejected && parameters.includes('audiocodec=aac') && !tile.audioAnyCodec && tile.pendingSeek == null) {
        // Intercoms often refuse AAC and only send their configured codec (G.711): ask for that.
        tile.audioAnyCodec = true;
        if (tile.mode === 'live') goLive(false, tile);
        else if (tile.mode === 'playback') playAt(lastWall, { tile, reuseManual: true });
      } else if (rejected && requestedAudio && !tile.audioFailed && tile.pendingSeek == null) {
        // Only an RTSP rejection can be caused by audio (e.g. unsupported AAC); a timeout
        // or a broken connection is not. Retry once without audio for this session; the
        // saved preference stays, so the next visit tries audio again.
        tile.audioFailed = true;
        tile.audio = false;
        tile.muteUntilPlaying = false;
        applyTileMuted(tile);
        updateTileAudio(tile);
        toast(t('tile.audio.failed', { reason: reason || '?' }), true);
        if (tile.mode === 'live') goLive(false, tile);
        else if (tile.mode === 'playback') playAt(lastWall, { tile, reuseManual: true });
      } else if (external && !opened && !known && !tile.wsAlternativeTried && tile.pendingSeek == null
        && (tile.wsScheme === 'ws' || (tile.wsScheme === 'wss'
             && !(typeof location !== 'undefined' && location.protocol === 'https:')))) {
        const alt = tile.wsScheme === 'ws' ? 'wss' : 'ws';
        tile.wsAlternativeTried = true;
        tile.wsScheme = alt;
        logStream('stream-retry', `alternate scheme=${alt}`);
        if (tile.mode === 'live') goLive(false, tile);
        else if (tile.mode === 'playback') playAt(lastWall, { tile, reuseManual: true });
      } else if (tile.mode === 'live' && tile.pendingSeek == null && !tile.autoFallback
        && (rejected || hadData) && isAutoStream(tile) && (ladderOf(tile).length || autoProfileName(sourceInfo.source))) {
        // Refused or not playable (not just unreachable): retry once with the camera default.
        tile.autoFallback = true;
        goLive(false, tile);
      } else {
        setStreamStatus(tile, 'error', msg);
        // A camera that switched to HTTPS only: forget the scheme that used to work.
        if (known && !opened && tile.retries >= 2) state.wsSchemes.delete(external.id);
        // No rights will still be no rights in a minute.
        if (waiting && !/^40[13]\b/.test(reason)) scheduleRetry(tile, lastWall, rejected);
      }
    };
    tile.lose = (stage) => fail(t('video.disconnected'), { reconnect: true, stage });
    // Media streams stay direct: local camera on the same origin, external
    // cameras from the browser straight to the camera (ADR 0038). The hub only
    // issues the short-lived rtspwssession token.
    let wsOpts = {};
    let rtspOpts = { parameters };
    if (external) {
      try {
        const base = new URL(external.url);
        const pageIsHttp = typeof location !== 'undefined' && location.protocol === 'http:';
        const defaultScheme = base.protocol === 'https:' ? 'wss' : 'ws';
        if (!tile.wsScheme) {
          // What worked before; else a plain page avoids a self-signed remote certificate.
          tile.wsScheme = state.wsSchemes.get(external.id) || ((pageIsHttp && defaultScheme === 'wss') ? 'ws' : defaultScheme);
        }
        if (!pageIsHttp && tile.wsScheme === 'ws') tile.wsScheme = 'wss';   // mixed content would block ws
        const scheme = tile.wsScheme;
        wsOpts = {
          uri: `${scheme}://${base.host}/rtsp-over-websocket`,
          tokenUri: `/local/microvms/stream-token.cgi?source=${encodeURIComponent(external.id)}`,
          protocol: 'binary',
          timeout: 10007,
        };
        rtspOpts = { parameters, hostname: base.host };
        logStream('stream-start', `uri=${scheme}://${base.host}/rtsp-over-websocket rtsp=${parameters.join('&')}`);
      } catch (e) {
        logStream('stream-config-error', String(e?.message || e));
      }
    }
    tile.loggedPlaying = false;
    let pipeline;
    try {
      pipeline = new MSL.Html5VideoPipeline({
        ws: wsOpts,
        rtsp: rtspOpts,
        mediaElement: video,
      });
      tile.pipeline = pipeline;
      tile.streamInfo = null;
      if (MSL.Tube?.fromHandlers && pipeline.insertAfter) {
        pipeline.insertAfter(pipeline.rtsp, MSL.Tube.fromHandlers(streamTap(tile, gen, requestedAudio), null));
      }
      if (clockStart != null) seekByClock(pipeline.rtsp, clockStart);
    } catch (err) {
      fail(t('video.connectFailed', { msg: err.message }), { stage: 'init' });
      return;
    }
    tile.streamTimer = setTimeout(() => {
      if (video.readyState >= 2 && !video.paused) { onTilePlaying(tile); return; }
      fail(t('video.timeout'), { stage: 'timeout' });
    }, 15000);

    pipeline.onSync = (ntp) => { if (gen === tile.generation) tile.syncWall = ntp; };
    tile.cameraStart = null;
    pipeline.rtsp.onPlay = (range) => {
      if (gen !== tile.generation || !tile.rec) return;
      tile.cameraStart = cameraPlayStart(range, tile.rec);
      if (tile.cameraStart != null && Math.abs(tile.cameraStart - tile.startWall) > 1500) {
        console.info('Micro VMS: camera starts playback elsewhere than requested', {
          requested: new Date(tile.startWall).toISOString(), camera: new Date(tile.cameraStart).toISOString(), range,
        });
      }
    };
    const closed = () => {
      if (gen !== tile.generation) return;
      if (tile.mode === 'playback' && tile.pendingSeek == null && tile.rec?.stop != null && Math.abs(currentWall(tile) - tile.rec.stop) < 2000) {
        onRecordingEnded(tile);
      } else {
        fail(t('video.disconnected'), { reconnect: true, stage: 'close' });
      }
    };
    pipeline.onServerClose = closed;
    pipeline.rtsp.onError = (err) => {
      const reason = rtspReason(err);
      if (requestedAudio) console.warn('Micro VMS: RTSP rejected a request with audio', parameters, err?.message || err);
      fail(t('video.rtspError', { msg: reason || err?.message || err }), { rejected: true, reason, stage: 'rtsp' });
    };
    pipeline.rtsp.onRtcp = (rtcp) => {
      if (gen !== tile.generation) return;
      if (MSL.isRtcpBye(rtcp) && tile.mode === 'playback') onRecordingEnded(tile);
    };

    pipeline.ready
      .then(() => {
        if (gen !== tile.generation) {
          try { pipeline.close(); } catch (e) { /* ignore */ }
          return;
        }
        tile.wsOpened = true;
        // The library reports only an orderly close (1001); a lost connection just ends.
        pipeline._src?.incoming?.once?.('end', closed);
        logStream('stream-ws-open', 'websocket open');
        pipeline.rtsp.play(offsetSec || 0);
        return video.play().catch((err) => {
          // The library sets video.src only with the first media data, which aborts this
          // early play() (Safari reports it, Chrome mostly not). Start again once playable.
          if (err?.name !== 'AbortError') throw err;
          video.addEventListener('canplay', () => {
            if (gen === tile.generation) video.play().catch(() => { /* the timeout reports it */ });
          }, { once: true });
        });
      })
      .catch((err) => {
        fail(t('video.connectFailed', { msg: err?.message || t('video.wsError') }), { stage: 'ready' });
      });
  }

  /** A recording without an audio track is requested without audio. */
  const audioParams = (tile, rec = null) => (audioEnabled(tile) && rec?.hasAudio !== false
    ? ['audio=1', ...(tile.audioAnyCodec ? [] : ['audiocodec=aac'])] : ['audio=0']);

  function liveParameters(tile = activeTile()) {
    const info = channelInfo(tile.channel);
    const params = [`camera=${info.camera}`];
    const choice = liveChoice(tile);
    tile.streamed = choice;
    // Profile first, explicit values after it override it ("last value wins")
    if (choice.profile) params.push(`streamprofile=${encodeURIComponent(choice.profile)}`);
    params.push('videocodec=h264', ...audioParams(tile));
    if (choice.res) params.push(`resolution=${choice.res}`);
    return params;
  }

  /** `fresh`: asked for by the user or the app, not a retry after a failure. */
  function goLive(fresh = true, tile = activeTile()) {
    if (tile.channel == null) {
      stopPipeline(tile);
      tile.mode = 'paused';
      tile.rec = null;
      tile.noRecording = false;
      tile.el.classList.remove('no-recording');
      setStreamStatus(tile, 'idle', t('tile.empty'));
      return;
    }
    newPlaybackIntent(tile);
    if (fresh) forgetFailures(tile);
    tile.mode = 'live';
    tile.rec = null;
    tile.pausedAt = null;
    startPipeline(tile, liveParameters(tile), 0);
  }

  function footageAt(channel, time) {
    const data = state.recordingsByChannel.get(channel);
    if (!data || !data.complete) return null;
    if (time < state.viewStart || time >= state.viewEnd) return null;
    return data.recs.some((rec) => rec.start <= time && time < recStop(rec));
  }

  function markNoRecording(tile, on) {
    tile.noRecording = on;
    tile.el.classList.toggle('no-recording', on);
    if (on) videoMsg(tile, t('video.noRecording'));
  }

  function holdAt(tile, time, msg, { checkFootage = true } = {}) {
    stopPipeline(tile);
    tile.mode = 'paused';
    tile.rec = null;
    tile.pausedAt = time;
    markNoRecording(tile, checkFootage && footageAt(tile.channel, time) === false);
    setStreamStatus(tile, 'idle', tile.noRecording ? t('video.noRecording') : msg);
  }

  /** A manual pause must not warn just because the local cache has a gap. */
  async function verifyPausedFootage(tile, time) {
    try {
      const result = await findRecordingAtOrAfter(time, { channel: tile.channel });
      if (tile.mode !== 'paused' || tile.pausedAt !== time) return;
      const has = Boolean(result.rec || result.choices?.length);
      markNoRecording(tile, !has);
      if (has) videoMsg(tile, '');
    } catch (e) { /* keep the held frame without a false warning */ }
  }

  function startRecording(tile, rec, time) {
    tile.mode = 'playback';
    tile.rec = rec;
    tile.startWall = time;
    tile.pausedAt = null;
    startPipeline(tile, [`recordingid=${encodeURIComponent(rec.id)}`, ...audioParams(tile, rec)],
      Math.max(0, (time - rec.start) / 1000), time);
  }

  function offerRecordings(tile, intent, time, choices) {
    holdAt(tile, time, t('video.chooseSource'), { checkFootage: false });
    tile.sourceChoices = { intent, time, choices };
    if (tile === activeTile()) renderSourceChoices();
  }

  async function playAt(time, { clearOldStream = false, reuseManual = false, preferUnassigned = false, tile = activeTile() } = {}) {
    if (!access.archive) return;
    if (!Number.isFinite(time)) return;
    const manual = reuseManual ? tile.manualRecording : null;
    if (manual && manual.start <= time && time < recStop(manual)) {
      newPlaybackIntent(tile);
      tile.manualRecording = manual;
      startRecording(tile, manual, time);
      return;
    }
    if (time >= nowCamera() - LIVE_THRESHOLD) { goLive(true, tile); return; }
    const intent = newPlaybackIntent(tile);
    const channel = tile.channel;
    if (clearOldStream) stopPipeline(tile);
    tile.pendingSeek = time;
    videoMsg(tile, t('video.seeking'));
    updateModeUi(tile);
    let result;
    try {
      result = await findRecordingAtOrAfter(time, { channel, signal: intent.signal, preferUnassigned });
    } catch (e) {
      if (!isCurrentIntent(intent, tile)) return;
      tile.pendingSeek = null;
      holdAt(tile, time, t('toast.recListFailed', { msg: e.message }));
      return;
    }
    if (!isCurrentIntent(intent, tile)) return;
    tile.pendingSeek = null;
    if (result.choices) { offerRecordings(tile, intent, time, result.choices); return; }
    const { rec } = result;
    if (!rec) {
      holdAt(tile, time, t('video.noRecording'), { checkFootage: false });
      markNoRecording(tile, true);
      videoMsg(tile, t('video.noRecording'));
      return;
    }
    startRecording(tile, rec, Math.max(time, rec.start));
  }

  async function onRecordingEnded(tile = activeTile()) {
    const intent = tile.intent;
    const rec = tile.rec;
    if (!rec || tile.mode !== 'playback' || tile.pendingSeek != null || tile.endingIntent === intent) return;
    const end = rec.stop ?? currentWall(tile);
    if (tile.manualRecording) { holdAt(tile, end, t('video.endOfRecording')); return; }
    tile.endingIntent = intent;
    const channel = tile.channel;
    try {
      const { rec: next, choices } = await findRecordingAtOrAfter(end, { channel, signal: intent.signal }, rec);
      if (!isCurrentIntent(intent, tile)) return;
      // In a multi-view the others keep the shared time: wait for the next recording
      // instead of jumping ahead of them.
      if (next && next.start > end + 2000 && sharedClockRunning(tile)) waitForFootage(tile, end, next);
      else if (next) startRecording(tile, next, Math.max(next.start, end));
      else if (choices) offerRecordings(tile, intent, end, choices);
      else holdAt(tile, end, t('video.endOfRecording'));
    } catch (e) {
      if (isCurrentIntent(intent, tile)) holdAt(tile, end, t('toast.recListFailed', { msg: e.message }));
    } finally {
      if (tile.endingIntent === intent) tile.endingIntent = null;
    }
  }

  /** Point in time currently shown (wall clock, ms). */
  function syncInRecording(tile) {
    const rec = tile.rec;
    if (!rec) return Math.abs(tile.syncWall - tile.startWall) < 5 * MIN;
    return tile.syncWall >= rec.start - MIN && tile.syncWall <= recStop(rec) + MIN;
  }

  function cameraStartInRecording(tile) {
    const rec = tile.rec;
    return !rec || (tile.cameraStart >= rec.start - MIN && tile.cameraStart <= recStop(rec) + MIN);
  }

  /**
   * Wall time of a media time. The mapping prefers the camera's PLAY answer,
   * then the stream's own clock, then the requested start.
   */
  function wallOfMedia(tile, ct = tile.video.currentTime || 0) {
    // 1. Where the camera says playback starts (Range of its PLAY answer): it starts
    //    at the key frame before the requested time, often seconds earlier.
    // 2. The stream's original (NTP) time of media time 0. On Axis recordings it was
    //    seen 10-30 s too early, so it only helps when the camera gave no answer.
    // 3. The requested time.
    if (tile.cameraStart != null && cameraStartInRecording(tile)) {
      return tile.cameraStart + (ct - (tile.baseCt ?? ct)) * 1000;
    }
    if (tile.syncWall != null && syncInRecording(tile)) return tile.syncWall + ct * 1000;
    if (tile.baseCt == null) return tile.startWall;
    return tile.startWall + (ct - tile.baseCt) * 1000;
  }

  function currentWall(tile = activeTile()) {
    if (tile.mode === 'live') return nowCamera();
    if (tile.mode === 'paused') return tile.pausedAt != null ? tile.pausedAt : nowCamera();
    return wallOfMedia(tile);
  }

  function applyStreamAspect(tile) {
    const { videoWidth: w, videoHeight: h } = tile.video;
    if (!w || !h) return;
    tile.el.style.setProperty?.('--ar', (w / h).toFixed(4));
  }

  function onTilePlaying(tile) {
    if (!tile.pipeline) return;
    clearTimeout(tile.streamTimer);
    tile.streamTimer = null;
    tile.muteUntilPlaying = false;
    applyTileMuted(tile);
    if (tile.baseCt == null) tile.baseCt = tile.video.currentTime || 0;
    tile.playingSince ??= Date.now();
    setStreamStatus(tile, 'playing');
    const external = tile.channel == null ? null : sourceById(sourceOfChannel(tile.channel));
    if (external && tile.wsScheme) state.wsSchemes.set(external.id, tile.wsScheme);
    if (!tile.loggedPlaying && tile.channel != null) {
      const info = channelInfo(tile.channel);
      const source = sourceById(info.source);
      if (source) {
        tile.loggedPlaying = true;
        reportClientLog(source.id, 'stream-playing',
          `ch=${info.camera} mode=${tile.mode} scheme=${tile.wsScheme || '-'} ${tile.video.videoWidth || 0}x${tile.video.videoHeight || 0}`);
      }
    }
  }

  /**
   * Jump back from the time currently on screen. From live view the target
   * must be clearly before "now", otherwise playAt() would just go live again.
   */
  function skipBack(seconds, tile = activeTile()) {
    const live = tile.mode === 'live' && tile.pendingSeek == null;
    const from = tile.pendingSeek ?? currentWall(tile);
    const target = from - seconds;
    playAt(live ? Math.min(target, nowCamera() - LIVE_THRESHOLD - 1000) : target,
      { reuseManual: true, tile });
  }

  function pauseTile(tile = activeTile()) {
    if (!tile.visible || tile.channel == null) return;
    if (tile.pendingSeek != null) {
      const time = tile.pendingSeek;
      newPlaybackIntent(tile);
      holdAt(tile, time, '', { checkFootage: false });
      verifyPausedFootage(tile, time);
      return;
    }
    if (tile.mode === 'paused') return;
    const time = currentWall(tile);
    const manual = tile.manualRecording;
    newPlaybackIntent(tile);
    tile.manualRecording = manual;
    tile.video.pause();
    captureTileFrame(tile);
    holdAt(tile, time, '', { checkFootage: false });
    verifyPausedFootage(tile, time);
  }

  function resumeTile(tile = activeTile()) {
    if (!tile.visible || tile.channel == null || tile.mode !== 'paused') return;
    if (tile.pausedAt != null) playAt(tile.pausedAt, { reuseManual: true, tile });
    else goLive(true, tile);
  }

  function togglePause(tile = activeTile()) {
    if (tile.mode === 'paused') resumeTile(tile);
    else pauseTile(tile);
  }

  function goLiveAll() {
    for (const tile of visibleTiles()) goLive(true, tile);
  }

  function playAtAll(time) {
    if (!Number.isFinite(time)) return;
    seekTogether(visibleTiles(), time);
  }

  /**
   * One shared wall clock (ADR 0006): every tile looks up its own footage, but
   * the clock jumps to the EARLIEST footage of any tile. Tiles without footage
   * at that moment hold and start by themselves when the clock reaches their
   * next recording (followSharedClock).
   */
  async function seekTogether(tiles, time) {
    if (tiles.length <= 1 || time >= nowCamera() - LIVE_THRESHOLD) {
      tiles.forEach((tile) => playAt(time, { tile }));
      return;
    }
    const intents = tiles.map((tile) => {
      const intent = newPlaybackIntent(tile);
      tile.pendingSeek = time;
      videoMsg(tile, t('video.seeking'));
      updateModeUi(tile);
      return intent;
    });
    const results = await Promise.all(tiles.map((tile, i) => findRecordingAtOrAfter(time, {
      channel: tile.channel, signal: intents[i].signal,
    }).catch((error) => ({ error }))));
    const current = tiles.filter((tile, i) => isCurrentIntent(intents[i], tile));
    if (!current.length) return;

    const starts = results.map((r, i) => (r.rec && current.includes(tiles[i]) ? Math.max(time, r.rec.start) : null))
      .filter((start) => start != null);
    const target = starts.length ? Math.min(...starts) : time;

    tiles.forEach((tile, i) => {
      if (!current.includes(tile)) return;
      const { rec, choices, error } = results[i];
      tile.pendingSeek = null;
      if (error) holdAt(tile, time, t('toast.recListFailed', { msg: error.message }));
      else if (choices) offerRecordings(tile, intents[i], time, choices);
      else if (rec && rec.start <= target && target < recStop(rec)) startRecording(tile, rec, target);
      else waitForFootage(tile, target, rec);
    });
  }

  /** Hold a tile without footage; it starts when the shared clock reaches `next`. */
  function waitForFootage(tile, time, next) {
    holdAt(tile, time, t('video.noRecording'), { checkFootage: false });
    markNoRecording(tile, true);
    videoMsg(tile, t('video.noRecording'));
    tile.waitingFor = next && next.start > time ? next : null;
  }

  /** Called by the clock tick: start waiting tiles once the shared clock reaches their footage. */
  function followSharedClock() {
    const waiting = visibleTiles().filter((tile) => tile.waitingFor && tile.mode === 'paused');
    if (!waiting.length) return;
    const leader = visibleTiles().find((tile) => tile.mode === 'playback'
      && tile.streamStatus === 'playing' && tile.pendingSeek == null);
    if (!leader) return;
    const clock = currentWall(leader);
    for (const tile of waiting) {
      const rec = tile.waitingFor;
      if (clock < rec.start) continue;
      newPlaybackIntent(tile);
      if (clock < recStop(rec)) startRecording(tile, rec, clock);
      else playAt(clock, { tile });       // passed it already: look up again
    }
  }

  /** Another tile is playing recorded footage, so this one must not run ahead alone. */
  const sharedClockRunning = (tile) => visibleTiles().some((other) => other !== tile
    && other.mode === 'playback' && other.streamStatus === 'playing');

  /** Time of the shared clock: a tile that shows footage, not one that waits for it. */
  function sharedClockTime(tiles = visibleTiles()) {
    const leader = tiles.find((tile) => !tile.waitingFor && tile.mode === 'playback')
      || tiles.find((tile) => !tile.waitingFor) || activeTile();
    return leader.pendingSeek ?? currentWall(leader);
  }

  /** Several tiles on recorded footage (none live, none on a manual pick) step together. */
  function stepsTogether(tiles) {
    return tiles.length > 1 && tiles.every((tile) => !tile.manualRecording
      && !(tile.mode === 'live' && tile.pendingSeek == null));
  }

  function skipBackAll(seconds) {
    const tiles = visibleTiles();
    if (stepsTogether(tiles)) { playAtAll(sharedClockTime(tiles) - seconds); return; }
    for (const tile of tiles) skipBack(seconds, tile);
  }

  const FRAME_FALLBACK = 25;      // fps when the stream never reported its rate

  /** The stream's frame rate, remembered so a paused tile can still step one frame. */
  function rememberFrameRate(tile) {
    const info = tile?.streamInfo;
    const fps = info && info.videoTrack >= 0 ? trackValue(tile.pipeline?.framerate, info.videoTrack) : 0;
    if (fps > 0) tile.fps = fps;
  }

  /** Length of one frame of the active tile in milliseconds. */
  function frameMs(tile = activeTile()) {
    rememberFrameRate(tile);
    const fps = Math.max(1, Math.min(60, Number(tile?.fps) || FRAME_FALLBACK));
    return 1000 / fps;
  }

  /** Is that media time still in the buffered stream the picture came from? */
  function bufferedFrame(video, time) {
    const b = video?.buffered;
    if (!b || !b.length) return true;          // no ranges reported: try the seek
    for (let i = 0; i < b.length; i += 1) {
      if (time >= b.start(i) && time < b.end(i)) return true;
    }
    return false;
  }

  /**
   * One frame is a step in the paused picture, not a new camera seek: the
   * archive asks for whole seconds only, and a sub-second clock would make the
   * camera start at the clip. The buffered stream still holds the neighbouring
   * frames after a pause, so the step stays local and instant.
   */
  function stepFrame(direction) {
    const tiles = visibleTiles();
    if (!tiles.length || sharedTime().live) return;
    const ms = frameMs(activeTile());
    // A step means looking at a still picture: pause where the picture is.
    if (!sharedTime().paused) tiles.forEach((tile) => pauseTile(tile));
    for (const tile of tiles) {
      if (tile.mode !== 'paused') continue;
      const video = tile.video;
      const from = video.currentTime || 0;
      const next = Math.max(0, from + direction * ms / 1000);
      if (next === from || !bufferedFrame(video, next)) continue;
      video.currentTime = next;
      tile.pausedAt = wallOfMedia(tile, video.currentTime || next);
      // The snapshot should show the frame once the browser has presented it.
      if (typeof video.requestVideoFrameCallback === 'function') {
        video.requestVideoFrameCallback(() => captureTileFrame(tile));
      } else {
        captureTileFrame(tile);
      }
    }
    updateModeUi(activeTile());
  }

  function skipForwardAll(seconds) {
    const tiles = visibleTiles();
    if (stepsTogether(tiles)) { playAtAll(sharedClockTime(tiles) + seconds); return; }
    for (const tile of tiles) {
      // Live is already "now": skipping forward would only reconnect the stream.
      if (tile.mode === 'live' && tile.pendingSeek == null) continue;
      playAt((tile.pendingSeek ?? currentWall(tile)) + seconds, { reuseManual: true, tile });
    }
  }

  /** Mode and time that a group of tiles shares. */
  function sharedTimeOf(tiles) {
    const all = (fn) => tiles.length > 0 && tiles.every((t) => t.pendingSeek == null && fn(t));
    return { live: all((t) => t.mode === 'live'), paused: all((t) => t.mode === 'paused'), time: sharedClockTime(tiles) };
  }

  /** Shared time state of the visible tiles, kept across layout changes and zoom. */
  function sharedTime(tile = activeTile()) {
    const tiles = visibleTiles();
    const all = (fn) => tiles.length > 0 && tiles.every((t) => t.pendingSeek == null && fn(t));
    return {
      live: all((t) => t.mode === 'live'),
      paused: all((t) => t.mode === 'paused'),
      time: tile.waitingFor ? sharedClockTime(tiles) : (tile.pendingSeek ?? currentWall(tile)),
    };
  }

  function holdAllAt(time) {
    for (const tile of visibleTiles()) {
      newPlaybackIntent(tile);
      holdAt(tile, time, '', { checkFootage: false });
      verifyPausedFootage(tile, time);
    }
  }

  /** One tile joins the shared time (phone pager, back from the phone layout). */
  function restoreTile(tile, shared) {
    if (shared.live) goLive(true, tile);
    else if (shared.paused && Number.isFinite(shared.time)) {
      newPlaybackIntent(tile);
      holdAt(tile, shared.time, '', { checkFootage: false });
      verifyPausedFootage(tile, shared.time);
    } else if (Number.isFinite(shared.time)) playAt(shared.time, { tile });
  }

  function restoreSharedTime(shared) {
    if (shared.live) goLiveAll();
    else if (shared.paused && Number.isFinite(shared.time)) holdAllAt(shared.time);
    else if (Number.isFinite(shared.time)) playAtAll(shared.time);
  }

  /** A tile that now shows another channel must not keep the old channel's picture. */
  function clearTileVideo(tile) {
    stopPipeline(tile);
    tile.lastFrame = null;
    tile.video.removeAttribute?.('src');
    tile.video.load?.();
  }

  function togglePauseAll() {
    const tiles = visibleTiles();
    if (!tiles.length) return;
    if (tiles.every((tile) => tile.mode === 'paused' && tile.pendingSeek == null)) {
      const at = tiles[0].pausedAt;
      const together = tiles.length > 1 && at != null
        && tiles.every((tile) => tile.pausedAt === at && !tile.manualRecording);
      if (together) playAtAll(at);       // resume on the shared clock
      else tiles.forEach((tile) => resumeTile(tile));
    } else {
      const clock = sharedClockTime(tiles);
      tiles.forEach((tile) => pauseTile(tile));
      // A tile waiting for footage pauses at the shared time, not at its old hold time.
      for (const tile of tiles) {
        if (!tile.waitingFor) continue;
        tile.waitingFor = null;
        tile.pausedAt = clock;
      }
    }
  }

  function retryPlaybackAll() {
    for (const tile of visibleTiles()) {
      if (tile.mode === 'playback' && tile.streamStatus === 'error' && tile.pendingSeek == null) {
        playAt(currentWall(tile), { reuseManual: true, tile });
      }
    }
  }

  function updateTileLabel(tile) {
    const empty = tile.channel == null;
    tile.el.classList.toggle('empty', empty);
    $(tileId(tile, 'tileName')).textContent = empty ? t('tile.empty') : channelName(tile.channel);
    const cta = $(tileId(tile, 'tileEmptyCta'));
    if (cta) cta.classList.toggle('hidden', !empty);
  }

  function updateTileBadge(tile) {
    const badge = $(tileId(tile, 'modeBadge'));
    let key;
    if (tile.channel == null) {
      key = 'empty';
    } else {
      const seeking = tile.pendingSeek != null;
      const live = tile.mode === 'live' && !seeking;
      const playing = tile.streamStatus === 'playing';
      const paused = tile.mode === 'paused' && !seeking;
      key = seeking ? 'seeking' : paused ? 'paused' : !playing ? tile.streamStatus : tile.mode;
    }
    badge.className = `badge ${key}`;
    badge.textContent = t(`badge.${key}`);
    tile.el.setAttribute('data-state', key);
    tile.el.classList.toggle('recording', key === 'live' && state.recordingNow.get(tile.channel) === true);
    $(tileId(tile, 'tileSnapshot')).disabled = !canSnapshot(tile);
    updateTileAudio(tile);   // a silent clip hides the sound button
  }

  /** A picture to save: running live/playback video or a held frame. */
  function canSnapshot(tile) {
    const playing = tile.streamStatus === 'playing' && tile.pendingSeek == null;
    return tile.channel != null
      && ((playing && (tile.mode === 'live' || tile.mode === 'playback')) || tile.lastFrame != null);
  }

  let audioUnlocked = false;
  const AAC_MIME = 'audio/mp4; codecs="mp4a.40.2"';

  function audioSupported() {
    const source = window.MediaSource || window.ManagedMediaSource;   // iPhone: managed only
    return !source?.isTypeSupported || source.isTypeSupported(AAC_MIME);
  }

  const audioEnabled = (tile) => tile.audio && !tile.audioFailed && audioSupported();

  function applyTileMuted(tile) {
    tile.video.muted = !audioEnabled(tile) || !audioUnlocked || tile.muteUntilPlaying;
  }

  /**
   * Sound is offered only where there can be sound: the camera reports audio (or a
   * recording of the channel has a sound track), the browser can play it, and the clip
   * on screen is not silent.
   */
  function audioAvailable(tile) {
    if (tile.channel == null || !audioSupported()) return false;
    if (tile.mode === 'playback' && tile.rec?.hasAudio === false) return false;
    const info = channelInfo(tile.channel);
    if (info.source !== 'local') {
      const capacities = sourceById(info.source)?.capabilities || 0;
      if (capacities & CAP_AUDIO) return true;
    } else if (state.cameraAudio === true) return true;
    return Boolean(state.recordingsByChannel.get(tile.channel)?.recs?.some((rec) => rec.hasAudio));
  }

  async function loadAudioSupport() {
    try {
      const p = await fetchParams('Properties.Audio');
      const value = p['root.Properties.Audio.Audio'] ?? p['Properties.Audio.Audio'];
      state.cameraAudio = value == null ? null : /^yes$/i.test(value);
    } catch (e) { state.cameraAudio = null; }
    state.tiles.forEach(updateTileAudio);
  }

  function updateTileAudio(tile) {
    const btn = $(tileId(tile, 'tileAudio'));
    const use = $(tileId(tile, 'tileAudioIcon'));
    const on = audioEnabled(tile);
    btn.classList.toggle('hidden', !audioAvailable(tile));
    btn.classList.toggle('audio-on', on);
    btn.setAttribute('aria-pressed', String(on));
    // The tooltip names what a click does.
    setTip(btn, t(on ? 'tile.audio.turnOff' : 'tile.audio.turnOn'));
    use.setAttribute('href', on ? '#ic-speaker' : '#ic-speaker-off');
  }

  // ---- G.711 (intercoms) -------------------------------------------------------
  // MSE plays AAC only. Axis intercoms send G.711 (and refuse audiocodec=aac), so the
  // tile taps the RTP packets, decodes them here and plays them through Web Audio,
  // delayed by the video's buffer so that sound and picture stay together.

  const G711 = (() => {
    const ulaw = new Float32Array(256);
    const alaw = new Float32Array(256);
    for (let i = 0; i < 256; i++) {
      const u = ~i & 0xff;
      const t = (((u & 0x0f) << 3) + 0x84) << ((u & 0x70) >> 4);
      ulaw[i] = ((u & 0x80) ? 0x84 - t : t - 0x84) / 32768;
      const a = i ^ 0x55;
      const seg = (a & 0x70) >> 4;
      let v = (a & 0x0f) << 4;
      v = seg === 0 ? v + 8 : (v + 0x108) << (seg - 1);
      alaw[i] = ((a & 0x80) ? v : -v) / 32768;
    }
    return { PCMU: ulaw, PCMA: alaw };
  })();

  /** The payload of one RTP packet (CSRCs, header extension and padding removed). */
  function rtpPayload(buf) {
    if (!buf || buf.length < 12) return null;
    let start = 12 + (buf[0] & 0x0f) * 4;
    if (buf[0] & 0x10) {
      if (buf.length < start + 4) return null;
      start += 4 + ((buf[start + 2] << 8) | buf[start + 3]) * 4;
    }
    const end = (buf[0] & 0x20) ? buf.length - buf[buf.length - 1] : buf.length;
    return start < end ? buf.subarray(start, end) : null;
  }

  let audioCtx = null;
  /**
   * Created and resumed from a user gesture; null without Web Audio. On iPhone Web
   * Audio follows the ring/silent switch unless the page's audio session is "playback"
   * (the video element's own sound never did), and iOS only counts touchend/click
   * as a gesture, so every later gesture resumes a context that is not running.
   */
  function audioContext() {
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!audioCtx && Ctor) {
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* older Safari */ }
      audioCtx = new Ctor();
    }
    if (audioCtx && audioCtx.state !== 'running') audioCtx.resume().catch(() => { /* next gesture */ });
    return audioCtx;
  }

  /** A G.711 buffer; Safari versions that refuse 8 kHz buffers get a resampled one. */
  function pcmBuffer(ctx, payload, table, rate) {
    try {
      const buffer = ctx.createBuffer(1, payload.length, rate);
      const out = buffer.getChannelData(0);
      for (let i = 0; i < payload.length; i++) out[i] = table[payload[i]];
      return buffer;
    } catch (e) {
      const factor = ctx.sampleRate / rate;
      const buffer = ctx.createBuffer(1, Math.round(payload.length * factor), ctx.sampleRate);
      const out = buffer.getChannelData(0);
      for (let i = 0; i < out.length; i++) out[i] = table[payload[Math.min(payload.length - 1, Math.floor(i / factor))]];
      return buffer;
    }
  }

  const MSG_RTP = MSL?.MessageType?.RTP ?? 2;
  const MSG_RTCP = MSL?.MessageType?.RTCP ?? 3;
  const MSG_SDP = MSL?.MessageType?.SDP ?? 5;

  const H264_PROFILES = { 66: 'Baseline', 77: 'Main', 88: 'Extended', 100: 'High' };
  const AUDIO_NAMES = { 'MPEG4-GENERIC': 'AAC', PCMU: 'G.711 μ-law', PCMA: 'G.711 A-law' };
  const MUXED = new Set(['H264', 'MPEG4-GENERIC']);   // the tracks media-stream-library muxes, in SDP order

  /** Codec, profile and track layout of a stream, read from its SDP (for the info overlay). */
  function describeSdp(sdp) {
    const media = (sdp?.media || []).filter((m) => m.rtpmap);
    const muxed = media.filter((m) => MUXED.has(String(m.rtpmap.encodingName).toUpperCase()));
    const video = media.find((m) => m.type === 'video');
    const audio = media.find((m) => m.type === 'audio');
    let videoCodec = video ? String(video.rtpmap.encodingName).toUpperCase() : '';
    const pli = video?.fmtp?.parameters?.['profile-level-id'];
    if (videoCodec === 'H264') {
      videoCodec = 'H.264';
      if (/^[0-9a-f]{6}$/i.test(pli || '')) {
        const idc = parseInt(pli.slice(0, 2), 16);
        videoCodec += ` ${H264_PROFILES[idc] || idc} ${(parseInt(pli.slice(4, 6), 16) / 10).toFixed(1)}`;
      }
    }
    const audioName = audio ? String(audio.rtpmap.encodingName).toUpperCase() : '';
    const rate = Number(audio?.rtpmap?.clockrate) || 0;
    return {
      videoCodec,
      videoTrack: video ? muxed.indexOf(video) : -1,
      audioCodec: audioName ? `${AUDIO_NAMES[audioName] || audioName}${rate ? ` ${rate / 1000} kHz` : ''}` : '',
    };
  }

  /**
   * Watches one pipeline: reads the codecs from the SDP for the info overlay, plays
   * G.711 itself and reports audio codecs the browser cannot play at all.
   */
  function streamTap(tile, gen, withAudio) {
    let table = null;
    let payloadType = null;
    let rate = 8000;
    let next = 0;
    const handle = (msg) => {
      if (gen !== tile.generation) return;
      if (msg.type === MSG_RTP || msg.type === MSG_RTCP) tile.lastData = Date.now();
      if (msg.type === MSG_SDP) {
        tile.streamInfo = describeSdp(msg.sdp);
        if (!withAudio) return;
        const media = msg.sdp?.media?.find((m) => m.type === 'audio' && m.rtpmap);
        const codec = String(media?.rtpmap?.encodingName || '').toUpperCase();
        table = G711[codec] || null;
        payloadType = table ? media.rtpmap.payloadType : null;
        rate = Number(media?.rtpmap?.clockrate) || 8000;
        if (codec && codec !== 'MPEG4-GENERIC' && !table) audioCodecUnsupported(tile, codec);
        return;
      }
      if (msg.type !== MSG_RTP || !table || (msg.data[1] & 0x7f) !== payloadType) return;
      const video = tile.video;
      const ctx = audioCtx;
      if (video.muted || video.paused || !ctx) { next = 0; return; }
      if (ctx.state !== 'running') { next = 0; return; }   // resumed by the next gesture
      const payload = rtpPayload(msg.data);
      if (!payload) return;
      const buffer = pcmBuffer(ctx, payload, table, rate);
      if (!tile.g711) {
        tile.g711 = ctx.createGain();
        tile.g711.connect(ctx.destination);
      }
      // The packet arrives together with the newest buffered frame, which the video
      // shows (buffered end - currentTime) seconds later.
      const ranges = video.buffered;
      const lag = ranges?.length ? Math.max(0, ranges.end(ranges.length - 1) - video.currentTime) : 0;
      const target = ctx.currentTime + lag;
      if (!next || Math.abs(next - target) > 0.15) next = target;
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(tile.g711);
      source.start(next);
      next += buffer.duration;
    };
    // Runs inside the stream: an audio problem must never stop the picture.
    return (msg) => {
      try { handle(msg); } catch (err) { next = 0; console.warn('Micro VMS: G.711 audio', err); }
    };
  }

  function audioCodecUnsupported(tile, codec) {
    if (tile.audioFailed) return;
    tile.audioFailed = true;
    applyTileMuted(tile);
    updateTileAudio(tile);
    toast(t('tile.audio.codec', { codec }), true);
  }

  /** First user gesture: browsers allow unmuted playback from now on. */
  function unlockAudio() {
    if (audioUnlocked) return;
    audioUnlocked = true;
    if (state.tiles.some((tile) => tile.audio)) audioContext();
    state.tiles.forEach(applyTileMuted);
  }

  function setTileAudio(tile, on) {
    if (tile.channel == null) return;
    if (on && !audioSupported()) { toast(t('tile.audio.unavailable'), true); return; }
    audioUnlocked = true;
    if (on) audioContext();
    if (on) tile.audioFailed = false;
    tile.audio = on;
    tile.muteUntilPlaying = on;
    store.set(`audio.${tile.channel}`, on ? '1' : '0');
    applyTileMuted(tile);
    updateTileAudio(tile);
    if (!tile.visible) return;
    if (on && tile.mode === 'live' && tile.pendingSeek == null) goLive(true, tile);
    else if (on && tile.mode === 'playback') playAt(currentWall(tile), { reuseManual: true, tile });
  }

  function renderPager() {
    const visible = state.tiles.filter((tile) => tile.visible);
    $('tilePager').classList.toggle('hidden', visible.length < 2);
    const index = Math.max(0, visible.indexOf(activeTile()));
    $('pagerDots').textContent = `${index + 1} / ${Math.max(1, visible.length)}`;
  }

  function stepPager(delta) {
    const visible = state.tiles.filter((tile) => tile.visible);
    if (!visible.length) return;
    const index = Math.max(0, visible.indexOf(activeTile()));
    setActiveTile(visible[(index + delta + visible.length) % visible.length]);
  }

  function updateAllTileUi() {
    for (const tile of state.tiles) {
      updateTileLabel(tile);
      updateTileBadge(tile);
      updateTileAudio(tile);
    }
  }

  function setActiveTile(tile) {
    if (!tile || !tile.visible) return;
    const prevTile = activeTile();
    const prev = prevTile.channel;
    const changed = state.active !== tile.id || prev !== tile.channel;
    // Phone pager: the old tile stops, the new one starts at the shared time.
    const swap = onPhone() && prevTile !== tile;
    const shared = swap && prevTile.channel != null ? sharedTime(prevTile) : null;
    state.active = tile.id;
    if (swap) {
      stopPipeline(prevTile);
      if (tile.channel != null) restoreTile(tile, shared || { live: true });
    }
    state.tiles.forEach((t) => t.el.classList.toggle('active', t === tile));
    renderPager();
    renderSourceChoices();
    updateModeUi(tile);
    if (!changed) return;
    if (tile.channel != null) store.set('channel', String(tile.channel));
    document.dispatchEvent(new CustomEvent('microvms:channel', { detail: { channel: tile.channel, previous: prev } }));
    const data = tile.channel == null ? null : state.recordingsByChannel.get(tile.channel);
    state.recordings = data ? data.recs : [];
    state.unassignedRecordings = data ? data.unknown : [];
    draw();
    if (tile.channel != null) {
      if (!data) refreshRecordings();
      refreshActiveRecording();
    }
  }

  /**
   * The only camera in view (respecting a zoomed tile). With just one there is
   * nothing to park: it stays selected.
   */
  function soleCameraTile() {
    const shown = state.tiles.filter((tile) => tile.visible && tile.channel != null
      && (state.zoomTile == null || tile.id === state.zoomTile));
    return shown.length === 1 ? shown[0] : null;
  }

  function keepSoleCameraSelected() {
    if (state.active != null || onPhone()) return;
    const sole = soleCameraTile();
    if (sole) setActiveTile(sole);
  }

  /**
   * No tile selected: no highlight and no channel until a tile is picked again.
   * Phones always keep one tile.
   */
  function clearTileSelection() {
    // Phones show one tile at a time; there is always a selected tile to page to.
    if (state.active == null || onPhone()) return;
    // A single camera in view cannot be deselected (see ADR 0016).
    const sole = soleCameraTile();
    if (sole) { setActiveTile(sole); return; }
    const prev = activeTile().channel;
    state.active = null;
    state.tiles.forEach((tile) => tile.el.classList.remove('active'));
    renderPager();
    renderSourceChoices();
    updateModeUi(activeTile());
    document.dispatchEvent(new CustomEvent('microvms:channel', { detail: { channel: null, previous: prev } }));
  }

  let announcedMode;
  function updateModeUi(tile = activeTile()) {
    updateTileBadge(tile);
    syncTimelineMode();
    // The transport reflects ALL visible tiles, so any tile's change re-renders it:
    // after "Live" the last tile to switch is often not the active one.
    const tiles = visibleTiles();
    const allLive = tiles.length > 0 && tiles.every((t) => t.mode === 'live' && t.pendingSeek == null);
    const allPlaying = allLive && tiles.every((t) => t.streamStatus === 'playing');
    const allPaused = tiles.length > 0 && tiles.every((t) => t.mode === 'paused' && t.pendingSeek == null);
    $('pauseIcon').setAttribute('href', allPaused ? '#ic-play' : '#ic-pause');
    setTip($('btnPause'), t(allPaused ? 'ctl.play.title' : 'ctl.pause.title'));
    // Playback needs footage: gray the transport and the archive entry while the
    // timeline knows of no recordings at all (unknown or a failed query keeps them on).
    // Without any storage the archive is only a disabled entry point with a reason.
    const noStore = noArchiveStorage();
    const canPlay = state.hasRecordings !== false && !noStore;
    for (const id of ['btnPause', 'btnBack', 'btnPrevClip']) $(id).disabled = !canPlay;
    for (const id of ['btnFwd', 'btnNextClip', 'btnFrameBack', 'btnFrameFwd']) {
      $(id).disabled = !canPlay || allLive;
    }
    // Live | Archive switch: a second click on Live retries a stalled live stream.
    for (const [id, on] of [['btnLive', allLive], ['btnArchive', !allLive]]) {
      $(id).classList.toggle('active', on);
      $(id).setAttribute('aria-pressed', String(on));
    }
    // Entering the archive only makes sense with footage; leave it usable when it
    // is already the current mode.
    $('btnArchive').disabled = noStore || (!canPlay && allLive);
    $('archiveReason').classList.toggle('hidden', !noStore);
    // Visible text names the buttons; the tooltip says what a click would do.
    setTip($('btnLive'), !allLive ? t('live.go') : !allPlaying ? t('live.retry') : '', { label: false });
    setTip($('btnArchive'), noStore ? t('archive.noStorage')
      : allLive ? t('archive.go') : '', { label: false });
    if (tile !== activeTile()) return;
    const seeking = tile.pendingSeek != null;
    const live = tile.mode === 'live' && !seeking;
    const playing = tile.streamStatus === 'playing';
    $('manualSourceInfo').textContent = tile.manualRecording ? t('video.manualSource') : '';
    $('manualSourceInfo').classList.toggle('hidden', !tile.manualRecording);
    $('btnRetryPlayback').classList.toggle('hidden', seeking || tile.mode !== 'playback' || tile.streamStatus !== 'error');
    const mode = live && !playing ? tile.streamStatus : seeking ? 'seeking' : tile.mode;
    if (mode !== announcedMode) {
      announcedMode = mode;
      document.dispatchEvent(new CustomEvent('microvms:mode', { detail: { mode } }));
    }
  }

  // ------------------------------------------------------------ Timeline

  const canvas = $('timeline');
  const ctx = canvas.getContext('2d');
  const css = getComputedStyle(document.documentElement);   // live: follows the theme
  const cssVar = (n, d) => css.getPropertyValue(n).trim() || d;
  const COLORS = {};
  /** The canvas cannot use CSS variables directly: re-read them after a theme change. */
  function readColors() {
    Object.assign(COLORS, {
      bg: cssVar('--tl-bg', '#1e242c'),
      line: cssVar('--line', '#2a313b'),
      text: cssVar('--muted', '#8a94a3'),
      future: cssVar('--tl-future', 'rgba(0,0,0,0.35)'),
      hatch: cssVar('--tl-hatch', 'rgba(255,255,255,0.08)'),
      continuous: cssVar('--continuous', '#3b82f6'),
      triggered: cssVar('--triggered', '#f59e0b'),
      scheduled: cssVar('--scheduled', '#a855f7'),
      other: cssVar('--other', '#60c8bd'),
      sel: cssVar('--export-sel', 'rgba(255,214,10,.22)'),
      exportEdge: cssVar('--export', '#ffd60a'),
      accent: cssVar('--accent', '#ffcc33'),
      live: cssVar('--live', '#e5484d'),
      marker: cssVar('--marker', '#ec4899'),
      font: cssVar('--font', 'system-ui, sans-serif'),
      nightRgb: cssVar('--tl-night-rgb', '0, 0, 0'),
      nightAlpha: Number(cssVar('--tl-night-alpha', '0.35')) || 0,
      dayRgb: cssVar('--tl-day-rgb', '255, 200, 60'),
      dayAlpha: Number(cssVar('--tl-day-alpha', '0')) || 0,
    });
  }
  readColors();
  const TICK_STEPS = [MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY];

  const canvasWidth = () => canvas.clientWidth;
  const xOf = (time) => ((time - state.viewStart) / (state.viewEnd - state.viewStart)) * canvasWidth();
  const tOf = (x) => state.viewStart + (x / canvasWidth()) * (state.viewEnd - state.viewStart);
  // Keep in sync with .tl-label / .tl-label.head in style.css.
  const LANE_TOP = 28;
  const LANE_HEIGHT = 36;
  const HATCH_PX = 8;            // spacing of the future hatching
  const FONT_PX = 15;           // the one text size of the UI, also on the canvas
  const FONT_WEIGHT = 600;      // the one weight, matching --fw
  const TICK_MIN_PX = 96;       // room for a date label at that size

  /** Unique visible channels in tile order (duplicate tiles share one lane). */
  function timelineChannels() {
    const seen = new Set();
    const out = [];
    for (const tile of visibleTiles()) {
      if (tile.channel == null || seen.has(tile.channel)) continue;
      seen.add(tile.channel);
      out.push(tile.channel);
    }
    return out;
  }

  function timelineLanes() {
    const lanes = timelineChannels().map((channel) => {
      const data = state.recordingsByChannel.get(channel);
      return {
        channel,
        name: channelName(channel),
        recs: data ? data.recs : [],
        unknown: data ? data.unknown : [],
        complete: data ? data.complete : true,
      };
    });
    let shown = lanes;
    if (state.theater && state.active != null) {
      const active = activeTile().channel;
      const focused = lanes.filter((lane) => lane.channel === active);
      if (focused.length) shown = focused;
    }
    if (!timelineCompact()) return shown;
    // Live: one slim lane with the footage of every visible channel.
    return [{
      channel: null,
      name: '',
      recs: shown.flatMap((lane) => lane.recs),
      unknown: shown.flatMap((lane) => lane.unknown),
      complete: shown.every((lane) => lane.complete),
      sources: shown,
    }];
  }

  /**
   * The timeline folds itself: collapsed while every tile is live, expanded in
   * the archive (playback, pause, seek) and while exporting.
   */
  function timelineCompact() {
    if (state.selectMode) return false;
    const tiles = visibleTiles();
    return tiles.every((tile) => tile.mode === 'live' && tile.pendingSeek == null);
  }

  let compactShown = null;
  function syncTimelineMode() {
    const compact = timelineCompact();
    if (compact === compactShown) return;
    compactShown = compact;
    document.body?.classList?.toggle?.('timeline-compact', compact);
    if (compact) showToday();
    resizeCanvas();
  }

  /** Live view shows today; also after midnight. */
  function showToday() {
    const today = startOfDay(nowCamera());
    if (state.viewStart !== today || state.viewEnd !== shiftDay(today, 1)) showDay(today);
  }

  const COMPACT_LANE = 20;
  // Fullscreen keeps the slim lane in live and archive: the timeline does not grow.
  const laneHeight = () => (timelineCompact() || state.theater ? COMPACT_LANE : LANE_HEIGHT);
  const BAR_HEIGHT = 10;            // recordings: the same height in every mode
  const laneGeometry = (index) => ({ y: LANE_TOP + index * laneHeight(), height: laneHeight() });
  const timelineHeight = (lanes = timelineLanes()) => LANE_TOP + Math.max(1, lanes.length) * laneHeight();

  function recordingPixels(rec) {
    const end = recStop(rec);
    if (end <= state.viewStart || rec.start >= state.viewEnd || end <= rec.start) return null;
    const left = Math.max(0, xOf(rec.start));
    const length = Math.min(canvasWidth(), xOf(end)) - left;
    return { left, width: Math.max(1, length) };
  }

  function exportChecked(channel) {
    if (!state.exportChannels.has(channel)) state.exportChannels.set(channel, true);
    return state.exportChannels.get(channel);
  }

  const selectionActive = () => state.selStart != null && state.selEnd != null
    && Math.max(state.selStart, state.selEnd) > Math.min(state.selStart, state.selEnd);

  /** The channels whose checkbox is set in the export bar. */
  function selectedExportChannels() {
    return timelineChannels().filter((channel) => exportChecked(channel));
  }

  /**
   * Recordings and footage inside [a, b] across the selected channels, or null
   * while the timeline has not loaded them. The gap between recordings is not
   * part of the export, so it must not count as its duration.
   */
  function selectionStats(a, b) {
    const sources = state.manualRecording
      ? [state.manualRecording]
      : selectedExportChannels().map((channel) => state.recordingsByChannel.get(channel)?.recs ?? null);
    if (!sources.length || sources.some((recs) => recs == null)) return null;
    let count = 0;
    let duration = 0;
    for (const recs of sources) {
      const chosen = planExport(recs.filter((r) => r.start < b && recStop(r) > a), a, b);
      count += chosen.length;
      for (const part of chosen) duration += part.e - part.s;
    }
    return { count, duration };
  }

  function renderTimelineLabels(lanes) {
    const box = $('tlLabels');
    box.replaceChildren();
    const head = document.createElement('div');
    head.className = 'tl-label head';
    box.appendChild(head);
    state.exportBoxes = [];
    const boxes = state.selectMode && lanes.length > 1;
    for (const lane of lanes) {
      const row = document.createElement(boxes ? 'label' : 'div');
      row.className = 'tl-label';
      if (boxes) {
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = exportChecked(lane.channel);
        input.addEventListener('change', () => {
          state.exportChannels.set(lane.channel, input.checked);
          resetExportResult();
          renderSelectionBar();
        });
        row.appendChild(input);
        state.exportBoxes.push({ channel: lane.channel, input });
      }
      const name = document.createElement('span');
      name.textContent = lane.name;
      row.appendChild(name);
      box.appendChild(row);
    }
  }

  const LONG_EXPORT = HOUR;         // footage (duration x channels) that earns a warning
  const SELECT_MIN = 1000;          // the export frame never collapses below one second

  /**
   * Export is a mode: "Export" turns on range selection, the same button then reads
   * "Export selection" and becomes active once a range is drawn.
   */
  function renderSelectionBar() {
    const bar = $('selectionBar');
    const active = selectionActive();
    if (active) state.selectMode = true;
    const mode = state.selectMode;
    bar.classList.toggle('hidden', !mode);
    $('btnExportLabel').textContent = t(mode ? 'exp.saveSelection' : 'exp.mode');
    setTip($('btnExport'), t(mode ? 'exp.title.save' : 'exp.title'), { label: false });
    const warning = $('selWarn');
    warning.classList.add('hidden');
    if (!active) {
      $('selTime').textContent = mode ? t('exp.selectHint') : '';
      $('selStats').textContent = '';
      $('btnExport').disabled = mode || Boolean(exportAbort);
      return;
    }
    const a = Math.min(state.selStart, state.selEnd);
    const b = Math.max(state.selStart, state.selEnd);
    const stats = selectionStats(a, b);
    $('selTime').textContent = `${fmtDateTime(a)} – ${fmtTime(b)}`;
    $('selStats').textContent = stats ? t('exp.footage', { n: stats.count, d: fmtDuration(stats.duration) }) : '';

    const channels = selectedExportChannels();
    if (stats && stats.duration > LONG_EXPORT) {
      warning.textContent = t('exp.long', { d: fmtDuration(stats.duration) });
      warning.classList.remove('hidden');
    }
    $('btnExport').disabled = Boolean(exportAbort) || !channels.length
      || (stats != null && stats.count === 0);
  }

  /**
   * "Export" turns on range selection. It leaves the timeline exactly where it
   * is; dragging then draws a new range instead of panning the view.
   */
  function setSelectMode(on) {
    state.selectMode = on;
    if (!on && selectionActive()) clearSelection();
    syncTimelineMode();
    resizeCanvas();               // labels gain or lose their export checkboxes
  }

  /** The toolbar button: first turn on the range selection, then export the range. */
  function exportButton() {
    if (!state.selectMode) setSelectMode(true);
    else if (selectionActive() && !exportAbort) doExport(...selectedExportRange());
  }

  function timelineRecordingAt(x, y, time) {
    const lanes = timelineLanes();
    const laneH = laneHeight();
    const index = Math.floor((y - LANE_TOP) / laneH);
    if (index < 0 || index >= lanes.length) return null;
    const lane = lanes[index];
    const laneY = LANE_TOP + index * laneH;
    const containsX = (r) => {
      const pixels = recordingPixels(r);
      return pixels && x >= pixels.left && x < pixels.left + pixels.width;
    };
    const at = (r) => containsX(r) && r.start <= time && time < recStop(r);
    // The collapsed lane merges every channel: look through each one.
    for (const source of lane.sources || [lane]) {
      // Ambiguous recordings sit as a thin gray strip at the bottom of the lane.
      if (y >= laneY + laneH - 5 && source.unknown.some(at)) return { channel: source.channel, unknown: true };
      const rec = source.recs.find((r) => r.type === 'triggered' && at(r));
      if (rec) return { rec, channel: source.channel };
    }
    return null;
  }

  function resizeCanvas() {
    const lanes = timelineLanes();
    const height = timelineHeight(lanes);
    canvas.style.height = `${height}px`;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(canvas.clientWidth * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    renderTimelineLabels(lanes);
    renderSelectionBar();
    draw();
  }

  const EDGE_GAP = 6;

  /** Time under the playhead: the shared clock, also for a tile waiting for footage. */
  const playheadTime = () => (activeTile().waitingFor ? sharedClockTime() : currentWall());

  /**
   * The playhead is outside the shown period (e.g. after picking another day):
   * an animated chevron at that end of the timeline jumps to the playhead's day.
   */
  function updateJumpHints() {
    const time = state.scrubTime ?? playheadTime();
    const known = Number.isFinite(time);
    $('tlJumpLeft')?.classList.toggle('hidden', !known || time >= state.viewStart);
    $('tlJumpRight')?.classList.toggle('hidden', !known || time < state.viewEnd);
  }

  /** Darkness of the local night: 0 at 14:00, 1 at 02:00 (smooth cosine). */
  function nightness(ms) {
    const d = new Date(ms);
    const hours = d.getHours() + d.getMinutes() / 60;
    return (1 + Math.cos(((hours - 2) / 24) * 2 * Math.PI)) / 2;
  }

  /**
   * Tint of the timeline background: dark blue towards 02:00, warm yellow towards 14:00,
   * neutral around 08:00 and 20:00 (no muddy mix of both colors).
   */
  function daylightTint(ms) {
    const s = 2 * nightness(ms) - 1;   // -1 midday … +1 midnight
    return s >= 0
      ? { rgb: COLORS.nightRgb, alpha: COLORS.nightAlpha * s }
      : { rgb: COLORS.dayRgb, alpha: COLORS.dayAlpha * -s };
  }

  /** A soft horizontal gradient: blue nights, yellowish days. */
  function drawDaylight(W, H) {
    const span = state.viewEnd - state.viewStart;
    if (!(span > 0) || !(COLORS.nightAlpha || COLORS.dayAlpha)) return;
    const gradient = ctx.createLinearGradient?.(0, 0, W, 0);
    if (!gradient?.addColorStop) return;
    const stop = (time) => {
      const offset = Math.min(1, Math.max(0, (time - state.viewStart) / span));
      const { rgb, alpha } = daylightTint(time);
      gradient.addColorStop(offset, `rgba(${rgb}, ${alpha.toFixed(3)})`);
    };
    // One stop per half hour is smooth at any zoom; never more than ~400 stops.
    const step = Math.max(30 * MIN, Math.ceil(span / 400 / (30 * MIN)) * 30 * MIN);
    stop(state.viewStart);
    for (let time = Math.ceil(state.viewStart / step) * step; time < state.viewEnd; time += step) stop(time);
    stop(state.viewEnd);
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, W, H);
  }

  function draw() {
    const W = canvas.clientWidth;
    const lanes = timelineLanes();
    const H = timelineHeight(lanes);
    const span = state.viewEnd - state.viewStart;
    const now = nowCamera();

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = COLORS.bg;
    ctx.fillRect(0, 0, W, H);
    drawDaylight(W, H);

    if (now < state.viewEnd) {                         // shade the future
      const xn = Math.max(0, xOf(now));
      ctx.fillStyle = COLORS.future;
      ctx.fillRect(xn, 0, W - xn, H);
      ctx.save();                                      // hatched: clearly not recorded yet
      ctx.beginPath();
      ctx.rect(xn, 0, W - xn, H);
      ctx.clip();
      ctx.strokeStyle = COLORS.hatch;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = Math.floor(xn / HATCH_PX) * HATCH_PX - H; x < W; x += HATCH_PX) {
        ctx.moveTo(x, H);
        ctx.lineTo(x + H, 0);
      }
      ctx.stroke();
      ctx.restore();
    }

    const step = TICK_STEPS.find((s) => (W / (span / s)) >= TICK_MIN_PX) || DAY;
    const tzOffset = new Date(state.viewStart).getTimezoneOffset() * MIN;
    const changesOffset = new Date(state.viewEnd).getTimezoneOffset() * MIN !== tzOffset;
    let tick = Math.ceil((state.viewStart - tzOffset) / step) * step + tzOffset;
    ctx.font = `${FONT_WEIGHT} ${FONT_PX}px ${COLORS.font}`;
    ctx.textBaseline = 'top';
    for (; tick <= state.viewEnd; tick += step) {
      const d = new Date(tick);
      const isMidnight = d.getHours() === 0 && d.getMinutes() === 0;
      // Day boundaries get a thicker, crisper line.
      const x = Math.round(xOf(tick)) + (isMidnight ? 0 : 0.5);
      if (x < EDGE_GAP || x > W - EDGE_GAP) continue;   // not on the rounded border
      ctx.strokeStyle = isMidnight ? COLORS.text : COLORS.line;
      ctx.lineWidth = isMidnight ? 2 : 1;
      ctx.beginPath(); ctx.moveTo(x, LANE_TOP - 6); ctx.lineTo(x, H); ctx.stroke();
      ctx.fillStyle = COLORS.text;
      const hour = fmtTime(tick, step < MIN * 1.5);
      const label = isMidnight ? fmtDate(tick) : changesOffset ? `${hour} ${fmtOffset(tick)}` : hour;
      // A label that would run past the right edge is left out, not cut off.
      if (x + 4 + (ctx.measureText(label)?.width || 0) > W - EDGE_GAP) continue;
      ctx.fillText(label, x + 4, 4);
    }
    ctx.lineWidth = 1;

    const laneH = laneHeight();
    lanes.forEach((lane, index) => {
      const y = LANE_TOP + index * laneH;
      ctx.strokeStyle = COLORS.line;
      ctx.beginPath();
      ctx.moveTo(0, y + laneH - 0.5);
      ctx.lineTo(W, y + laneH - 0.5);
      ctx.stroke();

      // A recording is a bar with half circles centered on its start and its end: the
      // edges of a recording are fuzzy (Zipstream GOPs, pre/post buffers), the exact
      // times sit in the middle of the round caps.
      const barH = BAR_HEIGHT;
      const barTop = y + (laneH - 2 - barH) / 2;
      const radius = barH / 2;
      const cap = (x, from, to) => {
        if (x < -radius || x > W + radius) return;
        ctx.beginPath();
        ctx.arc(x, barTop + radius, radius, from, to);
        ctx.fill();
      };
      const bar = (r, color) => {
        const pixels = recordingPixels(r);
        if (!pixels) return;
        ctx.fillStyle = color;
        ctx.fillRect(pixels.left, barTop, pixels.width, barH);
        cap(xOf(r.start), Math.PI / 2, Math.PI * 1.5);
        cap(xOf(recStop(r)), -Math.PI / 2, Math.PI / 2);
      };
      // Blue for every recording, then yellow for events so overlaps stay yellow.
      for (const r of lane.recs) if (r.type !== 'triggered') bar(r, COLORS.continuous);
      for (const r of lane.recs) if (r.type === 'triggered') bar(r, COLORS.triggered);

      for (const r of lane.unknown) {
        const x1 = Math.max(0, xOf(r.start));
        const x2 = Math.min(W, xOf(recStop(r)));
        if (x2 <= x1) continue;
        ctx.fillStyle = COLORS.text;
        ctx.fillRect(x1, y + laneH - 4, Math.max(1, x2 - x1), 2);
      }
    });

    drawMarkers(W, H, lanes);

    if (state.selStart != null && state.selEnd != null) {
      const x1 = xOf(Math.min(state.selStart, state.selEnd));
      const x2 = xOf(Math.max(state.selStart, state.selEnd));
      ctx.fillStyle = COLORS.sel;
      ctx.fillRect(x1, 0, x2 - x1, H);
      // Thick edges are the handles for resizing the frame.
      ctx.fillStyle = COLORS.exportEdge;
      ctx.fillRect(x1 - 2, 0, 4, H);
      ctx.fillRect(x2 - 2, 0, 4, H);
      ctx.fillRect(x1, 0, x2 - x1, 2);
      ctx.fillRect(x1, H - 2, x2 - x1, 2);
    }

    const xp = xOf(state.scrubTime ?? playheadTime());
    if (xp >= 0 && xp <= W) {
      ctx.strokeStyle = state.mode === 'live' ? COLORS.live : COLORS.accent;
      ctx.lineWidth = 2;
      const top = LANE_TOP - 8;
      ctx.beginPath(); ctx.moveTo(xp, top); ctx.lineTo(xp, H); ctx.stroke();
      ctx.lineWidth = 1;
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath(); ctx.moveTo(xp - 6, top - 2); ctx.lineTo(xp + 6, top - 2); ctx.lineTo(xp, top + 5); ctx.fill();
    }
    updateJumpHints();
  }

  // ---- Markers (ADR 0034): drawn here, kept and edited by markers.js ----------

  const MARKER_HIT_PX = 7;

  /** Markers of the shown lanes; the slim live lane shows those of every visible channel. */
  function shownMarkers(lanes = timelineLanes()) {
    const channels = new Set(lanes.flatMap((lane) => (lane.channel == null ? (lane.sources || []).map((l) => l.channel) : [lane.channel])));
    return state.markers.filter((m) => channels.has(m.channel) || m.draft);
  }

  /** A flag in the ruler and a thin line through the marker's lane. */
  function drawMarkers(W, H, lanes) {
    const laneH = laneHeight();
    for (const m of shownMarkers(lanes)) {
      const x = Math.round(xOf(m.time)) + 0.5;
      if (x < -MARKER_HIT_PX || x > W + MARKER_HIT_PX) continue;
      const index = lanes.findIndex((lane) => lane.channel === m.channel);
      const lane = index >= 0 ? laneGeometry(index) : { y: LANE_TOP, height: H - LANE_TOP };
      ctx.strokeStyle = COLORS.marker;
      ctx.fillStyle = COLORS.marker;
      ctx.lineWidth = m.selected ? 2 : 1;
      ctx.beginPath(); ctx.moveTo(x, LANE_TOP - 10); ctx.lineTo(x, lane.y + (index >= 0 ? laneH : lane.height)); ctx.stroke();
      // Flag: filled when saved, outlined for an unsaved draft.
      ctx.beginPath();
      ctx.moveTo(x, LANE_TOP - 18); ctx.lineTo(x + 8, LANE_TOP - 14); ctx.lineTo(x, LANE_TOP - 10); ctx.closePath();
      if (m.draft) ctx.stroke(); else ctx.fill();
    }
    ctx.lineWidth = 1;
  }

  /** The marker nearest to x within reach, if any. */
  function markerAt(x) {
    let best = null;
    for (const m of shownMarkers()) {
      const d = Math.abs(xOf(m.time) - x);
      if (d <= MARKER_HIT_PX && (!best || d < best.d)) best = { m, d };
    }
    return best?.m || null;
  }

  function setMarkers(list) {
    state.markers = Array.isArray(list) ? list : [];
    draw();
  }

  /**
   * Time of the picture the active tile shows. Live, this is the stream's own
   * clock (RTP/NTP) plus the media time, so a marker lands on the frame the user
   * saw and not on "now" (ADR 0002); without a plausible stream clock it is now.
   */
  function displayedTime(tile = activeTile()) {
    if (tile.mode !== 'live') return Math.round(currentWall(tile));
    const now = nowCamera();
    if (tile.syncWall != null) {
      const shown = tile.syncWall + (tile.video.currentTime || 0) * 1000;
      if (shown <= now + 2000 && shown >= now - 15000) return Math.round(Math.min(shown, now));
    }
    return Math.round(now);
  }

  /**
   * Oldest recording start per channel, for the marker retention (ADR 0034).
   * Empty unless the camera reports every disk as ok or absent and one as ok.
   */
  async function oldestRecordings() {
    const out = new Map();
    if (!access.archive) return out;
    const sources = [...new Set(state.channels.map((c) => c.source || 'local'))];
    const p = new URLSearchParams({ recordingid: 'all', sortorder: 'ascending', maxnumberofresults: '100' });
    for (const source of sources) {
      let disks = null;
      if (source === 'local' || !state.channels.some((c) => (c.source || 'local') !== 'local')) {
        if (state.storageState !== 'ready' || !state.disks?.length) continue;
        disks = state.disks;
      } else {
        try {
          const doc = await fetchXml('/axis-cgi/disks/list.cgi?diskid=all', undefined, source);
          disks = Array.from(xmlElement(doc, 'disks').getElementsByTagName('disk'), (d) => ({
            status: (d.getAttribute('status') || '').toLowerCase(),
          })).filter((d) => d.status);
        } catch (e) { continue; }
        if (!disks.length) continue;
      }
      if (!disks.every((d) => d.status === 'ok' || d.status === 'disconnected')) continue;
      if (!disks.some((d) => d.status === 'ok')) continue;
      let rows;
      try {
        rows = parseRecordings(await fetchXml(`/axis-cgi/record/list.cgi?${p}`, undefined, source));
      } catch (e) { continue; }
      for (const { camera } of state.channels.filter((c) => (c.source || 'local') === source)) {
        const { recs } = selectChannel(rows, camera);
        if (recs.length) out.set(camera, Math.min(...recs.map((r) => r.start)));
      }
    }
    return out;
  }

  function setView(start, end, { fetch = true } = {}) {
    const span = Math.min(Math.max(end - start, MIN), 7 * DAY);
    const center = (start + end) / 2;
    state.viewStart = Math.round(center - span / 2);
    state.viewEnd = Math.round(center + span / 2);
    $('dayPicker').value = toDateInput((state.viewStart + state.viewEnd) / 2);
    draw();
    if (fetch) scheduleFetch();
  }

  const showDay = (dayStart) => setView(dayStart, shiftDay(dayStart, 1));

  const FOLLOW_AT = 0.95;           // the view moves on once the playhead reaches 95 %
  let lastPlayhead = null;

  /**
   * A running playhead never leaves the timeline: shortly before the right edge the
   * view moves on (zoom kept). Playback lands at a quarter of the width, live at three
   * quarters (there is nothing to see in the future). A playhead the user has scrolled
   * out of view stays out of view.
   */
  function followPlayhead() {
    if (drag || state.scrubTime != null || state.selectMode) { lastPlayhead = null; return; }
    const time = playheadTime();
    const before = lastPlayhead;
    lastPlayhead = time;
    if (before == null || !(time > before)) return;
    const span = state.viewEnd - state.viewStart;
    if (!(span > 0)) return;
    const was = (before - state.viewStart) / span;
    if (was < 0 || was > 1 || (time - state.viewStart) / span < FOLLOW_AT) return;
    const start = time - (activeTile().mode === 'live' ? 0.75 : 0.25) * span;
    setView(start, start + span);
  }
  const stepDay = (n) => showDay(shiftDay(startOfDay((state.viewStart + state.viewEnd) / 2), n));

  function zoom(factor, anchorT) {
    const a = anchorT != null ? anchorT : (state.viewStart + state.viewEnd) / 2;
    setView(a - (a - state.viewStart) * factor, a + (state.viewEnd - a) * factor);
  }

  let fetchTimer = null;
  let timelineRequest = null;
  const timelineStatus = (msg) => {
    const el = $('timelineStatus');
    if (el.textContent !== msg) el.textContent = msg;
    el.classList.toggle('hidden', !msg);
  };
  /** The channel label and export checkbox sit left of every timeline lane. */
  function scheduleFetch() {
    clearTimeout(fetchTimer);
    timelineRequest?.abort();
    timelineStatus(t('tl.loading'));
    fetchTimer = setTimeout(() => refreshRecordings(), 250);
  }

  async function refreshRecordings(background = false) {
    if (!access.archive) return;
    clearTimeout(fetchTimer);
    timelineRequest?.abort();
    const request = new AbortController();
    timelineRequest = request;
    const { viewStart, viewEnd } = state;
    const channels = timelineChannels();
    if (!channels.length) {
      state.recordingsByChannel.clear();
      state.recordings = [];
      state.unassignedRecordings = [];
      timelineStatus(t('tile.empty'));
      resizeCanvas();
      return;
    }
    const margin = (viewEnd - viewStart) * 0.5;
    if (!background) timelineStatus(t('tl.loading'));
    const from = viewStart - margin;
    const to = Math.min(viewEnd + margin, nowCamera());
    // Each source lists its recordings in one answer: one request per source,
    // split per channel of that source.
    const sourceGroups = new Map();
    for (const channel of channels) {
      const source = sourceOfChannel(channel);
      if (!sourceGroups.has(source)) sourceGroups.set(source, []);
      sourceGroups.get(source).push(channel);
    }
    // Every source shows as soon as it answers. One that fails keeps what it showed:
    // an empty lane would claim that there is no footage.
    const map = new Map(channels.filter((c) => state.recordingsByChannel.has(c))
      .map((c) => [c, state.recordingsByChannel.get(c)]));
    state.recordingsByChannel = map;
    const failed = new Map();     // source id -> error
    await Promise.all([...sourceGroups.entries()].map(async ([source, list]) => {
      try {
        await loadRecordingSources([source]);
        const { rows, complete } = await listRecordingRows(from, to, { signal: request.signal, source, background });
        if (request.signal.aborted) return;
        for (const channel of list) map.set(channel, { ...selectChannel(rows, channel), complete });
        noteRecordingNow(rows, list, to);
      } catch (error) {
        if (request.signal.aborted) return;
        failed.set(source, error);
        for (const channel of list) {
          const last = map.get(channel);
          if (last) map.set(channel, { ...last, complete: false });
          if (sourceGroups.size > 1) state.recordingNow.delete(channel);
        }
      }
      if (sourceGroups.size > 1) draw();
    }));
    if (request.signal.aborted) return;
    let incomplete = false;
    let anyVisible = false;
    let unknownVisible = false;
    const visible = (r) => r.start < viewEnd && recStop(r) > viewStart;
    for (const [channel, data] of map) {
      if (!data.complete && !failed.has(sourceOfChannel(channel))) incomplete = true;
      if (data.recs.some(visible)) anyVisible = true;
      if (data.unknown.some(visible)) unknownVisible = true;
    }
    // Playback needs footage: without any in the loaded window the transport and
    // the archive entry are disabled. A failed request keeps the last knowledge.
    if (!failed.size && map.size === channels.length) {
      state.hasRecordings = [...map.values()].some((data) => data.recs.length > 0 || data.unknown.length > 0);
    }
    const active = map.get(state.channel);
    state.recordings = active ? active.recs : [];
    state.unassignedRecordings = active ? active.unknown : [];
    const failedNames = [...failed.keys()].filter((source) => source !== 'local').map(sourceNameOf);
    timelineStatus(failed.has('local') && !anyVisible ? t('toast.timeline', { msg: failed.get('local').message })
      : failedNames.length ? t('tl.sourceFailed', { names: failedNames.join(', ') })
      : incomplete ? t('tl.partial')
      : unknownVisible ? t('tl.unknown')
      : anyVisible ? ''
      : t('tl.empty'));
    updateAudioOption();
    updateAllTileUi();
    updateModeUi();
    resizeCanvas();
  }

  /** The loaded list reaches up to now: it also says which channels record right now. */
  function noteRecordingNow(rows, channels, to) {
    const now = nowCamera();
    if (to < now - MIN) return;
    const ongoing = (r) => r.status === 'recording' && (!r.stop || r.stop > now - MIN);
    for (const c of channels) state.recordingNow.set(c, selectChannel(rows, c).recs.some(ongoing));
  }

  /** The 30 s poll: one call per camera in view, none while nobody looks. */
  function pollRecordings() {
    if (document.visibilityState === 'hidden' || !state.streaming) return;
    const margin = (state.viewEnd - state.viewStart) * 0.5;
    refreshRecordings(true);
    if (state.viewEnd + margin < nowCamera()) refreshActiveRecording();   // looking at the past
  }

  function updateAudioOption() {
    const recs = [...state.recordingsByChannel.values()].flatMap((data) => data.recs);
    const none = recs.length > 0 && !recs.some((rec) => rec.hasAudio);
    $('expAudioHint').classList.toggle('hidden', !none);
    state.tiles.forEach(updateTileAudio);   // a sound track proves audio on its channel
  }

  function frameCanvas(video) {
    if (!video.videoWidth || !video.videoHeight) return null;
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
    return c;
  }

  function captureTileFrame(tile) {
    const frame = frameCanvas(tile.video);
    if (frame) tile.lastFrame = frame;
  }

  function snapshotFromTile(tile) {
    const frame = (tile.mode === 'paused' && tile.lastFrame)
      ? tile.lastFrame
      : (frameCanvas(tile.video) || tile.lastFrame);
    if (!frame) { toast(t('ctl.snapshot.none'), true); return; }
    const at = currentWall(tile);
    const info = channelInfo(tile.channel);
    const suffix = (multiChannel() || info.source !== 'local') ? `_ch${info.camera}` : '';
    const label = info.source === 'local' ? hostLabel() : (sourceNameOf(info.source) || hostLabel()).replace(/[^\w.-]+/g, '_');
    const name = `${label}_snapshot${suffix}_${fmtStamp(at)}.jpg`;
    const url = frame.toBlob
      ? null
      : frame.toDataURL('image/jpeg', 0.95);
    if (url) { download(url, name); return; }
    frame.toBlob((blob) => {
      const objectUrl = URL.createObjectURL(blob);
      download(objectUrl, name);
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60 * 1000);
    }, 'image/jpeg', 0.95);
  }

  let drag = null;
  const EDGE_PX = 10;

  /** Which part of the export frame is under x: 'start' / 'end' edge, 'move' body, or null. */
  function frameHit(x) {
    if (!state.selectMode || !selectionActive()) return null;
    const a = xOf(Math.min(state.selStart, state.selEnd));
    const b = xOf(Math.max(state.selStart, state.selEnd));
    const da = Math.abs(x - a), db = Math.abs(x - b);
    // On a narrow frame both edges are in reach: take the nearer one.
    if (Math.min(da, db) <= EDGE_PX) return da < db ? 'start' : 'end';
    return x > a && x < b ? 'move' : null;
  }

  function editFrame(part, range0, dt) {
    let [a, b] = range0;
    if (part === 'start') a = Math.min(a + dt, b - SELECT_MIN);
    else if (part === 'end') b = Math.max(b + dt, a + SELECT_MIN);
    else { a += dt; b += dt; }
    const now = nowCamera();           // no footage in the future
    if (b > now) {
      if (part === 'move') a -= b - now;
      b = now;
      a = Math.min(a, b - SELECT_MIN);
    }
    state.selStart = Math.round(a);
    state.selEnd = Math.round(b);
    syncSelectionInputs();
    draw();
  }

  const FRAME_CURSORS = { start: 'ew-resize', end: 'ew-resize', move: 'move', select: 'crosshair', playhead: 'col-resize' };

  const playheadHit = (x) => Math.abs(x - xOf(playheadTime())) <= EDGE_PX;

  /** What a press at x grabs: frame edge/body, a new selection, playhead, or the view. */
  function grabAt(x) {
    const part = frameHit(x);
    if (part) return part;
    if (state.selectMode) return 'select';
    if (playheadHit(x)) return 'playhead';
    return timelineCompact() ? 'none' : 'pan';     // the live strip stays on today
  }

  canvas.addEventListener('pointerdown', (ev) => {
    if (!ev.isPrimary || ev.button !== 0) return;
    canvas.setPointerCapture(ev.pointerId);
    drag = {
      id: ev.pointerId, x0: ev.offsetX, view0: [state.viewStart, state.viewEnd],
      moved: false, mode: grabAt(ev.offsetX),
      anchor: Math.min(Math.round(tOf(ev.offsetX)), nowCamera()),
      frame0: [Math.min(state.selStart, state.selEnd), Math.max(state.selStart, state.selEnd)],
    };
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!drag) canvas.style.cursor = FRAME_CURSORS[grabAt(ev.offsetX)] || (timelineCompact() ? 'pointer' : 'grab');
    const tip = $('tlTooltip');
    const at = tOf(ev.offsetX);
    const marker = ev.offsetY < LANE_TOP ? markerAt(ev.offsetX) : null;
    tip.textContent = marker
      ? `${fmtDateTime(marker.time)}${marker.text ? ` · ${marker.text}` : ''}`
      : `${fmtDateTime(at)} ${fmtOffset(at)}`;
    tip.style.left = `${ev.offsetX}px`;
    tip.classList.remove('hidden');
    if (drag?.id !== ev.pointerId) return;
    const dx = ev.offsetX - drag.x0;
    if (Math.abs(dx) > 3) drag.moved = true;
    if (!drag.moved) return;
    const dt = (dx / canvasWidth()) * (drag.view0[1] - drag.view0[0]);
    if (drag.mode === 'pan') setView(drag.view0[0] - dt, drag.view0[1] - dt);
    else if (drag.mode === 'playhead') {
      state.scrubTime = Math.min(Math.round(tOf(ev.offsetX)), nowCamera());
      draw();
    } else if (drag.mode === 'select') {
      const t = Math.min(Math.round(tOf(ev.offsetX)), nowCamera());
      state.selStart = Math.min(drag.anchor, t);
      state.selEnd = Math.max(drag.anchor, t);
      syncSelectionInputs();
      draw();
    } else if (drag.mode !== 'none') editFrame(drag.mode, drag.frame0, dt);
  });
  function tileForChannel(channel) {
    return visibleTiles().find((tile) => tile.channel === channel) || activeTile();
  }

  canvas.addEventListener('pointerup', (ev) => {
    if (drag?.id !== ev.pointerId) return;
    const d = drag;
    drag = null;
    if (d.mode === 'playhead' && state.scrubTime != null) {
      // Seek once on release; close to now this is live again.
      const time = state.scrubTime;
      state.scrubTime = null;
      playAtAll(time);
      return;
    }
    if (d.moved) return;
    const marker = ev.offsetY < LANE_TOP && d.mode !== 'select' ? markerAt(ev.offsetX) : null;
    if (marker) {
      document.dispatchEvent(new CustomEvent('microvms:marker-open', { detail: { id: marker.id } }));
      return;
    }
    const time = Math.round(tOf(ev.offsetX));
    const hit = timelineRecordingAt(ev.offsetX, ev.offsetY, time);
    if (hit?.rec) {
      const tile = tileForChannel(hit.channel);
      setActiveTile(tile);
      newPlaybackIntent(tile);
      const at = Math.max(hit.rec.start, Math.min(time, recStop(hit.rec) - 1));
      startRecording(tile, hit.rec, at);
      // The clicked event fixes the shared time; the others follow without jumping ahead.
      const others = visibleTiles().filter((other) => other !== tile);
      if (others.length) seekTogether(others, at);
    } else if (hit?.unknown) {
      const tile = tileForChannel(hit.channel);
      playAt(time, { preferUnassigned: true, tile });
      // The others go to the same time: no tile stays live beside the archive.
      const others = visibleTiles().filter((other) => other !== tile);
      if (others.length) seekTogether(others, time);
    } else {
      playAtAll(time);
    }
  });
  for (const type of ['pointercancel', 'lostpointercapture']) canvas.addEventListener(type, (ev) => {
    if (drag?.id !== ev.pointerId) return;
    drag = null;
    state.scrubTime = null;
    draw();
  });
  canvas.addEventListener('pointerleave', () => $('tlTooltip').classList.add('hidden'));
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    if (timelineCompact()) return;            // the live strip stays on today
    zoom(ev.deltaY > 0 ? 1.25 : 0.8, tOf(ev.offsetX));
  }, { passive: false });

  // ------------------------------------------------------------ Export

  function clearExportHint() {
    const hint = $('expHint');
    hint.textContent = '';
    hint.classList.add('hidden');
  }

  function showExportHint() {
    const hint = $('expHint');
    hint.textContent = t('exp.multiFormat');
    hint.classList.remove('hidden');
  }

  function resetExportResult() {
    if (exportAbort) return;
    $('expInfo').textContent = '';
    clearExportHint();
  }

  function syncSelectionInputs() {
    if (state.selStart == null || state.selEnd == null) return;
    const a = Math.min(state.selStart, state.selEnd);
    const b = Math.max(state.selStart, state.selEnd);
    $('expStart').value = toLocalInput(a);
    $('expEnd').value = toLocalInput(b);
    dragExportRange = { a, b, startInput: $('expStart').value, endInput: $('expEnd').value };
    // A changed range invalidates the previous export summary.
    resetExportResult();
    renderSelectionBar();
  }

  function selectionFromInputs() {
    const [a, b] = selectedExportRange();
    state.selStart = Number.isFinite(a) && b > a ? a : null;
    state.selEnd = state.selStart == null ? null : b;
    if (!exportAbort) {
      $('expInfo').textContent = Number.isFinite(a) && Number.isFinite(b) && b <= a
        ? t('exp.endBeforeStart') : '';
      clearExportHint();
    }
    renderSelectionBar();
    draw();
  }

  function clearSelection() {
    state.selStart = state.selEnd = null;
    dragExportRange = null;
    $('expStart').value = $('expEnd').value = '';
    $('expInfo').textContent = '';
    clearExportHint();
    renderSelectionBar();
    draw();
  }

  // A timeline selection is absolute, even during the repeated local hour in autumn.
  let dragExportRange = null;
  function selectedExportRange() {
    const startInput = $('expStart').value;
    const endInput = $('expEnd').value;
    return [
      dragExportRange?.startInput === startInput ? dragExportRange.a : fromLocalInput(startInput),
      dragExportRange?.endInput === endInput ? dragExportRange.b : fromLocalInput(endInput),
    ];
  }

  let exportAbort = null;

  function exportUrl(c, name) {
    const p = new URLSearchParams({
      schemaversion: '1',
      recordingid: c.r.id,
      diskid: c.r.disk,
      exportformat: 'matroska',
      starttime: isoUtc(c.s),
      stoptime: isoUtc(c.e),
      filename: name,
    });
    return `/axis-cgi/record/export/exportrecording.cgi?${p}`;
  }

  /** A range with a single segment: fetch that one file through the page and save it. */
  async function exportDirect(c, base, signal, source = 'local') {
    const name = `${base}_${fmtStamp(c.s)}.mkv`;
    let lastPaint = 0;
    await downloadCameraFile(exportUrl(c, `${base}_${fmtStamp(c.s)}`), name, {
      source,
      signal,
      failMessage: (status) => t('exp.partFailed', { n: 1, status }),
      onProgress: (bytes) => {
        const now = Date.now();
        if (now - lastPaint < 200) return;
        lastPaint = now;
        $('expInfo').textContent = t('exp.loading', { part: 1, parts: 1, bytes: fmtBytes(bytes) });
      },
    });
    return { durationMs: c.e - c.s, parts: 1 };
  }

  /** Load parts one after another and merge each parameter block into its own .mkv. */
  async function exportMerged(chosen, base, signal, clipChannel, { includeAudio = true, label = '', source = 'local' } = {}) {
    const a = chosen[0].s;
    const sources = chosen.map((c, i) => async () => {
      const transfer = newTransfer(source);
      const res = await sourceFetch(source, exportUrl(c, `${base}_part${i + 1}`), { signal, transfer });
      const type = res.headers.get('content-type') || '';
      if (!res.ok || !res.body || /xml|html|json|text\/plain/i.test(type)) {
        await res.body?.cancel();
        throw new Error(t('exp.partFailed', { n: i + 1, status: res.status }));
      }
      return checkedBody(res.body, transfer, signal);
    });
    const titleParts = [$('deviceName').textContent || 'Axis'];
    if (clipChannel) titleParts.push(clipChannel);
    let counted = 0;
    const result = await window.MkvConcat.concat(sources, {
      includeAudio,
      tolerant: true,
      signal,
      // A cropped camera export can start at a preceding keyframe, so leave
      // its DateUTC empty instead of asserting the requested start.
      startTimes: chosen.map((c) => (c.s === c.r.start ? c.s : null)),
      title: titleParts.join(' – '),
      onProgress: ({ part, parts, bytes }) => {
        // The library reports cumulative bytes; count what is new for the traffic figure.
        recordDownload(Math.max(0, bytes - counted));
        counted = Math.max(counted, bytes);
        $('expInfo').textContent = [label, t('exp.loading', { part, parts, bytes: fmtBytes(bytes) })]
          .filter(Boolean).join(' · ');
      },
    });
    signal?.throwIfAborted();
    const files = result.files || [result];
    if (!files.length) throw new Error(t('exp.none'));
    const named = files.map((file, i) => {
      const start = chosen[file.firstPart]?.s ?? file.startTimeMs ?? a;
      const name = files.length > 1
        ? `${base}_p${i + 1}_${fmtStamp(start)}.mkv`
        : `${base}_${fmtStamp(a)}.mkv`;
      const url = URL.createObjectURL(file.blob);
      download(url, name);
      setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
      return { ...file, name };
    });
    const gaps = (result.failed || []).map((f) => ({
      from: chosen[f.part]?.s, partial: f.partial, msg: f.error?.message || '',
    }));
    return { ...result, files: named, gaps };
  }

  function planExport(recs, a, b) {
    const nonOverlapping = (rows) => {
      let end = a;
      const parts = [];
      for (const r of rows) {
        const s = Math.max(end, r.start), e = Math.min(b, recStop(r));
        if (e > s) { parts.push({ r, s, e }); end = e; }
      }
      return parts;
    };
    const sorted = recs.slice().sort((x, y) => x.start - y.start);
    const continuous = nonOverlapping(sorted.filter((r) => r.type === 'continuous'));
    const other = nonOverlapping(sorted.filter((r) => r.type !== 'continuous'));
    const parts = [...continuous];
    let i = 0;
    for (const { r, s, e } of other) {
      let start = s;
      while (i < continuous.length && continuous[i].e <= start) i++;
      while (i < continuous.length && continuous[i].s < e) {
        const cut = continuous[i];
        if (cut.s > start) parts.push({ r, s: start, e: cut.s });
        start = Math.max(start, cut.e);
        if (start >= e) break;
        i++;
      }
      if (start < e) parts.push({ r, s: start, e });
    }
    return parts.sort((x, y) => x.s - y.s);
  }

  /** Names the recordings that are missing or cut in a merged export; '' without any. */
  function gapText(gaps) {
    if (!gaps.length) return '';
    return t('exp.gaps', { n: gaps.length, list: gaps.slice(0, 3).map((g) => fmtDateTime(g.from)).join(', ') + (gaps.length > 3 ? ' …' : ''), msg: gaps[0].msg });
  }

  async function doExport(a, requestedEnd) {
    if (exportAbort) return;
    const b = Math.min(requestedEnd, nowCamera());
    if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) { toast(t('exp.invalidRange'), true); return; }

    const includeAudio = $('expAudio').checked !== false;
    const manual = state.manualRecording;
    let channels;
    if (manual) {
      channels = state.channel != null ? [state.channel] : [];
      if (!channels.length) { toast(t('tile.empty'), true); return; }
    } else {
      channels = selectedExportChannels();
      if (!channels.length) { toast(t('exp.noChannels'), true); return; }
    }

    const name = [hostLabel(), ($('expName').value.trim() || 'export').replace(/[^\w.-]+/g, '_')].join('_');
    const request = new AbortController();
    const { signal } = request;
    exportAbort = request;
    $('btnExport').disabled = $('btnClearSel').disabled = true;
    $('btnCancelExport').classList.remove('hidden');
    $('expInfo').textContent = t('exp.checking');
    clearExportHint();
    const outcomes = [];
    try {
      for (let i = 0; i < channels.length; i++) {
        const channel = channels[i];
        const single = channels.length === 1;
        const label = single ? '' : channelName(channel);
        try {
          if (!single) {
            $('expInfo').textContent = t('exp.channelProgress', {
              i: i + 1, n: channels.length, msg: t('exp.checking'),
            });
          }
          const data = manual
            ? { recs: [manual], unknown: [], complete: true }
            : await listRecordings(a, b, { channel, signal });
          signal.throwIfAborted();
          if (!data.complete) throw new Error(t('err.incomplete'));
          const overlaps = (r) => r.start < b && recStop(r) > a;
          if (data.unknown.some(overlaps)) throw new Error(t('err.source'));
          const chosen = planExport(data.recs.filter(overlaps), a, b);
          if (!chosen.length) { outcomes.push({ channel, none: true }); continue; }
          if (chosen.some(({ r }) => !r.disk)) throw new Error(t('err.xml'));
          const source = sourceOfChannel(channel);
          const sourceTag = source === 'local' ? '' : `_${(sourceNameOf(source) || source).replace(/[^\w.-]+/g, '_')}`;
          const base = manual ? `${name}_recording${sourceTag}`
            : channels.length > 1 ? `${name}${sourceTag}_ch${channelInfo(channel).camera}` : `${name}${sourceTag}`;
          const clipChannel = manual ? t('video.manualSource') : (multiChannel() || source !== 'local') ? channelName(channel) : null;
          const duration = chosen.reduce((ms, c) => ms + c.e - c.s, 0);

          // One segment can come straight from the camera. Any range spanning
          // several recordings is merged; differing video parameters produce
          // one merged file per format, not one file per clip.
          let fileCount = 1;
          let gaps = [];
          if (chosen.length === 1 && includeAudio) {
            await exportDirect(chosen[0], base, signal, source);
          } else {
            try {
              const merged = await exportMerged(chosen, base, signal, clipChannel, { includeAudio, label, source });
              fileCount = merged.files.length;
              gaps = merged.gaps;
            } catch (e) {
              const incompatible = window.MkvConcat?.MkvConcatIncompatibleError;
              if (incompatible && e instanceof incompatible) throw new Error(t('exp.incompatible'));
              throw e;
            }
          }
          if (single) {
            const summary = fileCount > 1
              ? t('exp.files', { files: fileCount, d: fmtDuration(duration) })
              : t('exp.done', { d: fmtDuration(duration) });
            $('expInfo').textContent = [label, summary, gapText(gaps)].filter(Boolean).join(' · ');
            if (fileCount > 1) showExportHint();
          }
          outcomes.push({ channel, chosen, duration, files: fileCount, gaps });
        } catch (e) {
          if (signal.aborted) throw e;
          outcomes.push({ channel, error: e });
          if (single) throw e;
        }
      }
      signal.throwIfAborted();
      if (channels.length > 1) {
        const failed = outcomes.filter((o) => o.error);
        const done = outcomes.filter((o) => o.chosen);
        const duration = done.reduce((sum, o) => sum + o.duration, 0);
        const files = done.reduce((sum, o) => sum + o.files, 0);
        const problems = [
          ...failed.map((o) => t('exp.channelFailed', { name: channelName(o.channel), msg: o.error.message })),
          ...done.filter((o) => o.gaps.length).map((o) => `${channelName(o.channel)}: ${gapText(o.gaps)}`),
        ];
        $('expInfo').textContent = [
          done.length ? t('exp.channelDone', { n: done.length, f: files, d: fmtDuration(duration) })
            : failed.length ? '' : t('exp.none'),
          ...problems,
        ].filter(Boolean).join(' · ');
        if (done.some((o) => o.files > 1)) showExportHint();
      }
    } catch (e) {
      $('expInfo').textContent = signal.aborted ? t('exp.aborted') : t('exp.failed', { msg: e.message });
    } finally {
      request.abort();
      exportAbort = null;
      $('btnCancelExport').classList.add('hidden');
      $('btnClearSel').disabled = false;
      renderSelectionBar();
    }
  }

  // ------------------------------------------------------------ Network status

  const nowMs = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());

  function formatBitrate(bps) {
    if (!Number.isFinite(bps) || bps <= 0) return '';
    return bps >= 1e6 ? `${(bps / 1e6).toFixed(1)} Mbit/s` : `${Math.round(bps / 1e3)} kbit/s`;
  }

  /** media-stream-library reports one bitrate per track (video, audio). */
  function pipelineBitrate(pipeline) {
    const value = pipeline?.bitrate;
    const values = Array.isArray(value) ? value : [value];
    return values.reduce((sum, v) => sum + (Number(v) || 0), 0);
  }

  function totalBitrate() {
    return visibleTiles().reduce((sum, tile) => sum + pipelineBitrate(tile.pipeline), 0);
  }

  // ---- Stream info overlay ----------------------------------------------------

  let streamInfoOn = store.get('streamInfo') === '1';

  function trackValue(value, index) {
    const v = Array.isArray(value) ? value[index] : value;
    return Number(v) || 0;
  }

  /** Lines for one tile: resolution and frame rate, codec and bitrate, profile, audio. */
  function streamInfoLines(tile) {
    const video = tile.video;
    const info = tile.streamInfo;
    const fps = info && info.videoTrack >= 0 ? trackValue(tile.pipeline?.framerate, info.videoTrack) : 0;
    const lines = [
      video.videoWidth && video.videoHeight ? `${video.videoWidth}×${video.videoHeight}` : '',
      fps > 0 ? `${Math.round(fps)} fps` : '',
      info?.videoCodec || '',
      formatBitrate(pipelineBitrate(tile.pipeline)),
    ].filter(Boolean);
    if (!lines.length) lines.push('–');
    if (tile.mode === 'live') {
      const streamed = tile.streamed || {};
      if (streamed.auto) lines.push(t('info.profile.autoSize'));
      else {
        const name = streamed.profile || t('info.profile.default');
        lines.push(t(tile.profile && tile.profile !== 'auto' ? 'info.profile' : 'info.profile.auto', { name }));
      }
    } else {
      lines.push(t('info.recording'));
      // Where playback really started: requested, camera answer, stream clock (NTP).
      const hms = (ms) => (ms == null ? '–' : new Date(ms).toLocaleTimeString(window.I18N.lang || undefined));
      lines.push(t('info.sync', { req: hms(tile.startWall), cam: hms(tile.cameraStart), ntp: hms(tile.syncWall) }));
    }
    lines.push(audioEnabled(tile) && info?.audioCodec ? t('info.audio', { codec: info.audioCodec }) : t('info.audio.off'));
    return lines;
  }

  function updateStreamInfo() {
    for (const tile of state.tiles) {
      const el = $(tileId(tile, 'streamInfo'));
      if (!el) continue;
      const show = streamInfoOn && tile.visible && tile.channel != null && Boolean(tile.pipeline);
      el.classList.toggle('hidden', !show);
      if (show) el.textContent = streamInfoLines(tile).join('\n');
    }
    $('diagDetails')?.classList.toggle('hidden', !streamInfoOn);
  }

  function setStreamInfo(on) {
    streamInfoOn = on;
    store.set('streamInfo', on ? '1' : '0');
    document.querySelectorAll?.('#streamInfoSeg [data-info]').forEach((b) => {
      b.setAttribute('aria-pressed', String((b.dataset.info === 'on') === on));
    });
    updateStreamInfo();
    renderDeviceInfo();              // serial, firmware, clock and addresses need diagnostics
    if (on) { drawPipes(); updateDeviceLoad(); updatePing(); }
    else setPingWarning(null);       // no measurement, no stale warning
  }

  // ---- Camera load (diagnostics) ---------------------------------------------
  // The app's own process on the camera writes /proc figures to stats.json every
  // few seconds (see app/microvms); no VAPIX API reports CPU or memory.

  const LOAD_STALE = 15000;
  let loadPrev = null;          // previous stats sample, for rates
  let loadSeen = { t: null, at: 0 };
  let loadLatest = null;        // last plausible sample, for the outgoing remainder

  /** Percentages and rates from two consecutive samples of stats.json. */
  function deviceLoad(sample, prev) {
    const num = (v) => (Number.isFinite(Number(v)) && v !== null ? Number(v) : null);
    const cpu = num(sample.cpu);
    const total = num(sample.memTotal);
    const avail = num(sample.memAvailable);
    const temp = num(sample.temp);
    let txRate = null;
    if (prev && num(sample.t) > num(prev.t) && num(sample.tx) >= num(prev.tx)) {
      txRate = ((sample.tx - prev.tx) * 8) / ((sample.t - prev.t) / 100);
    }
    return {
      cpu: cpu == null ? null : cpu / 10,
      mem: total > 0 && avail != null ? (100 * (total - avail)) / total : null,
      load: num(sample.load1),
      cores: num(sample.cores) || 1,
      temp: temp == null ? null : (temp > 1000 ? temp / 1000 : temp),
      txRate,
    };
  }

  async function updateDeviceLoad() {
    if (!streamInfoOn) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    let sample = null;
    try {
      const res = await fetch(`stats.json?t=${Date.now()}`, { cache: 'no-store', credentials: credentialsMode() });
      if (res.ok) sample = await res.json();
    } catch (e) { /* no data from the camera */ }
    if (sample?.t == null) sample = null;
    const now = Date.now();
    if (sample && sample.t !== loadSeen.t) loadSeen = { t: sample.t, at: now };
    const fresh = sample && now - loadSeen.at < LOAD_STALE;
    const load = fresh ? deviceLoad(sample, loadPrev) : null;
    if (fresh) loadPrev = sample;
    renderDeviceLoad(load, now);
  }

  // The displayed rates are 15 s means; the dash speed follows the moving
  // average of the last 60 s: standstill at zero, slow up to 1 Mbit/s, linear
  // from 1 to 20 Mbit/s, fast above that.
  const AVG_WINDOW = 15 * 1000;
  const FLOW_WINDOW = 60 * 1000;
  const FLOW_CYCLE = 12;                // px per dash cycle (four on, eight off)
  const FLOW_SLOW = 8;                  // px per second up to 1 Mbit/s
  const FLOW_FAST = 68;                 // px per second from 20 Mbit/s (10 Mbit/s used to run this fast)
  const FLOW_SLOW_UNTIL = 1e6;
  const FLOW_FAST_FROM = 20e6;
  const FLOW_EASE = 0.45;               // seconds for a new speed to settle
  const avgHistory = { in: [], out: [] };
  const flowHistory = { in: [], out: [] };
  const flow = { in: { pos: 0, speed: 0, target: 0 }, out: { pos: 0, speed: 0, target: 0 } };
  let flowFrame = 0, flowPrev = 0;

  /** Target dash speed in px per second; zero when nothing moves. */
  function flowTarget(rate) {
    if (!(rate > 0)) return 0;
    if (rate <= FLOW_SLOW_UNTIL) return FLOW_SLOW;
    if (rate >= FLOW_FAST_FROM) return FLOW_FAST;
    return FLOW_SLOW + (FLOW_FAST - FLOW_SLOW)
      * (rate - FLOW_SLOW_UNTIL) / (FLOW_FAST_FROM - FLOW_SLOW_UNTIL);
  }

  /** Seconds per dash cycle at that speed; null when the dashes stand still. */
  function flowDuration(rate) {
    const px = flowTarget(rate);
    return px > 0 ? FLOW_CYCLE / px : null;
  }

  /**
   * Both links are one SVG in CSS pixels, so the right one can bend and the
   * dash pattern is the same on the straight run and in the curve. The script
   * sets the path once per layout; the values hang next to it as HTML.
   */
  function drawPipes() {
    const svg = typeof document.querySelector === 'function' ? document.querySelector('.diag-pipes') : null;
    if (!svg?.setAttribute) return;
    const box = svg.getBoundingClientRect ? svg.getBoundingClientRect() : null;
    const w = Math.max(80, Math.round(box?.width || 320));
    const h = Math.max(40, Math.round(box?.height || 108));
    svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    const cx = Math.round(w / 2);
    const ox = cx + 12;                 // both links leave the camera side by side
    const y = 64;                       // the branch's horizontal run, after a longer parallel stretch
    const r = 16;                       // the bend
    const end = Math.max(ox + r + 12, w - 24);
    // The icon sits at the end of the run; CSS keeps it on the bend's height.
    svg.parentElement?.style?.setProperty('--branch-y', `${y}px`);
    const inPath = `M${cx} 0V${h}`;
    const outPath = `M${ox} 0V${y - r}Q${ox} ${y} ${ox + r} ${y}H${end}`;
    for (const [id, d] of [['diagBodyIn', inPath], ['diagBodyOut', outPath],
      ['diagPipeIn', inPath], ['diagPipeOut', outPath]]) {
      document.getElementById(id)?.setAttribute('d', d);
    }
  }

  function setDash(kind, offset) {
    document.getElementById(kind === 'in' ? 'diagPipeIn' : 'diagPipeOut')
      ?.setAttribute('stroke-dashoffset', String(-Math.round(offset * 100) / 100));
  }

  /**
   * Ease both dash speeds towards their target and advance the pattern. The
   * easing is why a new bitrate does not jolt the dashes: the speed follows
   * the 60 s mean instead of replacing the running animation.
   */
  function flowStep(dt) {
    let moving = false;
    for (const kind of ['in', 'out']) {
      const f = flow[kind];
      f.speed += (f.target - f.speed) * (dt > 0 ? 1 - Math.exp(-dt / FLOW_EASE) : 0);
      if (Math.abs(f.target - f.speed) < 0.02) f.speed = f.target;
      f.pos = (f.pos + f.speed * dt) % FLOW_CYCLE;
      setDash(kind, f.pos);
      // A fresh target keeps the loop alive even before the first step.
      if (f.speed > 0.02 || f.target > 0.02) moving = true;
    }
    return moving;
  }

  function flowTick(now) {
    flowFrame = 0;
    const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const calm = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
    const sheet = document.getElementById('inspector');
    const closed = sheet && !sheet.classList.contains('open');
    if (!streamInfoOn || hidden || calm || closed) { flowPrev = 0; return; }
    const dt = flowPrev ? Math.min(0.2, (now - flowPrev) / 1000) : 0;
    flowPrev = now;
    if (flowStep(dt) && typeof requestAnimationFrame === 'function') {
      flowFrame = requestAnimationFrame(flowTick);
    } else {
      flowPrev = 0;
    }
  }

  function startFlow() {
    if (flowFrame || typeof requestAnimationFrame !== 'function') return;
    flowPrev = 0;
    flowFrame = requestAnimationFrame(flowTick);
  }

  /** The camera's whole outgoing traffic (streams here, NAS, other viewers). */
  function outgoingRate() {
    return loadLatest?.txRate ?? null;
  }

  /** Traffic that is not this browser: the camera's outgoing total minus the streams here. */
  function remainingRate(incoming = totalBitrate() + downloadRate(), outgoing = outgoingRate()) {
    return outgoing == null ? null : Math.max(0, outgoing - incoming);
  }

  /** Mean of the finite samples in the 15 s display window; null without data. */
  function averageRate(kind) {
    const values = avgHistory[kind].map((sample) => sample.v).filter(Number.isFinite);
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  }

  /** Add one sample to the 15 s display window and return its mean. */
  function sampleRate(kind, rate, now = Date.now()) {
    const list = avgHistory[kind];
    list.push({ t: now, v: Number.isFinite(rate) ? rate : null });
    while (list.length && list[0].t < now - AVG_WINDOW) list.shift();
    return averageRate(kind);
  }

  /** Mean of the samples in the last 60 s drives the moving dashes. */
  function recordFlow(kind, rate, now = Date.now()) {
    const list = flowHistory[kind];
    list.push({ t: now, v: Number.isFinite(rate) ? rate : 0 });
    while (list.length && list[0].t < now - FLOW_WINDOW) list.shift();
    const mean = list.reduce((sum, s) => sum + s.v, 0) / list.length;
    flow[kind].target = flowTarget(mean);
    startFlow();
  }

  /** Files fetched from the camera (exports, snapshots) in the last 15 s, by arrival. */
  const downloadLog = [];

  function recordDownload(bytes, now = Date.now()) {
    if (!(bytes > 0)) return;
    downloadLog.push({ t: now, bytes });
    while (downloadLog.length && downloadLog[0].t < now - AVG_WINDOW) downloadLog.shift();
  }

  /** Mean download rate in bit/s over the same 15 s window as the stream figure. */
  function downloadRate(now = Date.now()) {
    const bytes = downloadLog.reduce((sum, s) => sum + (s.t >= now - AVG_WINDOW ? s.bytes : 0), 0);
    return bytes * 8 * 1000 / AVG_WINDOW;
  }

  function renderOutgoing(rate = averageRate('out')) {
    const el = $('devTx');
    if (!el) return;
    el.textContent = rate == null ? t('net.out.none') : t('net.out.rate', { rate: formatBitrate(rate) || '0 kbit/s' });
  }

  // The lamp beside a figure is green while comfortable, orange near the limit
  // and red beyond it; a missing value stays gray instead of claiming "ok".
  const LOAD_LEVELS = {
    temp: [70, 80],        // °C, the camera's internal sensor
    cpu: [70, 90],         // percent
    mem: [75, 90],         // percent
    load: [0.7, 1],        // 1-minute load average per core
  };

  function setLed(id, value, warn, bad) {
    const el = $(id);
    if (!el) return;
    const v = Number.isFinite(value) ? value : null;
    el.classList.toggle('warn', v != null && v >= warn && v < bad);
    el.classList.toggle('bad', v != null && v >= bad);
    el.classList.toggle('unknown', v == null);
  }

  function renderDeviceLoad(load, now = Date.now()) {
    loadLatest = load;
    $('deviceLoadMissing')?.classList.toggle('hidden', Boolean(load));
    $('deviceLoadData')?.classList.toggle('hidden', !load);
    recordNet('cpu', load?.cpu ?? null, now);
    recordNet('mem', load?.mem ?? null, now);
    sampleRate('out', load?.txRate ?? null, now);   // one sample per stats update
    renderOutgoing();
    if (!load) return;
    setLed('devTempLed', load.temp, ...LOAD_LEVELS.temp);
    setLed('devCpuLed', load.cpu, ...LOAD_LEVELS.cpu);
    setLed('devMemLed', load.mem, ...LOAD_LEVELS.mem);
    setLed('devLoadLed', load.load == null ? null : load.load / load.cores, ...LOAD_LEVELS.load);
    const pct = (v) => (v == null ? '–' : `${Math.round(v)} %`);
    $('devCpu').textContent = pct(load.cpu);
    $('devMem').textContent = pct(load.mem);
    $('devLoadAvg').textContent = load.load == null ? '–' : t('load.avg', { load: load.load.toFixed(2), cores: load.cores });
    $('devTemp').textContent = load.temp == null ? '–' : `${Math.round(load.temp)} °C`;
  }

  function updateBandwidth() {
    followTileSizes();
    updateStreamInfo();
    visibleTiles().forEach(rememberFrameRate);
    if (!streamInfoOn) return;
    const now = Date.now();
    const downloads = downloadRate(now);
    const incoming = totalBitrate() + downloads;
    const outgoing = outgoingRate();
    // Stream mean and download mean share the same 15 s window.
    const shown = (sampleRate('in', totalBitrate(), now) || 0) + downloads;
    $('netRate').textContent = shown > 0
      ? t('net.rate', { rate: formatBitrate(shown) })
      : t('net.rate.none');
    recordFlow('in', incoming, now);
    recordFlow('out', remainingRate(incoming, outgoing), now);
    renderOutgoing();
  }

  async function pingOnce(method) {
    const signal = typeof AbortSignal !== 'undefined' && AbortSignal.timeout
      ? AbortSignal.timeout(3000)
      : undefined;
    const start = nowMs();
    const res = await fetch(`ping.txt?t=${Date.now()}`, {
      method, cache: 'no-store', credentials: credentialsMode(), signal,
    });
    if (!res.ok) throw new Error(`${method} ${res.status}`);
    return Math.max(0, Math.round(nowMs() - start));
  }

  /**
   * CPU and memory of the last three minutes, drawn as small sparks inside the
   * camera card. A missing sample is stored as null and leaves a gap.
   */
  const NET_WINDOW = 3 * MIN;
  const netHistory = { cpu: [], mem: [] };
  const PING_WARN_MS = 250;

  /** Slow connection: mark the settings icon, the diagnostics switch and the ping value. */
  function setPingWarning(ms) {
    const slow = ms != null && ms > PING_WARN_MS;
    const text = slow ? t('net.slow', { ms }) : '';
    for (const id of ['pingWarnTop', 'pingWarnDiag', 'pingWarn']) {
      const el = $(id);
      if (!el) continue;
      el.classList.toggle('hidden', !slow);
      if (!slow) continue;
      // Only the app's tooltip: a native title would pop up a second one.
      setTip(el, text);
    }
  }

  function recordNet(kind, value, now = Date.now()) {
    const list = netHistory[kind];
    list.push({ t: now, v: value });
    while (list.length && list[0].t < now - NET_WINDOW) list.shift();
    renderNetGraph(kind, now);
  }

  /** SVG path of samples over a fixed window ending at `now`; null values break the line. */
  function sparkPath(all, now, width, height, floor) {
    const samples = all.filter((s) => s.t >= now - NET_WINDOW && s.t <= now);
    const values = samples.filter((s) => s.v != null).map((s) => s.v);
    const max = Math.max(floor, ...values) * 1.15;
    const x = (time) => (width * (time - (now - NET_WINDOW)) / NET_WINDOW).toFixed(1);
    const y = (v) => (height - (height * v) / max).toFixed(1);
    let line = '', area = '', run = [];
    const flush = () => {
      if (!run.length) return;
      const pts = run.length === 1 ? [{ ...run[0], t: run[0].t - 2000 }, run[0]] : run;   // a lone sample: a short dash
      line += pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.t)},${y(p.v)}`).join('');
      area += `M${x(pts[0].t)},${height}${pts.map((p) => `L${x(p.t)},${y(p.v)}`).join('')}L${x(pts[pts.length - 1].t)},${height}Z`;
      run = [];
    };
    for (const sample of samples) {
      if (sample.v == null) flush(); else run.push(sample);
    }
    flush();
    return { line, area };
  }

  const NET_GRAPH = {
    cpu: { id: 'devCpuGraph', floor: 100 },     // percent: a fixed 0-100 scale
    mem: { id: 'devMemGraph', floor: 100 },
  };
  function renderNetGraph(kind, now = Date.now()) {
    const svg = $(NET_GRAPH[kind].id);
    if (!svg?.querySelector) return;
    const { line, area } = sparkPath(netHistory[kind], now, 300, 48, NET_GRAPH[kind].floor);
    svg.querySelector('.spark-line')?.setAttribute('d', line);
    svg.querySelector('.spark-area')?.setAttribute('d', area);
  }

  async function updatePing() {
    if (!streamInfoOn) return;       // connection figures are fetched only with diagnostics on
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const el = $('netPing');
    let ms = null;
    try {
      ms = await pingOnce('HEAD');
    } catch (e) {
      try { ms = await pingOnce('GET'); } catch (err) { /* no answer: a gap in the graph */ }
    }
    el.textContent = ms == null ? t('net.ping.none') : t('net.ping', { ms });
    setPingWarning(ms);
  }

  // ------------------------------------------------------------ Status

  async function loadDeviceInfo() {
    try {
      const res = await fetch('/axis-cgi/basicdeviceinfo.cgi', {
        method: 'POST',
        credentials: credentialsMode(),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiVersion: '1.0', method: 'getAllUnrestrictedProperties' }),
      });
      const j = await res.json();
      const p = (j.data && j.data.propertyList) || {};
      // deviceName also titles merged exports.
      $('deviceName').textContent = [p.ProdShortName || p.ProdNbr, p.SerialNumber].filter(Boolean).join(' · ');
      Object.assign(state.device, {
        model: p.ProdFullName || p.ProdShortName || p.ProdNbr || '',
        serial: p.SerialNumber || '',
        firmware: p.Version || '',
      });
    } catch (e) { /* optional */ }
    renderDeviceInfo();
    await loadNetworkInfo();
  }

  const unique = (list) => [...new Set(list.filter(Boolean))];

  /**
   * Addresses for the settings sheet. The network API may need operator rights;
   * then the Network parameters, and at least the address this browser uses.
   */
  async function loadNetworkInfo() {
    let ipv4 = [], ipv6 = [], hostname = '';
    try {
      const res = await fetch('/axis-cgi/network_settings.cgi', {
        method: 'POST',
        credentials: credentialsMode(),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiVersion: '1.0', method: 'getNetworkInfo' }),
      });
      if (res.ok) {
        const data = (await res.json())?.data || {};
        hostname = data.system?.hostname?.hostname || '';
        for (const device of data.devices || []) {
          ipv4.push(...(device.IPv4?.addresses || []).map((a) => a.address));
          ipv6.push(...(device.IPv6?.addresses || []).map((a) => a.address));
        }
      }
    } catch (e) { /* try the parameters */ }
    if (!ipv4.length && !ipv6.length) {
      try {
        const p = await fetchParams('Network');
        ipv4.push(p['root.Network.eth0.IPAddress'] || p['root.Network.IPAddress']);
        ipv6.push(...(p['root.Network.eth0.IPv6.IPAddresses'] || '').split(/[\s,]+/));
        hostname = hostname || p['root.Network.HostName'] || '';
      } catch (e) { /* not readable for this user */ }
    }
    const host = (typeof location !== 'undefined' && location.hostname) || '';
    if (!ipv4.length && /^\d+\.\d+\.\d+\.\d+$/.test(host)) ipv4.push(host);
    if (!ipv6.filter(Boolean).length && host.includes(':')) ipv6.push(host.replace(/^\[|\]$/g, ''));
    Object.assign(state.device, { ipv4: unique(ipv4), ipv6: unique(ipv6), hostname });
    renderDeviceInfo();
  }

  // ---- Computer clock vs. camera clock -----------------------------------------
  // "Now" comes from the camera clock: recordings, seeks and the picture overlay all
  // use it. The measured offset keeps this computer's clock in sync (checkClock),
  // and a note in the settings warns when the two clocks differ by more than 1 s.

  const CLOCK_TOLERANCE = 1000;
  const CLOCK_CHECK_EVERY = 30 * MIN;
  let clockWarned = false;

  /** Camera time (ms, whole seconds) from the VAPIX time API, else from an HTTP Date header. */
  async function cameraNow() {
    try {
      const res = await fetch('/axis-cgi/time.cgi', {
        method: 'POST', credentials: credentialsMode(), cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiVersion: '1.0', method: 'getDateTimeInfo' }),
      });
      if (res.ok) {
        const j = await res.json();
        const ms = Date.parse(j?.data?.dateTime || '');
        if (Number.isFinite(ms)) return ms;
      }
    } catch (e) { /* fall back to the Date header */ }
    try {
      const res = await fetch(`ping.txt?t=${Date.now()}`, { method: 'HEAD', cache: 'no-store', credentials: credentialsMode() });
      const ms = Date.parse(res.headers?.get?.('Date') || '');
      if (Number.isFinite(ms)) return ms;
    } catch (e) { /* no camera time */ }
    return null;
  }

  /**
   * Offset of the computer clock against the camera (positive: the computer is ahead).
   * The camera reports whole seconds, so the true camera time lies in [t, t + 1 s);
   * together with half the round trip that is the measurement uncertainty.
   */
  function clockOffset(camera, sentAt, receivedAt) {
    const offset = (sentAt + receivedAt) / 2 - (camera + 500);
    const uncertainty = 500 + (receivedAt - sentAt) / 2;
    return { offset, uncertainty, off: Math.abs(offset) - uncertainty > CLOCK_TOLERANCE };
  }

  async function checkClock() {
    const sentAt = Date.now();
    const camera = await cameraNow();
    const receivedAt = Date.now();
    if (camera == null) return;
    const result = clockOffset(camera, sentAt, receivedAt);
    // From here on "now" is camera time: recordings, seeks and the timeline follow it.
    state.clockOffset = Math.round(result.offset);
    // The live view shows the camera's day (also right after midnight).
    if (timelineCompact()) showToday();
    const seconds = Math.round(Math.abs(result.offset) / 1000);
    // Whole seconds only: the camera reports whole seconds, a decimal would claim more
    // precision than the measurement has.
    state.device.clock = result.off
      ? t(result.offset > 0 ? 'clock.ahead' : 'clock.behind', { s: seconds })
      : t('clock.ok');
    state.device.clockOff = result.off;
    renderDeviceInfo();
    if (result.off && !clockWarned) {
      clockWarned = true;
      toast(t(result.offset > 0 ? 'clock.warnAhead' : 'clock.warnBehind', { s: seconds }), true);
    }
    if (!result.off) clockWarned = false;
  }

  function renderDeviceInfo() {
    const d = state.device;
    const box = $('deviceInfo');
    box.replaceChildren();
    // Model and host name identify the camera; the rest is diagnostic detail.
    const rows = [['device.model', d.model]];
    if (streamInfoOn) rows.push(['device.serial', d.serial], ['device.firmware', d.firmware], ['device.clock', d.clock]);
    rows.push(['device.hostname', d.hostname]);
    if (streamInfoOn) rows.push(['device.ipv4', d.ipv4?.join('\n')], ['device.ipv6', d.ipv6?.join('\n')]);
    for (const [key, value] of rows) {
      if (!value) continue;
      const term = document.createElement('dt');
      term.textContent = t(key);
      const detail = document.createElement('dd');
      detail.textContent = value;
      if (key === 'device.clock' && d.clockOff) detail.classList.add('warn');
      box.appendChild(term);
      box.appendChild(detail);
    }
  }

  /**
   * The disk the storage figure describes: a present SD card wins, then a
   * working disk, then whatever the camera listed.
   */
  function mainDisk() {
    const sd = state.disks?.find((d) => d.id === 'SD_DISK');
    return (sd && sd.status !== 'disconnected' ? sd : null)
      || state.disks?.find((d) => d.status === 'ok')
      || state.disks?.[0];
  }

  /**
   * True only when the camera reported its disks and none can hold recordings:
   * no SD card in the slot (reported as disconnected) and no other storage. An
   * unknown or forbidden disk status never hides the archive; the recording
   * list still decides then.
   */
  function noArchiveStorage() {
    // External sources may have recordings even when the local camera has no
    // storage; their own disks decide during archive access.
    if (state.sources.length > 0) return false;
    if (state.storageState !== 'ready') return false;
    const disk = mainDisk();
    return !disk || (disk.id === 'SD_DISK' && disk.status === 'disconnected');
  }

  function renderStorageMeter() {
    const nameEl = $('storageDiskName');
    const usedEl = $('storageUsed');
    const fill = $('storageFill');
    const lock = $('storageLock');
    const lockIcon = $('storageLockIcon');
    const bar = $('storageBar');
    const none = $('storageNone');
    const disk = mainDisk();
    // No SD card in the slot (reported as disconnected) or no disk at all:
    // a notice replaces the lock and the fill meter.
    const noCard = noArchiveStorage();
    // The disk is one figure among the load facts, so its dot carries the state:
    // red when it cannot take recordings, orange while it is unencrypted.
    const sick = !disk || !writableDisk(disk);
    const unencrypted = Boolean(disk && disk.encryptionKnown && !disk.encrypted);
    $('storageLed')?.classList.toggle('bad', sick);
    $('storageLed')?.classList.toggle('warn', !sick && unencrypted);
    none?.classList.toggle('hidden', !noCard);
    bar?.classList.toggle('hidden', noCard || !disk);
    if (noCard) {
      nameEl.textContent = disk ? diskName(disk.id) : t('storage.sd');
      usedEl.textContent = '';
      fill.style.width = '0%';
      fill.classList.remove('warn', 'critical');
      lock.classList.add('hidden');
      $('storageStatus').textContent = '';
      return;
    }
    if (!disk) {
      nameEl.textContent = t('storage.none');
      usedEl.textContent = '';
      fill.style.width = '0%';
      fill.classList.remove('warn', 'critical');
      lock.classList.add('hidden');
      return;
    }
    const total = Number.isFinite(disk.total) ? disk.total : 0;
    const free = Number.isFinite(disk.free) ? disk.free : 0;
    const pct = total > 0 ? Math.max(0, Math.min(100, ((total - free) / total) * 100)) : 0;
    nameEl.textContent = diskName(disk.id);
    usedEl.textContent = total > 0 ? t('storage.used', {
      used: ((total - free) / 1024 / 1024).toFixed(1),
      total: (total / 1024 / 1024).toFixed(1),
    }) : '';
    fill.style.width = `${pct.toFixed(1)}%`;
    fill.classList.toggle('warn', pct >= 85 && pct < 95);
    fill.classList.toggle('critical', pct >= 95);
    const known = disk.encryptionKnown;
    lock.classList.toggle('hidden', !known);
    lock.classList.toggle('encrypted', known && disk.encrypted);
    lock.classList.toggle('unencrypted', known && !disk.encrypted);
    lockIcon.setAttribute('href', disk.encrypted ? '#ic-lock' : '#ic-lock-open');
    const lockText = t(disk.encrypted ? 'storage.encrypted' : 'storage.unencrypted');
    lock.setAttribute('aria-label', lockText);
    lock.setAttribute('data-tip', lockText);   // the app's tooltip; no native title
  }

  async function loadStorage() {
    try {
      const doc = await fetchXml('/axis-cgi/disks/list.cgi?diskid=all');
      state.disks = Array.from(xmlElement(doc, 'disks').getElementsByTagName('disk'), (d) => ({
        id: d.getAttribute('diskid'),
        name: d.getAttribute('name'),
        status: (d.getAttribute('status') || '').toLowerCase(),
        total: Number(d.getAttribute('totalsize')),   // kB
        free: Number(d.getAttribute('freesize')),     // kB
        locked: /^(yes|true)$/i.test(d.getAttribute('locked') || ''),
        readOnly: /^(yes|true)$/i.test(d.getAttribute('readonly') || ''),
        full: /^(yes|true)$/i.test(d.getAttribute('full') || ''),
        cleanup: d.getAttribute('cleanuppolicy'),
        encrypted: /^(yes|true)$/i.test(d.getAttribute('diskencrypted') || ''),
        encryptionKnown: d.getAttribute('diskencrypted') != null
          || d.getAttribute('diskencryptionenabled') != null,
        encryptionEnabled: /^(yes|true)$/i.test(
          d.getAttribute('diskencryptionenabled') || d.getAttribute('encryptionenabled') || ''),
      })).filter((d) => d.id);
      state.storageState = 'ready';
      const gb = (kb) => (kb / 1024 / 1024).toFixed(1);
      const connected = state.disks.filter((d) => d.status && d.status !== 'disconnected');
      const statusOf = (d) => (d.status !== 'ok' ? d.status : t(writableDisk(d) ? 'storage.ready' : 'storage.notWritable'));
      // The meter above already names the main disk and its usage. A plain
      // "ready" is what the green dot says, so the line only carries problems
      // (and, with several disks, the short overview).
      const status = connected.length === 1 ? statusOf(connected[0])
        : connected.map((d) => `${diskName(d.id)}: ${statusOf(d)}${d.total > 0
          ? ' · ' + t('storage.used', { used: gb(d.total - d.free), total: gb(d.total) }) : ''}`).join(' · ');
      $('storageStatus').textContent = status === t('storage.ready') ? '' : status;
    } catch (e) {
      state.disks = null;
      state.storageState = e.status === 401 || e.status === 403 ? 'forbidden' : 'unknown';
      const text = t(state.storageState === 'forbidden' ? 'storage.forbidden' : 'storage.unavailable');
      $('storageStatus').textContent = text;
    }
    renderStorageMeter();
    // Without storage there is nothing to play: take the archive UI away, return
    // any held playback to live, and let the disabled Archive button explain it.
    const noStore = noArchiveStorage();
    document.body?.classList?.toggle('no-storage', noStore);
    if (noStore && state.selectMode) setSelectMode(false);   // the export range lost its timeline
    if (noStore && visibleTiles().some((tile) => tile.mode !== 'live')) goLiveAll();
    updateModeUi(activeTile());
  }

  const writableDisk = (d) => d.status === 'ok' && !d.locked && !d.readOnly && (!d.full || d.cleanup === 'fifo');
  const diskName = (id) => id === 'SD_DISK' ? t('storage.sd') : (state.disks?.find((d) => d.id === id)?.name || id);
  let activeRequest;

  /** Which visible channels the camera records right now (red dot in the tile tab). */
  async function refreshActiveRecording() {
    if (!access.archive) return;
    activeRequest?.abort();
    const request = new AbortController();
    activeRequest = request;
    const channels = [...new Set([state.channel, ...timelineChannels()].filter((c) => c != null))];
    if (!channels.length) return;
    try {
      const now = nowCamera();
      const groups = new Map();
      for (const c of channels) {
        const source = sourceOfChannel(c);
        if (!groups.has(source)) groups.set(source, []);
        groups.get(source).push(c);
      }
      await Promise.all([...groups.entries()].map(async ([source, list]) => {
        const { rows } = await listRecordingRows(now - 5 * MIN, now, { signal: request.signal, source, background: true });
        if (!request.signal.aborted) noteRecordingNow(rows, list, now);
      }));
    } catch (e) {
      if (request.signal.aborted) return;
      channels.forEach((c) => state.recordingNow.delete(c));
    }
    updateAllTileUi();
  }


  // ------------------------------------------------------------ Sources admin UI

  /** A bare host or IP gets https:// automatically; an explicit scheme is kept. */
  function normalizeSourceUrl(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    if (/^https:\/\//i.test(raw)) return `https://${raw.slice(8)}`;
    if (/^http:\/\//i.test(raw)) return `http://${raw.slice(7)}`;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return raw;
    return `https://${raw}`;
  }

  async function loadLocalRole() {
    try {
      const res = await fetch('/axis-cgi/usergroup.cgi', { credentials: credentialsMode(), cache: 'no-store' });
      if (!res.ok) return;
      const lines = String(await res.text()).split(/\r?\n/);
      const groups = (lines[1] || '').toLowerCase().split(/[\s,]+/).filter(Boolean);
      state.localRole = {
        admin: groups.includes('admin'),
        operator: groups.includes('admin') || groups.includes('operator'),
        viewer: true,
      };
    } catch (e) { /* stays non-admin */ }
  }

  /** Returns false when the hub did not answer; the known sources then stay. */
  async function loadSources() {
    try {
      const res = await fetch('/local/microvms/sources.cgi',
        { credentials: credentialsMode(), cache: 'no-store', signal: withTimeout() });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      const data = await res.json();
      const before = new Map(state.sources.map((src) => [src.id, src]));
      state.sources = (Array.isArray(data?.sources) ? data.sources : []).map((src) => {
        const { detailsLoaded, detailsLoading } = before.get(src.id) || {};
        return Object.assign(before.get(src.id) || {}, src, { detailsLoaded, detailsLoading });
      });
      state.sourcesAvailable = true;
      return true;
    } catch (e) {
      if (!state.sources.length) state.sourcesAvailable = false;
      return false;
    }
  }

  const sourceSignature = () => state.sources.map((s) => `${s.id} ${s.slot} ${s.channels} ${s.url} ${s.name}`).join('\n');

  /** Another browser may have changed the sources; a source that was offline may be back. */
  async function pollSources() {
    if (document.visibilityState === 'hidden' || state.renamingBusy) return;
    const before = sourceSignature();
    if (!(await loadSources())) return;
    if (sourceSignature() !== before) {
      composeChannels();
      if (!state.renamingSource) renderSources();
      document.dispatchEvent(new CustomEvent('microvms:sources'));
    } else if ($('hubDialog')?.open && !state.renamingSource) renderSources();
    for (const src of state.sources) if (!src.detailsLoaded) loadSourceDetails(src);
  }

  const SOURCE_ERRORS = new Set([
    'invalid', 'limit', 'url', 'auth', 'tls', 'unreachable', 'timeout',
    'firmware', 'account', 'ntp', 'http', 'storage', 'busy', 'duplicate', 'failed',
  ]);
  function sourceErrorText(err) {
    const code = err?.error || err?.message || 'failed';
    return SOURCE_ERRORS.has(code) ? t(`sources.error.${code}`) : t('sources.error.failed', { msg: code });
  }

  const NTP_ERRORS = new Set(['bind', 'address', 'ntp', 'auth', 'tls', 'unreachable', 'timeout', 'http']);
  function ntpErrorText(code) {
    return NTP_ERRORS.has(code) ? t(`sources.ntpError.${code}`) : t('sources.error.failed', { msg: code || '?' });
  }

  function hubAllowed() {
    return state.localRole.admin && state.sourcesAvailable;
  }

  const CLOCK_WARN_MS = 3000;     // below that the shared timeline still fits

  function renderSources() {
    const section = $('sourcesSetting');
    const box = $('sourcesList');
    const hubBtn = $('btnHub');
    hubBtn?.classList.toggle('hidden', !hubAllowed());
    if (!section || !box) return;
    section.classList.toggle('hidden', !hubAllowed());
    if (!hubAllowed()) return;
    box.replaceChildren();
    if (state.renamingSource && !state.sources.some((src) => src.id === state.renamingSource)) {
      state.renamingSource = null;
    }
    for (const src of state.sources) {
      const row = document.createElement('div');
      row.className = 'source-row';
      if (state.renamingSource === src.id) {
        const input = document.createElement('input');
        input.className = 'grow';
        input.maxLength = 64;
        input.autocomplete = 'off';
        input.value = src.name;
        state.renameInput = input;
        const saveName = async () => {
          if (state.renamingBusy) return;
          const name = input.value.trim();
          if (!name) { input.focus?.(); return; }
          state.renamingBusy = true;
          const ok = await sourceEdit({ op: 'rename', id: src.id, name }, 'sources.renamed');
          state.renamingBusy = false;
          if (ok) { state.renamingSource = null; renderSources(); }
        };
        input.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault?.(); saveName(); }
          if (ev.key === 'Escape') { state.renamingSource = null; renderSources(); }
        });
        const save = document.createElement('button');
        save.type = 'button';
        save.className = 'pill accent';
        save.textContent = t('sources.save');
        save.addEventListener('click', saveName);
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'pill';
        cancel.textContent = t('sources.cancel');
        cancel.addEventListener('click', () => { state.renamingSource = null; renderSources(); });
        row.appendChild(input);
        row.appendChild(save);
        row.appendChild(cancel);
        box.appendChild(row);
        continue;
      }
      const info = document.createElement('div');
      info.className = 'source-info';
      const title = document.createElement('strong');
      title.textContent = src.name;
      info.appendChild(title);
      const detail = document.createElement('span');
      detail.className = 'muted';
      const stateText = src.online === true ? t('sources.online')
        : src.online === false ? t('sources.offline') : t('sources.unknown');
      const parts = [src.url, src.model, src.firmware ? `AXIS OS ${src.firmware}` : '', stateText,
        src.lastError ? `${t('sources.lastError')}: ${src.lastError}` : ''];
      if (src.ntpConfigured === false) {
        parts.push(src.ntpError ? t('sources.ntpFailed', { reason: ntpErrorText(src.ntpError) })
          : t('sources.ntpMissing'));
      }
      if (Math.abs(src.clockOffsetMs) >= CLOCK_WARN_MS) {
        parts.push(t('sources.clockOff', { s: Math.round(Math.abs(src.clockOffsetMs) / 1000) }));
      }
      detail.textContent = parts.filter(Boolean).join(' · ');
      info.appendChild(detail);
      row.appendChild(info);
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'pill';
      rename.textContent = t('sources.rename');
      rename.addEventListener('click', () => {
        state.renamingSource = src.id;
        renderSources();
        state.renameInput?.focus?.();
      });
      const test = document.createElement('button');
      test.type = 'button';
      test.className = 'pill';
      test.textContent = t('sources.test');
      test.addEventListener('click', () => sourceEdit({ op: 'test', id: src.id }, 'sources.tested'));
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'pill';
      remove.textContent = t('sources.remove');
      remove.addEventListener('click', () => {
        if (!window.confirm?.(t('sources.confirmRemove', { name: src.name }))) return;
        const n = state.markers.filter((m) => m.source === src.id && !m.draft).length;
        const markers = n > 0 && window.confirm?.(t('sources.confirmMarkers', { n, name: src.name }));
        sourceEdit({ op: 'delete', id: src.id, ...(markers ? { markers: '1' } : {}) }, 'sources.removed');
      });
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'pill';
      open.textContent = t('sources.open');
      open.addEventListener('click', () => window.open?.(src.url, '_blank', 'noopener'));
      row.appendChild(rename);
      row.appendChild(test);
      row.appendChild(open);
      row.appendChild(remove);
      box.appendChild(row);
    }
  }

  function discoveredConfigured(cam) {
    if (cam.configured) return true;
    let host = '';
    try { host = new URL(cam.url).hostname; } catch (e) { /* ignore */ }
    return Boolean(host) && state.sources.some((src) => {
      try { return new URL(src.url).hostname === host; } catch (e) { return false; }
    });
  }

  function renderDiscovered() {
    const box = $('discoveredList');
    if (!box) return;
    box.replaceChildren();
    for (const cam of state.discovered) {
      if (discoveredConfigured(cam)) continue;
      const row = document.createElement('div');
      row.className = 'source-row';
      const info = document.createElement('div');
      info.className = 'source-info';
      const title = document.createElement('strong');
      title.textContent = cam.name || cam.model || cam.ip;
      info.appendChild(title);
      const detail = document.createElement('span');
      detail.className = 'muted';
      detail.textContent = [cam.model, cam.firmware ? `AXIS OS ${cam.firmware}` : '', cam.serial, cam.ip]
        .filter(Boolean).join(' · ');
      info.appendChild(detail);
      row.appendChild(info);
      const use = document.createElement('button');
      use.type = 'button';
      use.className = 'pill accent';
      use.textContent = t('sources.use');
      use.addEventListener('click', () => {
        $('sourceName').value = cam.name || cam.model || cam.ip;
        $('sourceUrl').value = normalizeSourceUrl(cam.url || cam.ip);
        $('sourceRootPassword').value = '';
        $('sourceRootPassword').focus?.();
      });
      row.appendChild(use);
      box.appendChild(row);
    }
  }

  async function discoverCameras() {
    if (state.discoveryRunning) return;
    state.discoveryRunning = true;
    const status = $('discoverStatus');
    if (status) status.textContent = t('sources.scanning');
    try {
      const res = await fetch('/local/microvms/discover.cgi',
        { headers: { 'X-Requested-With': 'microvms' }, credentials: credentialsMode(), cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.discovered = Array.isArray(data?.cameras) ? data.cameras : [];
      if (status) status.textContent = '';
    } catch (e) {
      state.discovered = [];
      if (status) status.textContent = t('sources.scanFailed');
    }
    state.discoveryRunning = false;
    renderDiscovered();
  }

  function openHub() {
    const dialog = $('hubDialog');
    if (dialog?.showModal) dialog.showModal();
    else dialog?.classList.remove('hidden');
    renderSources();
    renderDiscovered();
    pollSources();                 // the state shown so far may be a minute old
  }

  function closeHub() {
    const dialog = $('hubDialog');
    if (dialog?.close) dialog.close();
    else dialog?.classList.add('hidden');
  }

  async function sourceEdit(fields, okKey) {
    const status = $('sourceStatus');
    if (status) status.textContent = t('sources.saving');
    try {
      const res = await fetch('/local/microvms/sources-edit.cgi', {
        method: 'POST',
        credentials: credentialsMode(),
        cache: 'no-store',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'microvms' },
        body: new URLSearchParams(fields).toString(),
      });
      let data = {};
      try { data = await res.json(); } catch (e) { /* not JSON */ }
      if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { error: data?.error, status: res.status });
      const created = fields.op === 'create' ? data && data.source : null;
      if (fields.op === 'rename') {
        // A name change must not reload channels, profiles or running streams.
        await loadSources();
        if (status) status.textContent = t(okKey);
        toast(t(okKey));
        renderDiscovered();
        for (const tile of state.tiles) renderTileMenu(tile);
        updateAllTileUi();
        resizeCanvas();
        document.dispatchEvent(new CustomEvent('microvms:sources'));
        return true;
      }
      if (fields.op === 'test') {
        await loadSources();
        if (status) status.textContent = t(okKey);
        toast(t(okKey));
        renderSources();
        return true;
      }
      if (created && created.ntpConfigured === false) {
        const reason = created.ntpError ? ntpErrorText(created.ntpError) : t('sources.ntpMissing');
        const text = t('sources.createdNtp', { reason });
        if (status) status.textContent = text;
        toast(text);
      } else {
        if (status) status.textContent = t(okKey);
        toast(t(okKey));
      }
      await loadSources();
      composeChannels();
      for (const src of state.sources) if (!src.detailsLoaded) loadSourceDetails(src);
      renderSources();
      renderDiscovered();
      document.dispatchEvent(new CustomEvent('microvms:sources'));
      refreshRecordings();
      refreshActiveRecording();
      return true;
    } catch (err) {
      if (status) status.textContent = sourceErrorText(err);
      toast(sourceErrorText(err), true);
      return false;
    }
  }

  $('sourceForm')?.addEventListener('submit', (ev) => {
    ev?.preventDefault?.();
    const name = $('sourceName')?.value.trim() || '';
    const url = normalizeSourceUrl($('sourceUrl')?.value);
    if (url) $('sourceUrl').value = url;
    const rootUser = $('sourceRootUser')?.value.trim() || 'root';
    const rootPassword = $('sourceRootPassword')?.value || '';
    if (!name || !url || !rootUser || !rootPassword) {
      $('sourceStatus').textContent = t('sources.error.invalid');
      return;
    }
    // Only clear after success: a firmware/login error must leave the inputs intact.
    sourceEdit({ op: 'create', name, url, root_user: rootUser, root_password: rootPassword }, 'sources.created')
      .then((ok) => { if (ok) $('sourceForm')?.reset?.(); });
  });

  $('btnHub')?.addEventListener('click', openHub);
  $('btnHubClose')?.addEventListener('click', closeHub);
  $('btnDiscover')?.addEventListener('click', discoverCameras);
  $('hubDialog')?.addEventListener('click', (ev) => {
    if (ev.target === $('hubDialog')) closeHub();
  });

  // ------------------------------------------------------------ Wiring

  $('btnLive').addEventListener('click', goLiveAll);
  // Archive from live: play from one minute ago; the timeline unfolds for scrubbing.
  $('btnArchive').addEventListener('click', () => {
    if (sharedTime().live) playAtAll(nowCamera() - MIN);
  });
  $('btnPause').addEventListener('click', togglePauseAll);
  $('btnLogin').addEventListener('click', login);
  $('btnBack').addEventListener('click', () => skipBackAll(SKIP));
  $('btnFrameBack').addEventListener('click', () => stepFrame(-1));
  $('btnFrameFwd').addEventListener('click', () => stepFrame(1));
  $('btnFwd').addEventListener('click', () => skipForwardAll(SKIP));
  $('btnPrevClip').addEventListener('click', () => stepClip(-1));
  $('btnNextClip').addEventListener('click', () => stepClip(1));
  $('btnRetryPlayback').addEventListener('click', retryPlaybackAll);
  async function takeSnapshot(tile = activeTile()) {
    if (tile.channel == null) return;
    if (tile.mode === 'live' && tile.pendingSeek == null && tile.streamStatus === 'playing') {
      const info = channelInfo(tile.channel);
      const p = new URLSearchParams({ camera: String(info.camera) });
      if (tile.resolution) p.set('resolution', tile.resolution);
      const suffix = (multiChannel() || info.source !== 'local') ? `_ch${info.camera}` : '';
      const label = info.source === 'local' ? hostLabel() : (sourceNameOf(info.source) || hostLabel()).replace(/[^\w.-]+/g, '_');
      const name = `${label}_snapshot${suffix}_${fmtStamp(nowCamera())}.jpg`;
      try {
        // Through the page, so the diagnostics count this download (ADR 0028).
        await downloadCameraFile(`/axis-cgi/jpg/image.cgi?${p}`, name, { source: info.source });
      } catch (e) {
        toast(t('ctl.snapshot.failed', { msg: e.message }), true);
      }
      return;
    }
    snapshotFromTile(tile);
  }

  // Rotating a tablet or resizing across the phone breakpoint switches between grid and pager.
  phoneQuery?.addEventListener?.('change', () => {
    const shared = sharedTime(activeTile());
    if (resolvedLayout() === state.layoutSize) {
      // Same grid: a phone stops the hidden tiles, a wider screen starts them again.
      for (const tile of state.tiles) {
        if (!tile.visible || tile.channel == null || tile === activeTile()) continue;
        if (onPhone()) stopPipeline(tile); else restoreTile(tile, shared);
      }
      return;
    }
    applyLayout();
    restoreSharedTime(shared);
    refreshRecordings();
    refreshActiveRecording();
  });

  function setLayout(value) {
    // The current layout again: nothing to do (no reconnect, no lost pause).
    if (String(value) === String(state.layout) && state.zoomTile == null) return;
    state.zoomTile = null;
    state.layout = value;
    store.set('layout', state.layout);
    keepStreams(applyLayout);
    refreshRecordings();
    refreshActiveRecording();
  }

  $('layoutSelect').addEventListener('change', (ev) => setLayout(ev.target.value));
  document.querySelectorAll?.('#layoutSeg [data-layout]').forEach((button) => {
    button.addEventListener('click', () => setLayout(button.dataset.layout));
  });

  function setInspector(open) {
    const panel = $('inspector');
    const pinnedBefore = document.body?.classList?.contains?.('inspector-open') && document.body.classList.contains('inspector-pinned');
    document.body?.classList?.toggle?.('inspector-open', open);
    panel.classList.toggle('open', open);
    panel.setAttribute('aria-hidden', String(!open));
    $('btnInspector').setAttribute('aria-expanded', String(open));
    setTip($('btnInspector'), t(open ? 'inspector.hide' : 'inspector.show'));
    store.set('inspector', open ? '1' : '0');
    if (pinnedBefore || (open && inspectorPinned)) resizeCanvas();
  }

  /** Pinned, the sheet takes its own column and the page shrinks instead of being covered. */
  let inspectorPinned = store.get('inspectorPinned') === '1';
  function setInspectorPinned(pinned) {
    inspectorPinned = pinned;
    document.body?.classList?.toggle?.('inspector-pinned', pinned);
    const btn = $('btnInspectorPin');
    btn.setAttribute('aria-pressed', String(pinned));
    btn.classList.toggle('active', pinned);
    const label = t(pinned ? 'inspector.unpin' : 'inspector.pin');
    btn.setAttribute('data-tip', label);
    btn.setAttribute('aria-label', label);
    store.set('inspectorPinned', pinned ? '1' : '0');
    if ($('inspector').classList.contains('open')) resizeCanvas();
  }
  $('btnInspectorPin').addEventListener('click', () => setInspectorPinned(!inspectorPinned));
  setInspectorPinned(inspectorPinned);

  const toggleInspector = () => setInspector(!$('inspector').classList.contains('open'));
  $('btnInspector').addEventListener('click', () => { toggleInspector(); checkForUpdate(); });
  $('btnInspectorClose').addEventListener('click', () => setInspector(false));
  document.addEventListener?.('pointerdown', (ev) => {
    // An open tile menu closes on any press outside of it.
    for (const tile of state.tiles) {
      const menu = $(tileId(tile, 'tileOptions'));
      if (menu?.open && !menu.contains?.(ev.target)) menu.open = false;
    }
    // The export options popover behaves the same way.
    const exportOptions = $('exportOptions');
    if (exportOptions?.open && !exportOptions.contains?.(ev.target)) exportOptions.open = false;
    if (ev.target.closest?.('.channel-picker')) return;
    state.tiles.forEach((tile) => hideChannelPicker(tile));
    // A press on the empty grid (not on a tile) drops the tile selection.
    if (ev.target.closest?.('.video-grid') && !ev.target.closest('.video-wrap')) clearTileSelection();
  });
  // Settings are secondary: the sheet stays closed until it is asked for.
  setInspector(store.get('inspector') === '1');

  // ------------------------------------------------------------ Theme

  const THEMES = ['system', 'light', 'dark'];
  const lightQuery = window.matchMedia?.('(prefers-color-scheme: light)');
  const themePreference = () => (THEMES.includes(store.get('theme')) ? store.get('theme') : 'system');

  /** "system" follows the operating system; the head script sets the first value before paint. */
  function applyTheme() {
    const pref = themePreference();
    const resolved = pref === 'system' ? (lightQuery?.matches ? 'light' : 'dark') : pref;
    if (document.documentElement) document.documentElement.dataset.theme = resolved;
    document.querySelectorAll?.('#themeSeg [data-theme-pref]').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.themePref === pref));
    });
    readColors();
    if (state.viewEnd > state.viewStart) draw();
  }

  function setTheme(pref) {
    store.set('theme', THEMES.includes(pref) ? pref : 'system');
    applyTheme();
  }

  document.querySelectorAll?.('#themeSeg [data-theme-pref]').forEach((button) => {
    button.addEventListener('click', () => setTheme(button.dataset.themePref));
  });
  lightQuery?.addEventListener?.('change', () => { if (themePreference() === 'system') applyTheme(); });
  applyTheme();

  // ------------------------------------------------------------ Help and theater

  const bodyClass = (name, on) => document.body?.classList?.toggle?.(name, on);

  function openHelp() {
    const dialog = $('helpDialog');
    if (dialog.showModal) dialog.showModal();
    else dialog.classList.remove('hidden');
  }

  function closeHelp() {
    const dialog = $('helpDialog');
    if (dialog.close) dialog.close();
    else dialog.classList.add('hidden');
  }

  let theaterIdleTimer = null;

  function resetTheaterIdle() {
    clearTimeout(theaterIdleTimer);
    bodyClass('theater-idle', false);
    if (!state.theater) return;
    theaterIdleTimer = setTimeout(() => {
      const focused = document.activeElement;
      if (focused?.closest?.('.controls, .timeline-panel, .inspector, .app-menu, .help-dialog, .hub-dialog')) return;
      bodyClass('theater-idle', true);
    }, 2500);
  }

  function setTheater(on) {
    state.theater = on;
    bodyClass('theater', on);
    $('btnTheater').setAttribute('aria-pressed', String(on));
    if (on) {
      setInspector(false);
      const promise = document.documentElement?.requestFullscreen?.();
      promise?.catch?.(() => {});
      resetTheaterIdle();
      toast(t('theater.esc'));
    } else {
      const promise = document.exitFullscreen?.();
      promise?.catch?.(() => {});
      clearTimeout(theaterIdleTimer);
      bodyClass('theater-idle', false);
    }
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
    raf(resizeCanvas);
    updateModeUi();
  }

  $('pagerPrev').addEventListener('click', () => stepPager(-1));
  $('pagerNext').addEventListener('click', () => stepPager(1));
  $('btnTheater').addEventListener('click', () => setTheater(!state.theater));
  $('btnTheaterExit').addEventListener('click', () => {
    setTheater(false);
    $('btnTheater').focus?.();
  });
  $('btnHelp').addEventListener('click', openHelp);
  $('btnHelpClose').addEventListener('click', closeHelp);
  document.addEventListener?.('fullscreenchange', () => {
    if (!document.fullscreenElement && state.theater) setTheater(false);
    else { const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 0); raf(() => resizeCanvas()); }
  });
  // A tap on a phone sends no pointermove: any touch or key brings the controls back.
  for (const type of ['pointermove', 'pointerdown', 'touchstart']) {
    document.addEventListener?.(type, resetTheaterIdle, { passive: true, capture: true });
  }

  // ------------------------------------------------------------ Shortcuts

  /**
   * Global shortcuts only. In live view the PTZ keys (W A S D, arrows, Q / E)
   * belong to the tile with an armed PTZ session and are consumed in ptz.js
   * before this; in the archive the arrows and J / L step single frames.
   */
  function resolveShortcut(ev, context = {}) {
    const key = ev.key;
    if (context.typing || context.dialog || ev.altKey || ev.ctrlKey || ev.metaKey) return null;
    if (key === ' ' && context.button) return null;
    if (key === ' ') return 'pause';
    if (key === 'Escape') return 'escape';
    if (key === '?' || (key === '/' && ev.shiftKey)) return 'help';
    // J / K / L as in video editors: 30 s back, pause, 30 s forward.
    if (key === 'j' || key === 'J') return 'back30';
    if (key === 'k' || key === 'K') return 'pause';
    if (key === 'l' || key === 'L') return 'forward30';
    if (key === 'ArrowLeft') return 'frameBack';
    if (key === 'ArrowRight') return 'frameForward';
    if (key === 'b' || key === 'B') return 'marker';
    if (key === '+' || key === '=') return 'zoomIn';
    if (key === '-') return 'zoomOut';
    if (/^[1246]$/.test(key)) return `layout:${key}`;
    return null;
  }

  function handleEscape() {
    const pickerOpen = state.tiles.some((tile) => tile.picker && !tile.picker.classList.contains('hidden'));
    if (pickerOpen) { state.tiles.forEach((tile) => hideChannelPicker(tile)); return; }
    if ($('hubDialog')?.open) { closeHub(); return; }
    if ($('helpDialog')?.open) { closeHelp(); return; }
    if ($('inspector').classList.contains('open')) { setInspector(false); return; }
    if (state.selectMode) { setSelectMode(false); return; }
    if (state.theater) { setTheater(false); return; }
    // Nothing left to close: drop the tile selection.
    clearTileSelection();
  }

  document.addEventListener?.('keydown', (ev) => {
    if (ev.defaultPrevented) return;
    const target = ev.target;
    const typing = Boolean(target?.closest?.('input, textarea, select, [contenteditable="true"]'))
      || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName || '');
    const action = resolveShortcut(ev, {
      typing,
      button: target?.tagName === 'BUTTON' || target?.tagName === 'SUMMARY',
      dialog: Boolean($('helpDialog')?.open || $('hubDialog')?.open),
    });
    if (!action) return;
    if (action === 'escape') { ev.preventDefault(); handleEscape(); return; }
    if (action === 'help') { ev.preventDefault(); openHelp(); return; }
    ev.preventDefault();
    resetTheaterIdle();
    // Playback keys do nothing while the timeline knows of no footage or the camera
    // has no storage, matching the grayed transport buttons; they flash the button
    // they stand for.
    const canPlay = state.hasRecordings !== false && !noArchiveStorage();
    switch (action) {
      case 'pause':
        if (canPlay) { flashControl('btnPause'); togglePauseAll(); }
        break;
      case 'frameBack':
        if (canPlay && !sharedTime().live) { flashControl('btnFrameBack'); stepFrame(-1); }
        break;
      case 'back30':
        if (canPlay) { flashControl('btnBack'); skipBackAll(SKIP); }
        break;
      case 'frameForward':
        if (canPlay && !sharedTime().live) { flashControl('btnFrameFwd'); stepFrame(1); }
        break;
      case 'forward30':
        if (canPlay) { flashControl('btnFwd'); skipForwardAll(SKIP); }
        break;
      case 'marker':
        if (!$('btnMark')?.disabled) {
          flashControl('btnMark');
          document.dispatchEvent(new CustomEvent('microvms:marker-key'));
        }
        break;
      case 'zoomIn': zoom(0.8, currentWall()); break;
      case 'zoomOut': zoom(1.25, currentWall()); break;
      default:
        if (action.startsWith('layout:')) setLayout(action.slice(7));
    }
  });

  /** A shortcut flashes the button it stands for; no layout or state change. */
  function flashControl(id) {
    const el = $(id);
    if (!el) return;
    el.classList.remove('key-flash');
    void el.offsetWidth;             // restart a running pulse
    el.classList.add('key-flash');
    clearTimeout(el.flashTimer);
    el.flashTimer = setTimeout(() => el.classList.remove('key-flash'), 400);
  }

  // ------------------------------------------------------------ Tooltips
  // Tooltip bubbles are intentionally not shown anymore; the aria-label on
  // controls still carries the accessible name.
  function hideTip() {}

  function showTip() {}

  function tipTarget(node) {
    return node?.closest?.('[data-tip]');
  }

  document.addEventListener?.('pointerdown', hideTip, { capture: true });

  $('dayPicker').addEventListener('change', (ev) => {
    if (!ev.target.value) return;
    const [y, m, d] = ev.target.value.split('-').map(Number);
    showDay(new Date(y, m - 1, d).getTime());
  });
  $('btnPrevDay').addEventListener('click', () => stepDay(-1));
  $('btnNextDay').addEventListener('click', () => stepDay(1));
  $('btnToday').addEventListener('click', () => showDay(startOfDay(nowCamera())));
  for (const id of ['tlJumpLeft', 'tlJumpRight']) {
    $(id)?.addEventListener('click', () => {
      const time = state.scrubTime ?? playheadTime();
      if (Number.isFinite(time)) showDay(startOfDay(time));
    });
  }
  $('btnZoomIn').addEventListener('click', () => zoom(0.5, state.mode === 'live' ? null : currentWall()));
  $('btnZoomOut').addEventListener('click', () => zoom(2));

  $('expStart').addEventListener('change', selectionFromInputs);
  $('expEnd').addEventListener('change', selectionFromInputs);
  $('btnExport').addEventListener('click', exportButton);
  $('btnCancelExport').addEventListener('click', () => { if (exportAbort) exportAbort.abort(); });
  $('btnClearSel').addEventListener('click', () => setSelectMode(false));


  document.querySelectorAll('.lang-switch [data-lang]').forEach((b) => {
    b.classList.toggle('active', b.dataset.lang === window.I18N.lang);
    b.addEventListener('click', () => { saveSessionSnapshot(); window.I18N.setLang(b.dataset.lang); });
  });

  window.addEventListener('resize', resizeCanvas);
  window.addEventListener('resize', drawPipes);
  document.querySelectorAll?.('#streamInfoSeg [data-info]').forEach((b) => {
    b.addEventListener('click', () => setStreamInfo(b.dataset.info === 'on'));
  });
  setStreamInfo(streamInfoOn);
  $('appVersion').textContent = APP_VERSION ? `Micro VMS ${APP_VERSION}` : 'Micro VMS';

  // ------------------------------------------------------------ Update hint

  const UPDATE_API = 'https://api.github.com/repos/reschcloud/microvms-acap/releases/latest';
  const UPDATE_INTERVAL = 24 * 60 * 60 * 1000;

  const versionParts = (v) => String(v || '').replace(/^v/i, '').split(/[.\-+]/)
    .map((part) => parseInt(part, 10)).filter(Number.isFinite);

  /** -1 / 0 / 1; numeric per part, so 0.10 is newer than 0.9. */
  function compareVersions(a, b) {
    const pa = versionParts(a);
    const pb = versionParts(b);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const diff = (pa[i] || 0) - (pb[i] || 0);
      if (diff) return diff < 0 ? -1 : 1;
    }
    return 0;
  }

  /** The dot on the settings button and the note at the bottom of the sheet. */
  function renderUpdate(info, current = APP_VERSION) {
    const newer = Boolean(info && current && info.version && compareVersions(info.version, current) > 0);
    $('updateDot')?.classList.toggle('hidden', !newer);
    const note = $('updateNote');
    if (!note) return;
    note.classList.toggle('hidden', !newer);
    if (!newer) return;
    $('updateText').textContent = t('update.available', { version: info.version });
    const link = $('updateLink');
    if (link) link.href = info.url || 'https://github.com/reschcloud/microvms-acap/releases';
  }

  /**
   * Checks GitHub at most once per day (the camera itself may have no internet;
   * the browser asks). Failures and missing permissions stay silent.
   */
  async function checkForUpdate(current = APP_VERSION) {
    if (!current) return;             // local build without ?v=: nothing to compare
    if (Date.now() - (Number(store.get('updateChecked')) || 0) < UPDATE_INTERVAL) return;
    store.set('updateChecked', String(Date.now()));
    try {
      const res = await fetch(UPDATE_API, {
        headers: { Accept: 'application/vnd.github+json' },
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      if (!res.ok) return;
      const release = await res.json();
      const info = {
        version: String(release.tag_name || '').replace(/^v/i, ''),
        url: release.html_url || '',
      };
      if (!versionParts(info.version).length) return;
      store.set('updateLatest', JSON.stringify(info));
      renderUpdate(info, current);
    } catch (e) { /* offline, blocked or rate-limited: no hint */ }
  }

  function loadUpdateHint() {
    try {
      const cached = JSON.parse(store.get('updateLatest') || 'null');
      if (cached?.version) renderUpdate(cached);
    } catch (e) { /* ignore a broken cache */ }
    checkForUpdate();
  }

  loadUpdateHint();

  setInterval(() => {
    // One clock for all tiles (the shared time); tiles that differ keep their own.
    const tiles = visibleTiles();
    const central = tiles.length ? sharedClockTime(tiles) : null;
    $('sharedClock').textContent = central == null ? '' : fmtDayTime(central);
    for (const tile of state.tiles) {
      if (!tile.visible) continue;
      if (tile.channel == null) {
        $(tileId(tile, 'clock')).textContent = '–';
        continue;
      }
      // A tile waiting for footage shows the shared clock, not its old hold time.
      const time = tile.waitingFor ? sharedClockTime() : currentWall(tile);
      const clock = $(tileId(tile, 'clock'));
      clock.textContent = fmtDayTime(time);
      clock.classList.toggle('in-sync', central != null && Math.abs(time - central) < 1500);
      // continue past the end of a completed recording
      if (tile.mode === 'playback' && tile.streamStatus === 'playing' && tile.rec?.stop != null && time > tile.rec.stop + 2000) {
        onRecordingEnded(tile);
      }
    }
    followSharedClock();
    if (compactShown) showToday();
    else followPlayhead();
    if (!drag) draw();
  }, 250);

  document.addEventListener?.('pointerdown', unlockAudio, { capture: true });
  // iOS unlocks audio only on touchend/click/keydown, not on pointerdown.
  const resumeAudio = () => {
    unlockAudio();
    if (audioCtx && audioCtx.state !== 'running') audioContext();
  };
  for (const type of ['touchend', 'click', 'keydown']) document.addEventListener?.(type, resumeAudio, { capture: true });
  document.addEventListener?.('visibilitychange', () => {
    if (document.visibilityState === 'hidden') return;
    updatePing();
    retryWaiting();
    pollRecordings();
  });
  window.addEventListener('online', retryWaiting);
  setInterval(superviseStreams, 1000);
  setInterval(updateBandwidth, 1000);
  setInterval(updateDeviceLoad, 3000);
  setInterval(updatePing, 5000);
  for (const tile of state.tiles) wireTile(tile);
  updateAllTileUi();

  // Interface for add-on modules (ptz.js, markers.js)
  window.MicroVms = {
    toast,
    t,
    fmtDateTime,
    nowCamera,
    channelName: (channel) => channelName(channel),
    channels: () => state.channels.map((c) => c.camera),
    visibleChannels: () => timelineChannels(),
    displayedTime: () => displayedTime(),
    /** Plays every visible tile from this time (live again when it is now). */
    playAt: (time) => playAtAll(time),
    setMarkers,
    oldestRecordings,
    archive: () => access.archive && !noArchiveStorage(),
    /** The active tile shows the live picture (not paused, playing back or seeking). */
    live: () => activeTile().mode === 'live' && activeTile().pendingSeek == null,
    /** Disk for recordings started by the app: the SD card, else the first usable disk. */
    recordingDisk: () => mainDisk()?.id || null,
    mode: () => announcedMode,
    channel: () => (state.active == null ? null : activeTile().channel),
    selected: () => state.active != null,
    activeVideo: () => (state.active == null ? null : activeTile().video),
    videos: () => state.tiles.map((tile) => tile.video),
    activeTile: () => state.active,
    access: () => accessReady,     // Promise: 'user' | 'anonymous'
    credentials: () => credentialsMode(),
    tiles: () => state.tiles.map((tile) => ({ index: tile.id, channel: tile.channel, visible: tile.visible })),
    channelInfo: (channel) => channelInfo(channel),
    channelId: (sourceId, camera) => channelId(sourceId, camera),
    sourceFetch: (sourceId, url, opts) => sourceFetch(sourceId, url, opts),
    sourceOfChannel: (channel) => sourceOfChannel(channel),
    sources: () => state.sources.slice(),
    localRole: () => state.localRole,
    reloadSources: async () => {
      await loadSources();
      await loadChannels();
      renderSources();
      refreshRecordings();
      refreshActiveRecording();
    },
  };

  function saveSessionSnapshot() {
    try {
      sessionStorage.setItem('minivms.session', JSON.stringify({
        layout: state.layout,
        viewStart: state.viewStart,
        viewEnd: state.viewEnd,
        selStart: state.selStart,
        selEnd: state.selEnd,
        active: state.active,
        channels: state.tiles.map((tile) => tile.channel),
      }));
    } catch (e) { /* ignore */ }
  }

  function readSessionSnapshot() {
    try {
      return JSON.parse(sessionStorage.getItem('minivms.session') || 'null');
    } catch (e) { return null; }
  }

  // ------------------------------------------------------------ Start

  (async () => {
    // Before any request that could open a login dialog.
    accessReady = detectAccess();
    await applyAccess(await accessReady);
    const now = Date.now();
    const session = readSessionSnapshot();
    loadLayoutPreference();
    if (session && ['auto', '1', '2', '4', '6'].includes(session.layout)) state.layout = session.layout;
    // The app opens on today (the live view always shows today).
    setView(startOfDay(now), shiftDay(startOfDay(now), 1), { fetch: false });
    resizeCanvas();
    updateModeUi();
    updateBandwidth();
    updatePing();
    loadDeviceInfo().then(checkClock);
    setInterval(checkClock, CLOCK_CHECK_EVERY);
    loadStorage();
    await Promise.all([loadLocalRole(), loadSources()]);
    renderSources();
    document.dispatchEvent(new CustomEvent('microvms:sources'));
    await Promise.all([loadChannels(), loadStreamProfiles(), loadResolutions(), loadAudioSupport()]);
    if (session && Array.isArray(session.channels)) {
      session.channels.forEach((camera, index) => {
        const tile = state.tiles[index];
        // null is a deliberately emptied slot and must stay empty.
        if (tile && (camera === null || state.channels.some((c) => c.camera === camera))) {
          tile.channel = camera;
          tile.channelTouched = true;
          loadTilePreferences(tile);
        }
      });
      state.tiles.forEach((tile) => renderTileMenu(tile));
      if (session.active === null) clearTileSelection();
      else {
        const active = state.tiles[session.active];
        if (active && active.visible) setActiveTile(active);
      }
      if (Number.isFinite(session.selStart) && Number.isFinite(session.selEnd) && session.selEnd > session.selStart) {
        state.selStart = session.selStart;
        state.selEnd = session.selEnd;
        syncSelectionInputs();
      }
    }
    document.dispatchEvent(new CustomEvent('microvms:channel', { detail: { channel: state.active == null ? null : activeTile().channel, previous: null } }));
    state.streaming = true;
    if (!activeTile().intent) goLiveAll();
    refreshRecordings();
    refreshActiveRecording();
    setInterval(pollRecordings, 30 * 1000);
    setInterval(() => { loadStorage(); pollSources(); }, 60 * 1000);
  })();
})();
