'use strict';

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let catalog = [];
let jobs = [];
let current = null;              // job shown in the drawer
const selected = new Set();      // catalog ids chosen for Sync
const expanded = new Set();      // expanded series/season group keys
const skipped = new Set();       // review-queue jobs skipped this session
let jobFilter = 'all';
let latestByItem = new Map();    // catalog id -> most recent job
let itemByJob = new Map();       // job id -> catalog item

const BUSY = ['queued', 'running', 'awaiting_worker', 'worker_running'];
const STATUS = {
  queued:            {label: 'Queued',                tone: 'info',  group: 'active'},
  running:           {label: 'Processing',            tone: 'info',  group: 'active'},
  awaiting_worker:   {label: 'Waiting for GPU worker', tone: 'info', group: 'active'},
  worker_running:    {label: 'On GPU worker',         tone: 'info',  group: 'active'},
  awaiting_apply:    {label: 'Ready to apply',        tone: 'warn',  group: 'review'},
  needs_review:      {label: 'Needs manual timing',   tone: 'warn',  group: 'review'},
  uncertain:         {label: 'Uncertain',             tone: 'warn',  group: 'review'},
  needs_audio_track: {label: 'Choose audio track',    tone: 'warn',  group: 'review'},
  applied:           {label: 'Applied',               tone: 'ok',    group: 'done'},
  unchanged:         {label: 'Already in sync',       tone: 'ok',    group: 'done'},
  rolled_back:       {label: 'Rolled back',           tone: 'muted', group: 'done'},
  cancelled:         {label: 'Cancelled',             tone: 'muted', group: 'done'},
  failed:            {label: 'Failed',                tone: 'bad',   group: 'problem'},
  interrupted:       {label: 'Interrupted',           tone: 'bad',   group: 'problem'},
};
const JOB_FILTERS = [
  ['all', 'All'], ['review', 'Needs review'], ['active', 'In progress'], ['done', 'Done'], ['problem', 'Failed'],
];
const statusInfo = status => STATUS[status] || {label: status.replaceAll('_', ' '), tone: 'muted', group: 'done'};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const $ = id => document.getElementById(id);

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && typeof value !== 'string') node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

function badge(status) {
  const info = statusInfo(status);
  return el('span', {class: 'badge ' + info.tone}, info.label);
}

let toastTimer;
function toast(text, tone = 'ok') {
  const node = $('toast');
  node.textContent = text;
  node.className = 'show ' + tone;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.className = ''; }, tone === 'bad' ? 8000 : 4000);
}

async function request(path, body) {
  const init = body === undefined ? {} : {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-BBS-Client': '1'},
    body: JSON.stringify(body),
  };
  const response = await fetch(path, init);
  const data = await response.json();
  if (!response.ok) throw Error(data.error || 'Request failed');
  return data;
}

async function action(fn, button) {
  if (button) button.disabled = true;
  try { await fn(); } catch (error) { toast(error.message, 'bad'); } finally { if (button) button.disabled = false; }
}

function confirmDialog({title, text, items = [], ok = 'OK', danger = false}) {
  const dialog = $('confirm');
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-list').replaceChildren(...items.map(item => el('li', {}, item)));
  $('confirm-list').hidden = items.length === 0;
  $('confirm-ok').textContent = ok;
  $('confirm-ok').className = danger ? 'danger' : 'primary';
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), {once: true}));
}

function relativeTime(seconds) {
  const diff = Date.now() / 1000 - seconds;
  if (diff < 60) return 'just now';
  if (diff < 3600) return Math.round(diff / 60) + ' min ago';
  if (diff < 86400) return Math.round(diff / 3600) + ' h ago';
  if (diff < 7 * 86400) return Math.round(diff / 86400) + ' d ago';
  return new Date(seconds * 1000).toLocaleDateString();
}

const pad = n => String(n).padStart(2, '0');
const fileName = path => (path || '').split(/[\\/]/).pop();
// Job payload paths are mapped to the companion's mounts, catalog paths are Bazarr's.
// The trailing path segments survive the prefix mapping, so they link the two.
const pathKey = path => (path || '').replaceAll('\\', '/').split('/').filter(Boolean).slice(-3).join('/').toLowerCase();

