import { parseVideoId, fetchVideoInfo } from '../lib/youtube.js';
import { buildChoices, defaultChoice } from '../lib/choices.js';

const $ = (id) => document.getElementById(id);
const ACTIVE = new Set(['queued', 'downloading', 'processing', 'saving']);
const LARGE_FILE_BYTES = 2 * 1024 ** 3;

let info = null;
let choices = [];
const jobElements = new Map();

$('choice').addEventListener('change', update);
$('download').addEventListener('click', startDownload);
$('clear').addEventListener('click', () => chrome.runtime.sendMessage({ type: 'clear-finished' }));

chrome.storage.session.onChanged.addListener((changes) => {
  if (changes.jobs) renderJobs(changes.jobs.newValue || {});
});
chrome.storage.session.get({ jobs: {} }).then(({ jobs }) => renderJobs(jobs));
load();

async function load() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const videoId = tab?.url ? parseVideoId(tab.url) : null;
  if (!videoId) {
    showStatus('Open a YouTube video, then click this button again.');
    return;
  }
  showStatus('Loading available qualities…', 'loading');
  try {
    info = await fetchVideoInfo(tab.id, videoId);
  } catch (e) {
    showStatus(`Couldn't load this video. ${e.message}`, 'error');
    return;
  }
  renderPicker();
}

function showStatus(text, kind = '') {
  $('status').textContent = text;
  $('status').className = `status ${kind}`;
  $('status').hidden = false;
  $('picker').hidden = true;
}

function renderPicker() {
  $('thumb').src = info.thumbnail;
  $('title').textContent = info.title;
  $('meta').textContent = [info.author, formatDuration(info.lengthSeconds)].filter(Boolean).join(' · ');
  choices = buildChoices(info);
  const groups = ['Video', 'Audio only'].map((name) => {
    const group = document.createElement('optgroup');
    group.label = name;
    choices.forEach((c, i) => {
      if (c.group === name) group.append(new Option(c.label, String(i)));
    });
    return group;
  }).filter((g) => g.children.length);
  $('choice').replaceChildren(...groups);
  $('choice').value = String(defaultChoice(choices));
  $('status').hidden = true;
  $('picker').hidden = false;
  update();
}

function selectedChoice() {
  return choices[Number($('choice').value)] || null;
}

function update() {
  const choice = selectedChoice();
  $('warning').hidden = true;
  $('download').disabled = !choice;
  if (choice?.size > LARGE_FILE_BYTES) {
    $('warning').textContent = 'This is a very large file. The browser may run out of memory while merging it. If it fails, pick a lower quality.';
    $('warning').hidden = false;
  }
}

async function startDownload() {
  const choice = selectedChoice();
  if (!choice) return;
  const { video, audio, plan, name: label } = choice;

  $('download').disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'start-job',
      job: { title: info.title, author: info.author, videoId: info.videoId, video, audio, plan, label },
    });
    if (res?.error) throw new Error(res.error);
  } catch (e) {
    $('warning').textContent = `Couldn't start the download: ${e.message}`;
    $('warning').hidden = false;
  } finally {
    $('download').disabled = false;
  }
}

function renderJobs(jobs) {
  const list = Object.values(jobs).sort((a, b) => b.createdAt - a.createdAt);
  $('jobs-section').hidden = list.length === 0;

  for (const [id, el] of jobElements) {
    if (!jobs[id]) {
      el.root.remove();
      jobElements.delete(id);
    }
  }
  list.forEach((job, index) => {
    let el = jobElements.get(job.id);
    if (!el) {
      el = createJobElement(job);
      jobElements.set(job.id, el);
    }
    const ul = $('jobs');
    if (ul.children[index] !== el.root) ul.insertBefore(el.root, ul.children[index] || null);
    updateJobElement(el, job);
  });
}

function createJobElement(job) {
  const root = document.createElement('li');
  const name = document.createElement('p');
  name.className = 'job-name';
  name.textContent = job.filename;
  name.title = job.filename;
  const label = document.createElement('p');
  label.className = 'job-detail';
  label.textContent = job.label;
  const bar = document.createElement('div');
  bar.className = 'bar';
  const fill = document.createElement('span');
  bar.append(fill);
  const line = document.createElement('div');
  line.className = 'job-line';
  const detail = document.createElement('p');
  detail.className = 'job-detail';
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'link';
  action.addEventListener('click', () => {
    const current = action.dataset;
    if (current.kind === 'cancel') chrome.runtime.sendMessage({ type: 'cancel-job', id: job.id });
    if (current.kind === 'show') chrome.downloads.show(Number(current.downloadId));
  });
  line.append(detail, action);
  root.append(name, label, bar, line);
  return { root, bar, fill, detail, action };
}

function updateJobElement(el, job) {
  const active = ACTIVE.has(job.status);
  el.root.className = `job ${job.status}`;
  el.bar.hidden = !active;
  el.fill.style.width = `${Math.round((job.progress || 0) * 100)}%`;
  el.detail.textContent = job.status === 'processing'
    ? `${job.detail} ${Math.round((job.progress || 0) * 100)}%`
    : job.detail;

  if (active && job.status !== 'saving') {
    el.action.hidden = false;
    el.action.textContent = 'Cancel';
    el.action.dataset.kind = 'cancel';
  } else if (job.status === 'done' && job.downloadId != null) {
    el.action.hidden = false;
    el.action.textContent = 'Show in folder';
    el.action.dataset.kind = 'show';
    el.action.dataset.downloadId = job.downloadId;
  } else {
    el.action.hidden = true;
    el.action.dataset.kind = '';
  }
}

function formatDuration(seconds) {
  if (!seconds) return '';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = String(seconds % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
