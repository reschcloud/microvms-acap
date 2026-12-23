/*
 * Markers for Micro VMS (ADR 0034)
 * SPDX-FileCopyrightText: 2026 Michael Resch
 * SPDX-License-Identifier: EUPL-1.2
 *
 * A marker is a point in time on one channel with an optional text. Markers live
 * on the camera (camera service, ADR 0032), so every browser sees the same list:
 *   GET  bookmarks.cgi        (viewer)    the list
 *   POST bookmarks-edit.cgi   (operator)  op=create|update|delete|prune
 *
 * Live: the flag button or B sets a marker at once on the picture the active tile
 * shows and pulses the channel's virtual input; an action rule set up by an admin
 * in the settings then records the channel (ADR 0035). The text can follow.
 * Archive: the flag button or B places a draft at the playhead. The playhead
 * stays free; the draft keeps its time until it is saved or discarded.
 *
 * Markers older than the oldest recording of their channel point at nothing and
 * are pruned by the first editor that opens the app (ADR 0034).
 */
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const ui = () => window.MicroVms;
  const t = (key, vars) => window.I18N.t(key, vars);
  const credentials = () => ui()?.credentials?.() || 'same-origin';

  function channelInfo(channel) {
    return ui()?.channelInfo?.(channel) || { source: 'local', camera: Number(channel) || 1 };
  }
  /** null: the marker's camera is no longer connected to the hub. */
  function globalChannel(source, camera) {
    return ui()?.channelId ? ui().channelId(source || 'local', camera) : camera;
  }
  function sourceFetch(source, url, opts) {
    if (ui()?.sourceFetch) return ui().sourceFetch(source, url, opts);
    return fetch(url, { cache: 'no-store', credentials: credentials(), ...opts });
  }
  function normalizeMarker(m) {
    const source = m.source || 'local';
    return { ...m, source, realChannel: m.channel, channel: globalChannel(source, m.channel) };
  }
  function sourceField(fields, source) {
    if (source && source !== 'local') fields.source = source;
    return fields;
  }

  const LIST = 'bookmarks.cgi';
  const EDIT = 'bookmarks-edit.cgi';
  const POLL_MS = 30 * 1000;
  const PRUNE_EVERY_MS = 30 * 60 * 1000;
  const TEXT_MAX = 250;
  // One virtual input per channel; counted down from 32 to stay clear of the
  // low ports people use for their own rules. Channel 1 -> port 32.
  const PORT_TOP = 32;
  const RULE_PREFIX = 'Micro VMS marker';
  const RULE_PRE_MS = 10000;

  const markers = {
    available: false,       // the camera service answers
    canEdit: false,         // operator or admin
    isAdmin: false,
    list: [],
    open: null,             // { id } of a saved marker, or { draft: { time, channel } }
    searchText: '',
    lastPrune: 0,
  };

  // ------------------------------------------------------------ camera service

  async function request(url, init = {}) {
    const res = await fetch(url, { cache: 'no-store', credentials: credentials(), ...init });
    let body = null;
    try { body = await res.json(); } catch (e) { /* not JSON */ }
    if (!res.ok) {
      const err = new Error(body?.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return body || {};
  }

  function edit(fields) {
    return request(EDIT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Requested-With': 'microvms' },
      body: new URLSearchParams(fields).toString(),
    });
  }

  async function reload() {
    try {
      const data = await request(LIST);
      markers.list = Array.isArray(data.bookmarks) ? data.bookmarks.map(normalizeMarker) : [];
      markers.available = true;
    } catch (e) {
      // Older package without the service, or no rights: no marker UI. A camera that
      // is only busy or restarting keeps the markers known so far.
      if (markers.available && ![401, 403, 404].includes(e.status)) return;
      markers.available = false;
      markers.list = [];
    }
    render();
  }

  /** Groups of the logged-in user from usergroup.cgi: "name\ngroup group …". */
  async function loadRole() {
    try {
      const res = await fetch('/axis-cgi/usergroup.cgi', { cache: 'no-store', credentials: credentials() });
      if (!res.ok) return;
      const groups = String(await res.text()).split('\n')[1]?.trim().split(/\s+/) || [];
      markers.isAdmin = groups.includes('admin');
      markers.canEdit = markers.isAdmin || groups.includes('operator');
    } catch (e) { /* stays read-only */ }
  }

  // ------------------------------------------------------------ helpers

  const byId = (id) => markers.list.find((m) => m.id === id);
  const sorted = () => [...markers.list].sort((a, b) => a.time - b.time);
  const portFor = (channel) => PORT_TOP + 1 - channel;

  function isLive() { return ui()?.live?.() !== false; }
  function activeChannel() { return ui()?.channel?.() ?? ui()?.visibleChannels?.()[0] ?? null; }

  function relevant() {
    const visible = new Set(ui()?.visibleChannels?.() || []);
    const list = sorted();
    const shown = list.filter((m) => visible.has(m.channel));
    return shown.length || !visible.size ? shown : list;
  }

  function label(m) {
    const name = m.channel == null ? t('marker.sourceGone') : ui()?.channelName?.(m.channel) || '';
    return `${ui()?.fmtDateTime?.(m.time) || new Date(m.time).toLocaleString()} · ${name}`;
  }

  function toast(msg, isError) { ui()?.toast?.(msg, isError); }

  function errorText(err) {
    if (err.status === 401 || err.status === 403) return t('marker.err.rights');
    if (err.status === 507) return t('marker.err.full');
    return t('marker.err.failed', { msg: err.message });
  }

  // ------------------------------------------------------------ rendering

  /** Button states; cheap, so they follow the playhead every second. */
  function renderButtons() {
    const group = $('markerTools');
    if (!group) return;
    group.classList.toggle('hidden', !markers.available);
    const archive = ui()?.archive?.() !== false;
    $('btnMark').disabled = !markers.canEdit || activeChannel() == null;
    const list = relevant();
    const at = ui()?.displayedTime?.() ?? Date.now();
    $('btnMarkPrev').disabled = !archive || !list.some((m) => m.time < at - 500);
    $('btnMarkNext').disabled = !archive || !list.some((m) => m.time > at + 500);
  }

  function render() {
    renderButtons();
    const open = markers.open;
    const shown = markers.list.map((m) => ({ ...m, selected: open?.id === m.id }));
    if (open?.draft) shown.push({ id: 'draft', ...open.draft, text: $('markerText').value, draft: true, selected: true });
    ui()?.setMarkers?.(shown);
    renderBar();
    if ($('markerSearch').open) renderSearch();
  }

  function renderBar() {
    const bar = $('markerBar');
    const open = markers.open;
    const m = open?.draft ? open.draft : open ? byId(open.id) : null;
    if (!m) { bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    $('markerTime').textContent = label(m);
    const saved = !open.draft;
    $('markerBy').textContent = saved && m.createdBy ? t('marker.by', { user: m.createdBy }) : '';
    const input = $('markerText');
    input.readOnly = !markers.canEdit;
    input.maxLength = TEXT_MAX;
    $('btnMarkerSave').classList.toggle('hidden', !markers.canEdit);
    $('btnMarkerDelete').classList.toggle('hidden', !markers.canEdit);
    $('btnMarkerDelete').textContent = t(saved ? 'marker.delete' : 'marker.discard');
  }

  function openMarker(state, { focus = false } = {}) {
    markers.open = state;
    const m = state?.draft ? state.draft : state ? byId(state.id) : null;
    $('markerText').value = m && !state.draft ? m.text || '' : '';
    render();
    if (focus && markers.canEdit) $('markerText').focus?.();
  }

  function closeBar() {
    markers.open = null;
    $('markerText').value = '';
    render();
  }

  // ------------------------------------------------------------ actions

  /** B or the flag button: live sets a marker at once, the archive places a draft. */
  async function mark() {
    if (!markers.canEdit) return;
    const channel = activeChannel();
    if (channel == null) return;
    const info = channelInfo(channel);
    const time = ui().displayedTime();
    if (!isLive()) {
      openMarker({ draft: { time, channel, source: info.source, camera: info.camera } }, { focus: true });
      return;
    }
    // Live: the recording comes first, the marker is written right after.
    triggerRecording(channel);
    const before = markers.open;
    try {
      const { bookmark } = await edit(sourceField({ op: 'create', channel: info.camera, time, text: '' }, info.source));
      markers.list.push(normalizeMarker(bookmark));
      // Whatever was opened while the camera answered keeps its text.
      if (markers.open === before) openMarker({ id: bookmark.id }, { focus: true });
      else render();
      toast(t('marker.set'));
    } catch (err) { toast(errorText(err), true); }
  }

  async function save() {
    const open = markers.open;
    if (!open || open.saving || !markers.canEdit) return;
    open.saving = true;             // a second Enter must not write the marker twice
    const text = $('markerText').value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim().slice(0, TEXT_MAX);
    try {
      if (open.draft) {
        const info = channelInfo(open.draft.channel);
        const { bookmark } = await edit(sourceField({
          op: 'create', channel: info.camera, time: open.draft.time, text,
        }, info.source));
        markers.list.push(normalizeMarker(bookmark));
        toast(t('marker.saved'));
      } else {
        const { bookmark } = await edit({ op: 'update', id: open.id, text });
        markers.list = markers.list.map((m) => (m.id === bookmark.id ? normalizeMarker(bookmark) : m));
        toast(t('marker.saved'));
      }
      // Only the bar of this marker: another one may be open by now.
      if (markers.open === open) closeBar(); else render();
    } catch (err) { toast(errorText(err), true); } finally { open.saving = false; }
  }

  async function removeOrDiscard() {
    const open = markers.open;
    if (!open) return;
    if (open.draft) { closeBar(); return; }
    if (!window.confirm(t('marker.confirmDelete'))) return;
    try {
      await edit({ op: 'delete', id: open.id });
      markers.list = markers.list.filter((m) => m.id !== open.id);
      if (markers.open === open) closeBar(); else render();
    } catch (err) { toast(errorText(err), true); }
  }

  function jumpTo(m) {
    ui()?.playAt?.(m.time);
    openMarker({ id: m.id });
  }

  function step(direction) {
    const at = ui()?.displayedTime?.() ?? Date.now();
    const list = relevant();
    const next = direction > 0
      ? list.find((m) => m.time > at + 500)
      : [...list].reverse().find((m) => m.time < at - 500);
    if (next) jumpTo(next);
  }

  // ------------------------------------------------------------ search

  function renderSearch() {
    const q = $('markerQuery').value.trim().toLowerCase();
    const results = $('markerResults');
    results.replaceChildren();
    const hits = sorted().reverse().filter((m) => !q
      || (m.text || '').toLowerCase().includes(q)
      || label(m).toLowerCase().includes(q));
    if (!hits.length) {
      const none = document.createElement('p');
      none.className = 'muted';
      none.textContent = t('marker.search.none');
      results.appendChild(none);
      return;
    }
    for (const m of hits.slice(0, 200)) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'marker-result';
      const when = document.createElement('span');
      when.textContent = label(m);
      const text = document.createElement('span');
      text.className = 'muted';
      text.textContent = m.text || t('marker.noText');
      row.appendChild(when);
      row.appendChild(text);
      row.addEventListener('click', () => {
        $('markerSearch').open = false;
        jumpTo(m);
      });
      results.appendChild(row);
    }
  }

  // ------------------------------------------------------------ retention

  /** Drops markers older than their channel's oldest recording (ADR 0034). */
  async function prune() {
    if (!markers.canEdit || !markers.available || !markers.list.length) return;
    if (Date.now() - markers.lastPrune < PRUNE_EVERY_MS) return;
    markers.lastPrune = Date.now();
    let oldest;
    try { oldest = await ui().oldestRecordings(); } catch (e) { return; }
    let removed = 0;
    for (const [channel, before] of oldest) {
      if (!markers.list.some((m) => m.channel === channel && m.time < before)) continue;
      const info = channelInfo(channel);
      try {
        removed += (await edit(sourceField({ op: 'prune', channel: info.camera, before }, info.source))).removed || 0;
      } catch (e) { /* the next run tries again */ }
    }
    if (removed) await reload();
  }

  // ------------------------------------------------------------ recording (ADR 0035)

  /** Pulses the channel's virtual input; the admin's action rule records. */
  async function triggerRecording(channel) {
    const info = channelInfo(channel);
    const port = portFor(info.camera);
    if (port < 1) return;
    const q = `schemaversion=1&port=${port}`;
    // The input goes off in any case: left on, the next marker would not start anything.
    for (const action of ['activate', 'deactivate']) {
      try {
        await sourceFetch(info.source, `/axis-cgi/virtualinput/${action}.cgi?${q}`, {});
      } catch (e) { /* the marker is written anyway */ }
    }
  }

  const SOAP_NS = 'xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:aa="http://www.axis.com/vapix/ws/action1" '
    + 'xmlns:wsnt="http://docs.oasis-open.org/wsn/b-2" xmlns:tns1="http://www.onvif.org/ver10/topics" '
    + 'xmlns:tnsaxis="http://www.axis.com/2009/event/topics"';

  async function soap(body, source = 'local') {
    const res = await sourceFetch(source, '/vapix/services', {
      method: 'POST',
      headers: { 'Content-Type': 'application/soap+xml; charset=utf-8' },
      body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope ${SOAP_NS}><soap:Body>${body}</soap:Body></soap:Envelope>`,
    });
    const text = await res.text();
    if (!res.ok || /<(?:\w+:)?Fault>/.test(text)) throw new Error(`HTTP ${res.status}`);
    return new DOMParser().parseFromString(text, 'application/xml');
  }

  const local = (el, name) => Array.from(el.getElementsByTagName('*')).filter((n) => n.localName === name);
  const ruleName = (channel) => `${RULE_PREFIX} ch${channel}`;

  /** The app's own rules and action configurations, found by name. */
  async function ownRules(source = 'local') {
    const [rulesDoc, actionsDoc] = await Promise.all([
      soap('<aa:GetActionRules/>', source),
      soap('<aa:GetActionConfigurations/>', source),
    ]);
    const rules = local(rulesDoc, 'ActionRule').map((el) => ({
      id: local(el, 'RuleID')[0]?.textContent.trim(),
      name: local(el, 'Name')[0]?.textContent.trim(),
      action: local(el, 'PrimaryAction')[0]?.textContent.trim(),
    })).filter((r) => r.name?.startsWith(RULE_PREFIX));
    const actions = local(actionsDoc, 'ActionConfiguration').map((el) => {
      const params = {};
      for (const p of local(el, 'Parameter')) params[p.getAttribute('Name')] = p.getAttribute('Value');
      return { id: local(el, 'ConfigurationID')[0]?.textContent.trim(), name: local(el, 'Name')[0]?.textContent.trim(), params };
    }).filter((a) => a.name?.startsWith(RULE_PREFIX));
    return { rules, actions };
  }

  function recordSource() {
    const select = $('markerRecordSource');
    return select?.value || 'local';
  }

  function renderRecordSources() {
    const select = $('markerRecordSource');
    if (!select || !(markers.isAdmin && markers.available)) return;
    const previous = select.value || 'local';
    select.replaceChildren();
    const add = (value, text) => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = text;
      select.appendChild(option);
      return option;
    };
    add('local', t('marker.record.sourceLocal'));
    for (const src of ui()?.sources?.() || []) add(src.id, src.name);
    select.value = [...select.children || []].some((o) => o.value === previous) || previous === 'local' ? previous : 'local';
    select.value = previous === 'local' || (ui()?.sources?.() || []).some((s) => s.id === previous) ? previous : 'local';
  }

  let recordSeq = 0;        // only the latest read may fill the menu
  let recordBusy = false;

  async function readRecordingSetting(source = recordSource(), { keepStatus = false } = {}) {
    const select = $('markerRecord');
    if (!markers.isAdmin || !select || recordBusy) return;
    const seq = ++recordSeq;
    try {
      const { rules, actions } = await ownRules(source);
      if (seq !== recordSeq || recordBusy) return;
      const post = Number(actions[0]?.params.post_duration);
      select.value = actions.length && post > 0 ? String(Math.round(post / 1000)) : '0';
      // Every channel needs a rule that points to an existing action.
      const works = (channel) => rules.some((r) => r.name === ruleName(channel) && actions.some((a) => a.id === r.action));
      const missing = sourceChannels(source).filter((channel) => portFor(channel) >= 1 && !works(channel));
      const partial = missing.length > 0 && rules.length + actions.length > 0;
      if (partial) $('markerRecordStatus').textContent = t('marker.record.partial', { channels: missing.join(', ') });
      else if (!keepStatus) $('markerRecordStatus').textContent = '';
    } catch (e) {
      if (seq === recordSeq && !keepStatus) $('markerRecordStatus').textContent = t('marker.record.unreadable');
    }
  }

  /**
   * Replaces the app's own rules: one per channel, virtual input -> record with
   * pre-buffer and the chosen duration in seconds. 0 removes them. Rules and
   * actions of anyone else are never touched.
   */
  function sourceChannels(source) {
    const all = ui()?.channels?.() || [1];
    if (!ui()?.channelInfo) return source === 'local' ? all : [];
    const out = [];
    for (const channel of all) {
      const info = channelInfo(channel);
      if ((info.source || 'local') === source) out.push(info.camera);
    }
    return out;
  }

  async function writeRecordingSetting(seconds, source = recordSource()) {
    const status = $('markerRecordStatus');
    if (recordBusy) return;
    // Two runs at once would leave rules twice or remove each other's.
    recordBusy = true;
    ++recordSeq;
    const menus = [$('markerRecord'), $('markerRecordSource')].filter(Boolean);
    for (const menu of menus) menu.disabled = true;
    let failed = false;
    status.textContent = t('marker.record.saving');
    try {
      const { rules, actions } = await ownRules(source);
      for (const r of rules) await soap(`<aa:RemoveActionRule><aa:RuleID>${r.id}</aa:RuleID></aa:RemoveActionRule>`, source);
      for (const a of actions) await soap(`<aa:RemoveActionConfiguration><aa:ConfigurationID>${a.id}</aa:ConfigurationID></aa:RemoveActionConfiguration>`, source);
      if (seconds > 0) {
        for (const channel of sourceChannels(source)) {
          const port = portFor(channel);
          if (port < 1) continue;
          const name = ruleName(channel);
          const storage = source === 'local' ? (ui().recordingDisk?.() || 'SD_DISK') : 'SD_DISK';
          const added = await soap(`<aa:AddActionConfiguration><aa:NewActionConfiguration><aa:Name>${name}</aa:Name>`
            + '<aa:TemplateToken>com.axis.action.fixed.recording.storage</aa:TemplateToken><aa:Parameters>'
            + `<aa:Parameter Name="stream_options" Value="camera=${channel}"/>`
            + `<aa:Parameter Name="pre_duration" Value="${RULE_PRE_MS}"/>`
            + `<aa:Parameter Name="post_duration" Value="${seconds * 1000}"/>`
            + `<aa:Parameter Name="storage_id" Value="${storage}"/>`
            + '</aa:Parameters></aa:NewActionConfiguration></aa:AddActionConfiguration>', source);
          const actionId = local(added, 'ConfigurationID')[0]?.textContent.trim();
          if (!actionId) throw new Error('no ConfigurationID');
          await soap(`<aa:AddActionRule><aa:NewActionRule><aa:Name>${name}</aa:Name><aa:Enabled>true</aa:Enabled><aa:StartEvent>`
            + '<wsnt:TopicExpression Dialect="http://www.onvif.org/ver10/tev/topicExpression/ConcreteSet">tns1:Device/tnsaxis:IO/VirtualInput</wsnt:TopicExpression>'
            + '<wsnt:MessageContent Dialect="http://www.onvif.org/ver10/tev/messageContentFilter/ItemFilter">'
            + `boolean(//SimpleItem[@Name="port" and @Value="${port}"]) and boolean(//SimpleItem[@Name="active" and @Value="1"])`
            + `</wsnt:MessageContent></aa:StartEvent><aa:PrimaryAction>${actionId}</aa:PrimaryAction></aa:NewActionRule></aa:AddActionRule>`, source);
        }
      }
      status.textContent = t(seconds > 0 ? 'marker.record.on' : 'marker.record.off');
    } catch (e) {
      failed = true;
      status.textContent = t('marker.record.failed', { msg: e.message });
    } finally {
      recordBusy = false;
      for (const menu of menus) menu.disabled = false;
    }
    if (failed) await readRecordingSetting(source, { keepStatus: true });
  }

  // ------------------------------------------------------------ wiring

  $('btnMark')?.addEventListener('click', mark);
  $('btnMarkPrev')?.addEventListener('click', () => step(-1));
  $('btnMarkNext')?.addEventListener('click', () => step(1));
  $('btnMarkerSave')?.addEventListener('click', save);
  $('btnMarkerDelete')?.addEventListener('click', removeOrDiscard);
  $('btnMarkerClose')?.addEventListener('click', closeBar);
  $('markerText')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') { ev.preventDefault(); save(); }
  });
  $('markerText')?.addEventListener('input', () => { if (markers.open?.draft) render(); });
  $('markerSearch')?.addEventListener('toggle', () => {
    if (!$('markerSearch').open) return;
    renderSearch();
    $('markerQuery').focus?.();
  });
  $('markerQuery')?.addEventListener('input', renderSearch);
  $('markerRecord')?.addEventListener('change', (ev) => writeRecordingSetting(Number(ev.target.value) || 0));
  $('markerRecordSource')?.addEventListener('change', (ev) => readRecordingSetting(ev.target.value || 'local'));
  document.addEventListener('microvms:sources', () => {
    // Channel numbers follow the sources: assign the markers again.
    markers.list = markers.list.map((m) => normalizeMarker({ ...m, channel: m.realChannel }));
    render();
    renderRecordSources();
    readRecordingSetting();
  });
  // A press outside the search popover closes it, like Esc.
  document.addEventListener('pointerdown', (ev) => {
    const search = $('markerSearch');
    if (search?.open && !search.contains?.(ev.target)) search.open = false;
  });

  document.addEventListener('microvms:marker-key', mark);
  document.addEventListener('microvms:marker-open', (ev) => {
    const m = byId(ev.detail?.id);
    if (m) jumpTo(m);
  });
  document.addEventListener('microvms:mode', renderButtons);
  document.addEventListener('microvms:channel', renderButtons);
  document.addEventListener('microvms:tiles', render);
  // Esc closes the marker bar before anything else (capture: ahead of app.js).
  window.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if ($('markerSearch')?.open) { $('markerSearch').open = false; ev.preventDefault(); return; }
    if (markers.open) { closeBar(); ev.preventDefault(); }
  }, true);

  (async () => {
    await ui()?.access?.();
    await loadRole();
    await reload();
    $('markerRecordSetting')?.classList.toggle('hidden', !(markers.isAdmin && markers.available));
    renderRecordSources();
    readRecordingSetting();
    setTimeout(prune, 15000);   // after the recordings and disks are known
    setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      reload().then(prune);
    }, POLL_MS);
    setInterval(renderButtons, 1000);   // prev/next follow the playhead
  })();

  window.MicroVmsMarkers = { markers, mark, save, step, prune, reload, triggerRecording, portFor };
})();