function formatTime(seconds) {
  const s = Math.max(0, Number(seconds));
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), rest = (s % 60).toFixed(2).padStart(5, '0');
  return (h ? h + ':' + pad(m) : m) + ':' + rest;
}

function formatShift(delta) {
  if (!Number.isFinite(delta)) return '';
  if (Math.abs(delta) < 0.005) return '0.00 s';
  return (delta > 0 ? '+' : '−') + Math.abs(delta).toFixed(2) + ' s';
}

function itemTitle(item) {
  if (item.kind === 'movie' || item.season == null) return item.title || fileName(item.subtitle_path);
  return [item.series_title, 'S' + pad(item.season) + 'E' + pad(item.episode ?? 0), item.title].filter(Boolean).join(' · ');
}

const jobTitle = job => itemByJob.has(job.id) ? itemTitle(itemByJob.get(job.id)) : fileName(job.payload.subtitle_path);

function median(values) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// ---------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------
function link() {
  const byPath = new Map(catalog.map(item => [pathKey(item.subtitle_path), item]));
  latestByItem = new Map();
  itemByJob = new Map();
  for (const job of jobs) {            // newest first
    const item = byPath.get(pathKey(job.payload.subtitle_path));
    if (!item) continue;
    itemByJob.set(job.id, item);
    if (!latestByItem.has(item.id)) latestByItem.set(item.id, job);
  }
}

async function refresh() {
  [catalog, jobs] = await Promise.all([
    request('/api/catalog').then(x => x.data),
    request('/api/jobs').then(x => x.data),
  ]);
  for (const id of [...selected]) if (!catalog.some(x => x.id === id && x.eligible && x.present)) selected.delete(id);
  renderAll();
}

function renderAll() {
  link();
  renderLibrary();
  renderJobs();
  renderInbox();
  renderSelection();
}

const reviewQueue = () => jobs.filter(job => job.status === 'awaiting_apply').reverse(); // oldest first

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------
const selectable = item => item.eligible && item.present;

function syncGroup(item) {
  const job = latestByItem.get(item.id);
  return job ? statusInfo(job.status).group : 'none';
}

function visible(item) {
  if ($('kind').value && item.kind !== $('kind').value) return false;
  if (!$('show-ineligible').checked && !selectable(item)) return false;
  if ($('sync-filter').value && syncGroup(item) !== $('sync-filter').value) return false;
  const query = $('filter').value.trim().toLowerCase();
  return !query || [item.title, item.series_title, item.subtitle_path].join(' ').toLowerCase().includes(query);
}

function buildGroups(items) {
  const series = new Map(), movies = [];
  for (const item of items) {
    if (item.kind === 'movie' || item.series_id == null) { movies.push(item); continue; }
    if (!series.has(item.series_id)) series.set(item.series_id, {title: item.series_title || 'Series ' + item.series_id, seasons: new Map()});
    const seasons = series.get(item.series_id).seasons;
    const season = item.season ?? 0;
    if (!seasons.has(season)) seasons.set(season, []);
    seasons.get(season).push(item);
  }
  const byEpisode = (a, b) => (a.episode ?? 0) - (b.episode ?? 0) || (a.subtitle_path || '').localeCompare(b.subtitle_path || '');
  const groups = [...series.entries()]
    .sort((a, b) => a[1].title.localeCompare(b[1].title))
    .map(([id, s]) => ({
      key: 's' + id, title: s.title, kind: 'series',
      children: [...s.seasons.entries()].sort((a, b) => a[0] - b[0]).map(([n, list]) => ({
        key: 's' + id + ':' + n, title: n === 0 ? 'Specials' : 'Season ' + n, items: list.sort(byEpisode),
      })),
    }));
  if (movies.length) {
    groups.push({key: 'movies', title: 'Movies', kind: 'movies',
      items: movies.sort((a, b) => (a.title || '').localeCompare(b.title || ''))});
  }
  return groups;
}

const groupItems = group => group.items || group.children.flatMap(child => child.items);

