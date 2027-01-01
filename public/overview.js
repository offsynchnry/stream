import { play } from '/player.js';
import { arrange } from '/layout.js';

const $ = (id) => document.getElementById(id);
const wall = $('wall');
const REFRESH_MS = 3000;
const STORAGE_KEY = 'overview';

// Browsers open at most 6 connections per address, and every video file keeps
// one busy. Files beyond the first few therefore use the server's extra ports.
const FILES_ON_MAIN_PORT = 4;

const entries = new Map(); // stream id -> { stream, link, tile?, video?, stop?, port? }
const state = { layout: 'auto', order: [], hidden: [], ...load() };
let mediaPorts = [];

function load() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY)); } catch { return null; }
}
const save = () => {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch { /* layout is just not remembered */ }
};

// ----------------------------------------------------------------- streams

async function refresh() {
  try {
    const res = await fetch('/api/streams');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    mediaPorts = data.mediaPorts;
    sync(data.streams);
    $('offline').hidden = true;
  } catch (err) {
    console.error(err);
    $('offline').hidden = false;
  }
  setTimeout(refresh, REFRESH_MS);
}

function sync(streams) {
  const ids = new Set(streams.map((s) => s.id));
  for (const [id, entry] of entries) {
    if (ids.has(id)) continue;
    closeTile(entry);
    entry.link.remove();
    entries.delete(id);
  }
  for (const stream of streams) {
    if (!entries.has(stream.id)) entries.set(stream.id, { stream, link: addLink(stream) });
  }
  state.order = [...new Set([...state.order.filter((id) => ids.has(id)), ...ids])];
  state.hidden = state.hidden.filter((id) => ids.has(id));
  update();
}

function update() {
  for (const [id, entry] of entries) {
    const visible = !state.hidden.includes(id);
    entry.link.querySelector('input').checked = visible;
    if (visible && !entry.tile) openTile(entry);
    if (!visible) closeTile(entry);
  }
  for (const button of $('layouts').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', button.dataset.layout === state.layout);
  }
  place();
  save();
}

function setVisible(id, visible) {
  state.hidden = state.hidden.filter((other) => other !== id);
  if (!visible) state.hidden.push(id);
  update();
}

const titleOf = (stream) => `${stream.name} · ${stream.host}`;

function addLink(stream) {
  const item = $('link').content.cloneNode(true).firstElementChild;
  const box = item.querySelector('input');
  const link = item.querySelector('a');
  box.setAttribute('aria-label', `Show ${titleOf(stream)}`);
  box.onchange = () => setVisible(stream.id, box.checked);
  link.href = stream.watchPath;
  link.textContent = titleOf(stream);
  link.title = `Open ${titleOf(stream)} on its own`;
  $('links').append(item);
  return item;
}

// ------------------------------------------------------------------- tiles

function openTile(entry) {
  const { stream } = entry;
  const tile = $('tile').content.cloneNode(true).firstElementChild;
  const find = (selector) => tile.querySelector(selector);
  Object.assign(entry, { tile, video: find('video') });
  tile.dataset.id = stream.id;
  tile.setAttribute('aria-label', titleOf(stream));
  find('.move').textContent = titleOf(stream);
  find('.hide').onclick = () => setVisible(stream.id, false);
  find('.retry').onclick = () => { stopVideo(entry); startVideo(entry); };
  entry.video.muted = true; // browsers only autoplay muted videos
  entry.video.onvolumechange = () => {
    if (entry.video.muted) return;
    for (const other of entries.values()) if (other !== entry && other.video) other.video.muted = true;
  };
  enableMoving(find('.move'), tile);
  wall.append(tile);
  startVideo(entry);
}

function closeTile(entry) {
  if (!entry.tile) return;
  stopVideo(entry);
  entry.tile.remove();
  entry.tile = entry.video = undefined;
}

function startVideo(entry) {
  const problem = entry.tile.querySelector('.problem');
  problem.hidden = true;
  let src = entry.stream.mediaPath;
  if (entry.stream.kind === 'file') {
    entry.port = pickPort();
    if (entry.port !== 'main') src = `http://${location.hostname}:${entry.port}${src}`;
  }
  entry.stop = play(entry.video, entry.stream, (message) => {
    problem.querySelector('p').textContent = message;
    problem.hidden = false;
  }, { src, hlsOptions: { capLevelToPlayerSize: true } }); // small tiles don't need full resolution
}

function stopVideo(entry) {
  entry.stop?.();
  entry.stop = entry.port = undefined;
}

function pickPort() {
  const used = (port) => [...entries.values()].filter((e) => e.port === port).length;
  if (!mediaPorts.length || used('main') < FILES_ON_MAIN_PORT) return 'main';
  return mediaPorts.reduce((a, b) => (used(b) < used(a) ? b : a));
}

// --------------------------------------------------------------- placement

const visibleIds = () => state.order.filter((id) => entries.get(id)?.tile);

// Tiles are only repositioned, never moved in the DOM: that would pause them.
function place() {
  const ids = visibleIds();
  const cells = arrange(ids.length, state.layout, wall.clientWidth, wall.clientHeight);
  ids.forEach((id, i) => {
    const { x, y, w, h } = cells[i];
    const percent = (n) => `${n * 100}%`;
    Object.assign(entries.get(id).tile.style, { left: percent(x), top: percent(y), width: percent(w), height: percent(h) });
  });
  $('empty').hidden = ids.length > 0;
  $('empty').textContent = entries.size
    ? 'All streams are hidden. Tick one above to show it.'
    : 'Nothing is being restreamed yet. New streams appear here by themselves.';
}

function swap(a, b) {
  const { order } = state;
  const [i, j] = [order.indexOf(a), order.indexOf(b)];
  if (i < 0 || j < 0) return;
  [order[i], order[j]] = [order[j], order[i]];
  update();
}

function enableMoving(handle, tile) {
  let target = null;
  const setTarget = (next) => {
    target?.classList.remove('drop');
    target = next;
    target?.classList.add('drop');
  };
  const finish = () => { setTarget(null); tile.classList.remove('moving'); };

  handle.onpointerdown = (event) => {
    if (event.button !== 0) return;
    handle.setPointerCapture(event.pointerId);
    tile.classList.add('moving');
  };
  handle.onpointermove = (event) => {
    if (!tile.classList.contains('moving')) return;
    const over = document.elementFromPoint(event.clientX, event.clientY)?.closest('.tile');
    setTarget(over && over !== tile ? over : null);
  };
  handle.onpointerup = () => {
    const other = target?.dataset.id;
    finish();
    if (other) swap(tile.dataset.id, other);
  };
  handle.onpointercancel = finish;
  handle.onkeydown = (event) => {
    const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const ids = visibleIds();
    const other = ids[ids.indexOf(tile.dataset.id) + step];
    if (other) swap(tile.dataset.id, other);
  };
}

// ------------------------------------------------------------------- setup

$('layouts').onclick = (event) => {
  const { layout } = event.target.dataset;
  if (!layout) return;
  state.layout = layout;
  update();
};
$('fullscreen').hidden = !document.fullscreenEnabled;
$('fullscreen').onclick = () => wall.requestFullscreen();
new ResizeObserver(place).observe(wall);

refresh();