function groupCheckbox(items, label) {
  const eligible = items.filter(selectable);
  const count = eligible.filter(item => selected.has(item.id)).length;
  const box = el('input', {type: 'checkbox', 'aria-label': 'Select all in ' + label, disabled: eligible.length === 0});
  box.checked = eligible.length > 0 && count === eligible.length;
  box.indeterminate = count > 0 && count < eligible.length;
  box.addEventListener('click', event => event.stopPropagation());
  box.addEventListener('change', () => {
    for (const item of eligible) box.checked ? selected.add(item.id) : selected.delete(item.id);
    renderLibrary();
    renderSelection();
  });
  return box;
}

function groupSummary(items) {
  const counts = {};
  for (const item of items) {
    const group = syncGroup(item);
    counts[group] = (counts[group] || 0) + 1;
  }
  const parts = [items.length + (items.length === 1 ? ' item' : ' items')];
  if (counts.review) parts.push(el('span', {class: 'tone-warn'}, counts.review + ' to review'));
  if (counts.active) parts.push(el('span', {class: 'tone-info'}, counts.active + ' in progress'));
  if (counts.done) parts.push(el('span', {class: 'tone-ok'}, counts.done + ' done'));
  if (counts.problem) parts.push(el('span', {class: 'tone-bad'}, counts.problem + ' failed'));
  return el('span', {class: 'summary'}, parts.flatMap((part, i) => i ? [' · ', part] : [part]));
}

function groupHeader(group, items, level) {
  const isOpen = expanded.has(group.key) || $('filter').value.trim() !== '';
  const header = el('div', {class: 'group-head level-' + level, role: 'button', tabindex: 0, 'aria-expanded': String(isOpen)},
    el('span', {class: 'chevron' + (isOpen ? ' open' : '')}, '›'),
    groupCheckbox(items, group.title),
    el('span', {class: 'group-title'}, group.title),
    groupSummary(items));
  const toggle = () => { expanded.has(group.key) ? expanded.delete(group.key) : expanded.add(group.key); renderLibrary(); };
  header.addEventListener('click', toggle);
  header.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggle(); } });
  return [header, isOpen];
}

function itemRow(item, inSeries) {
  const job = latestByItem.get(item.id);
  const ok = selectable(item);
  const box = el('input', {type: 'checkbox', disabled: !ok, 'aria-label': 'Select ' + itemTitle(item)});
  box.checked = selected.has(item.id);
  box.addEventListener('click', event => event.stopPropagation());
  box.addEventListener('change', () => { box.checked ? selected.add(item.id) : selected.delete(item.id); renderLibrary(); renderSelection(); });
  const name = inSeries
    ? [el('span', {class: 'ep'}, 'E' + pad(item.episode ?? 0)), item.title || fileName(item.subtitle_path)]
    : [item.title || fileName(item.subtitle_path)];
  let state;
  if (!item.present) state = el('span', {class: 'badge muted'}, 'Missing from last import');
  else if (!ok) state = el('span', {class: 'reason'}, item.reason);
  else if (job) state = el('button', {class: 'badge-button', title: 'Open report', onclick: event => { event.stopPropagation(); action(() => openJob(job.id)); }}, badge(job.status));
  else state = el('span', {class: 'badge none'}, 'Not synced');
  const row = el('div', {class: 'item' + (ok ? '' : ' disabled') + (box.checked ? ' selected' : '')},
    box,
    el('div', {class: 'item-main'},
      el('div', {class: 'item-title'}, name),
      el('div', {class: 'item-sub', title: item.subtitle_path || 'Embedded track'},
        [item.language, item.format || 'embedded'].filter(Boolean).join(' · ') + ' — ' + (fileName(item.subtitle_path) || 'embedded track'))),
    el('div', {class: 'item-state'}, state));
  if (ok) row.addEventListener('click', () => { box.checked = !box.checked; box.dispatchEvent(new Event('change')); });
  return row;
}

function renderLibrary() {
  const list = $('library');
  const shown = catalog.filter(visible);
  list.replaceChildren();
  for (const group of buildGroups(shown)) {
    const items = groupItems(group);
    const [header, open] = groupHeader(group, items, 0);
    const block = el('div', {class: 'group'}, header);
    if (open) {
      if (group.children) {
        for (const season of group.children) {
          const [seasonHead, seasonOpen] = groupHeader(season, season.items, 1);
          block.append(seasonHead);
          if (seasonOpen) block.append(...season.items.map(item => itemRow(item, true)));
        }
      } else {
        block.append(...group.items.map(item => itemRow(item, false)));
      }
    }
    list.append(block);
  }
  $('library-count').textContent = catalog.filter(selectable).length;
  $('library-empty').hidden = catalog.length > 0;
  $('library-nomatch').hidden = catalog.length === 0 || shown.length > 0;
  for (const id of ['expand-all', 'collapse-all']) $(id).hidden = catalog.length === 0;
}

function renderSelection() {
  const count = selected.size;
  $('selection-bar').hidden = count === 0;
  document.body.classList.toggle('has-selection', count > 0);
  $('selection-text').textContent = count + (count === 1 ? ' item selected' : ' items selected');
  $('queue').textContent = 'Sync ' + count + (count === 1 ? ' item' : ' items');
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------
function renderJobs() {
  const counts = {all: jobs.length};
  for (const job of jobs) { const g = statusInfo(job.status).group; counts[g] = (counts[g] || 0) + 1; }
  $('job-filters').replaceChildren(...JOB_FILTERS.map(([key, label]) => el('button', {
    class: 'chip' + (jobFilter === key ? ' active' : ''), role: 'radio', 'aria-checked': String(jobFilter === key),
    onclick: () => { jobFilter = key; renderJobs(); },
  }, label, el('span', {class: 'count'}, counts[key] || 0))));
  const shown = jobs.filter(job => jobFilter === 'all' || statusInfo(job.status).group === jobFilter);
  $('jobs').replaceChildren(...shown.map(job => {
    const row = el('tr', {class: current && current.id === job.id ? 'current' : null},
      el('td', {}, el('div', {class: 'item-title'}, jobTitle(job)),
        el('div', {class: 'item-sub'}, fileName(job.payload.subtitle_path))),
      el('td', {}, badge(job.status)),
      el('td', {title: new Date(job.created * 1000).toLocaleString()}, relativeTime(job.created)),
      el('td', {class: 'right'}, el('button', {class: 'ghost', onclick: () => action(() => openJob(job.id))}, 'Open')));
    row.addEventListener('dblclick', () => action(() => openJob(job.id)));
    return row;
  }));
  $('jobs-count').textContent = jobs.length;
  $('jobs-empty').hidden = shown.length > 0;
  $('jobs-empty').textContent = jobs.length ? 'No jobs match this filter.' : 'No jobs yet. Select items in the Library and press Sync.';
}

function renderInbox() {
  const queue = reviewQueue();
  $('inbox').hidden = queue.length === 0;
  $('inbox-title').textContent = queue.length === 1 ? '1 proposal is ready to review' : queue.length + ' proposals are ready to review';
  const confident = queue.filter(job => job.report.validation && job.report.validation.eligible).length;
  $('inbox-detail').textContent = confident ? ' · ' + confident + ' passed every confidence check' : '';
}

// ---------------------------------------------------------------------------
// Job drawer
// ---------------------------------------------------------------------------
function stat(label, value, tone) {
  return [el('div', {}, el('dt', {}, label), el('dd', {class: tone ? 'tone-' + tone : null}, value))];
}

function nextInQueue() {
  const queue = reviewQueue().filter(job => !current || job.id !== current.id);
  return queue.find(job => !skipped.has(job.id)) || null;
}

async function openJob(id) {
  current = await request('/api/jobs/' + id);
  const job = current, report = job.report || {};
  const status = job.status;
  $('job-title').textContent = jobTitle(job);
  $('job-path').textContent = job.payload.subtitle_path;
  $('job-status').replaceChildren(badge(status));
  $('job-reason').textContent = report.reason || (BUSY.includes(status) ? 'Waiting for the worker to pick this up.' : '');

  const cues = report.preview || report.cues || [];
  const shifts = cues.filter(c => c.before && c.after).map(c => c.after[0] - c.before[0]);
  const stats = [];
  const v = report.validation;
  if (v && v.direct_coverage != null) {
    stats.push(...stat('Measured from audio', Math.round(v.direct_coverage * 100) + '%' +
      (v.spoken_cues ? ' of ' + v.spoken_cues + ' spoken cues' : ''), v.eligible ? 'ok' : 'warn'));
  }
  if (v && v.eligible != null) {
    stats.push(...stat('Confidence checks', v.eligible ? 'All passed' : (v.reasons || []).join('; ') || 'Not passed', v.eligible ? 'ok' : 'warn'));
  }
  if (shifts.length) stats.push(...stat('Typical shift', formatShift(median(shifts))));
  if (report.cue_count) stats.push(...stat('Cues', report.cue_count));
  if (report.worker) stats.push(...stat('Worker', report.worker));
  if (report.engine && report.engine.name) stats.push(...stat('Engine', [report.engine.name, report.engine.version].filter(Boolean).join(' ')));
  if (report.audio_index != null) stats.push(...stat('Audio track', '#' + report.audio_index));
  stats.push(...stat('Updated', relativeTime(job.updated || job.created)));
  $('job-stats').replaceChildren(...stats);

  // Only show the actions that make sense for this state.
  $('cancel').hidden = !['queued', 'awaiting_worker', 'worker_running'].includes(status);
  $('rollback').hidden = status !== 'applied';
  $('job-actions').hidden = $('cancel').hidden && $('rollback').hidden;
  const canEdit = ![...BUSY, 'applied', 'rolled_back', 'cancelled'].includes(status);
  $('manual-section').hidden = !canEdit;
  $('manual-section').open = ['needs_review', 'uncertain'].includes(status) && !report.manual;
  $('audio-section').hidden = BUSY.includes(status);
  $('audio-section').open = status === 'needs_audio_track';
  $('audio').value = job.payload.audio_index ?? '';

  const canApply = status === 'awaiting_apply';
  const next = canApply ? nextInQueue() : null;
  $('apply-bar').hidden = !canApply;
  $('apply-next').hidden = !next;
  $('skip').hidden = !next;
  $('apply').className = next ? 'secondary' : 'primary';

  const hasAfter = cues.some(c => c.after);
  $('cue-section').hidden = cues.length === 0;
  $('cue-section').querySelector('h3').textContent = hasAfter ? 'Proposed timing' : 'Current timing';
  $('cue-section').querySelector('.legend').hidden = !cues.some(c => c.evidence);
  $('cues').replaceChildren(...cues.map(cue => {
    const index = cue.cue_index ?? cue.index;
    const before = cue.before || [cue.start, cue.end];
    const delta = cue.after ? cue.after[0] - before[0] : NaN;
    const pick = el('button', {class: 'cue-index', title: 'Use as manual anchor',
      onclick: () => addAnchor(index, cue.after ? cue.after[0] : before[0])}, index);
    return el('tr', {class: cue.evidence ? 'ev-' + cue.evidence : null},
      el('td', {}, cue.evidence ? el('i', {class: 'dot ' + cue.evidence, title: cue.evidence.replace('_', ' ')}) : null, pick),
      el('td', {class: 'cue-text'}, cue.text),
      el('td', {class: 'mono'}, formatTime(before[0]) + ' → ' + formatTime(before[1])),
      el('td', {class: 'mono'}, cue.after ? formatTime(cue.after[0]) + ' → ' + formatTime(cue.after[1]) : '—'),
      el('td', {class: 'mono shift' + (Math.abs(delta) >= 0.05 ? ' moved' : '')}, formatShift(delta)));
  }));
  const total = report.cue_count || cues.length;
  $('cue-note').textContent = total > cues.length ? 'Showing the first ' + cues.length + ' of ' + total + ' cues. Apply always writes the complete file.' : '';
  $('job-evidence').textContent = JSON.stringify({
    status, audio_index: report.audio_index, media: report.media, validation: report.validation,
    engine: report.engine, diagnostics: report.diagnostics,
  }, null, 2);

  showDrawer(true);
  renderJobs();
}

function addAnchor(index, time) {
  const area = $('anchors');
  $('manual-section').hidden = false;
  $('manual-section').open = true;
  area.value = (area.value.trim() ? area.value.trim() + '\n' : '') + index + ', ' + Number(time).toFixed(2);
  area.focus();
}

function showDrawer(open) {
  $('drawer').hidden = !open;
  $('drawer-backdrop').hidden = !open;
  document.body.classList.toggle('drawer-open', open);
  if (!open) { current = null; $('anchors').value = ''; renderJobs(); }
}

async function applyCurrent(goNext) {
  const job = current;
  const next = goNext ? nextInQueue() : null;
  await request('/api/jobs/' + job.id + '/apply', {});
  await refresh();
  toast('Applied to ' + jobTitle(job) + '. The original is backed up.');
  if (next) await openJob(next.id); else await openJob(job.id);
}

// ---------------------------------------------------------------------------
// GPU worker presence (remote-gpu backend only)
// ---------------------------------------------------------------------------
let workerBackend = false;

async function refreshWorkers() {
  if (!workerBackend) return;
  const {data} = await request('/api/workers');
  const pill = $('workers');
  pill.hidden = data.length === 0;
  const online = data.filter(w => w.online), busy = online.filter(w => w.job_id);
  const waiting = jobs.filter(job => job.status === 'awaiting_worker').length;
  if (busy.length) {
    pill.className = 'worker-pill busy';
    pill.textContent = busy.length === 1 ? busy[0].name + ' is working' : busy.length + ' workers busy';
  } else if (online.length) {
    pill.className = 'worker-pill online';
    pill.textContent = online.length === 1 ? online[0].name + ' online' : online.length + ' workers online';
  } else {
    pill.className = 'worker-pill offline';
    pill.textContent = 'GPU worker offline' + (waiting ? ' · ' + waiting + ' waiting' : '');
  }
  pill.setAttribute('aria-label', pill.textContent);
  pill.title = data.map(w => w.name + ': ' + (w.last_seen ? 'last seen ' + relativeTime(w.last_seen) : 'not seen since the server started')
    + (w.job_id ? ', processing a job' : '')).join('\n');
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------
function selectTab(name) {
  for (const tab of ['library', 'jobs']) {
    $('tab-' + tab).setAttribute('aria-selected', String(tab === name));
    $('view-' + tab).hidden = tab !== name;
  }
}
$('tab-library').onclick = () => selectTab('library');
$('tab-jobs').onclick = () => selectTab('jobs');

async function importLibrary(button) {
  await action(async () => {
    toast('Reading your library from Bazarr…', 'info');
    const result = await request('/api/catalog/import', {});
    await refresh();
    toast('Imported ' + result.imported + ' subtitles. Nothing was analysed or changed.');
  }, button);
}
$('import').onclick = () => importLibrary($('import'));
$('import-empty').onclick = () => importLibrary($('import-empty'));

for (const id of ['filter']) $(id).oninput = renderLibrary;
for (const id of ['kind', 'sync-filter', 'show-ineligible']) $(id).onchange = renderLibrary;
$('expand-all').onclick = () => {
  for (const group of buildGroups(catalog.filter(visible))) {
    expanded.add(group.key);
    for (const child of group.children || []) expanded.add(child.key);
  }
  renderLibrary();
};
$('collapse-all').onclick = () => { expanded.clear(); renderLibrary(); };
$('clear-selection').onclick = () => { selected.clear(); renderLibrary(); renderSelection(); };

$('queue').onclick = () => action(async () => {
  const items = catalog.filter(item => selected.has(item.id)).sort((a, b) => itemTitle(a).localeCompare(itemTitle(b)));
  const active = items.filter(item => syncGroup(item) === 'active').length;
  const done = items.filter(item => ['done', 'review'].includes(syncGroup(item))).length;
  const notes = [];
  if (active) notes.push(active + ' already in progress (unchanged files reuse their existing job).');
  if (done) notes.push(done + ' already synced or waiting for review; they will be analysed again if the file has changed.');
  const names = items.slice(0, 10).map(itemTitle);
  if (items.length > 10) names.push('… and ' + (items.length - 10) + ' more');
  const ok = await confirmDialog({
    title: 'Sync ' + items.length + (items.length === 1 ? ' item?' : ' items?'),
    text: 'Each item is analysed and comes back as a proposal for you to review. Nothing is written until you Apply. ' + notes.join(' '),
    items: names, ok: 'Start sync',
  });
  if (!ok) return;
  await request('/api/catalog/queue', {ids: items.map(item => item.id)});
  selected.clear();
  await refresh();
  toast('Queued ' + items.length + (items.length === 1 ? ' item.' : ' items.') + ' Track progress in Jobs.');
}, $('queue'));

$('refresh').onclick = () => action(refresh, $('refresh'));
$('start-review').onclick = () => action(async () => {
  skipped.clear();
  const first = reviewQueue()[0];
  if (first) await openJob(first.id);
});

$('close-drawer').onclick = () => showDrawer(false);
$('drawer-backdrop').onclick = () => showDrawer(false);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('drawer').hidden && !$('confirm').open) showDrawer(false);
});

$('apply').onclick = () => action(() => applyCurrent(false), $('apply'));
$('apply-next').onclick = () => action(() => applyCurrent(true), $('apply-next'));
$('skip').onclick = () => action(async () => {
  skipped.add(current.id);
  const next = nextInQueue();
  if (next) await openJob(next.id);
});

$('retry').onclick = () => action(async () => {
  const text = $('audio').value;
  const result = await request('/api/jobs/' + current.id + '/retry', {audio_index: text === '' ? null : Number(text)});
  await refresh();
  await openJob(result.id);
  toast('Retry queued.');
}, $('retry'));

$('preview').onclick = () => action(async () => {
  const anchors = $('anchors').value.split('\n').filter(x => x.trim()).map(line => {
    const values = line.split(',');
    if (values.length !== 2 || values.some(x => !x.trim())) throw Error('Write each anchor as: cue number, start seconds');
    const cue_index = Number(values[0]), time = Number(values[1]);
    if (!Number.isInteger(cue_index) || !Number.isFinite(time)) throw Error('Anchor values must be numbers');
    return {cue_index, time};
  });
  if (!anchors.length) throw Error('Add at least one anchor first');
  await request('/api/jobs/' + current.id + '/preview', {anchors});
  await refresh();
  await openJob(current.id);
  toast('Preview ready. Check the proposed times, then Apply.');
}, $('preview'));

$('cancel').onclick = () => action(async () => {
  if (!await confirmDialog({title: 'Cancel this job?', text: 'If a worker is processing it, its result will be discarded.', ok: 'Cancel job', danger: true})) return;
  await request('/api/jobs/' + current.id + '/cancel', {});
  await refresh();
  await openJob(current.id);
  toast('Job cancelled.');
});

$('rollback').onclick = () => action(async () => {
  if (!await confirmDialog({title: 'Restore the original subtitle?', text: 'This is refused if the file was changed after Apply, for example by a new Bazarr download.', ok: 'Roll back', danger: true})) return;
  await request('/api/jobs/' + current.id + '/rollback', {});
  await refresh();
  await openJob(current.id);
  toast('Original subtitle restored.');
});

action(async () => {
  const health = await request('/healthz');
  $('mode').textContent = health.backend === 'disabled' ? 'Manual timing mode'
    : health.backend === 'remote-gpu' ? 'Desktop GPU worker · ' + (health.automatic_apply_enabled ? 'confident proposals apply automatically' : 'you review every change')
    : 'Experimental CPU analysis';
  workerBackend = health.backend === 'remote-gpu';
  if (health.automatic_apply_enabled) {
    $('notice').textContent = 'Automatic apply is on: proposals that pass every confidence check are written straight away. Everything else waits for your review. Every change is backed up and can be rolled back.';
  }
  await refresh();
  await refreshWorkers();
});

setInterval(async () => {
  if (document.hidden) return;
  try {
    jobs = (await request('/api/jobs')).data;
    renderAll();
    await refreshWorkers();
    $('mode').classList.remove('offline');
    if (current && BUSY.includes(current.status) && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)) {
      const updated = jobs.find(x => x.id === current.id);
      if (updated && updated.status !== current.status) await openJob(current.id);
    }
  } catch {
    $('mode').textContent = 'Connection lost · retrying';
    $('mode').classList.add('offline');
  }
}, 4000);
