// Service worker: keeps the job list, starts the offscreen document that does the heavy lifting,
// and hands finished files to the browser's download manager.

import { safeFilename } from './lib/output.js';
import { fetchVideoInfo } from './lib/youtube.js';
import { buildChoices, defaultChoice } from './lib/choices.js';

const ACTIVE = new Set(['queued', 'downloading', 'processing', 'saving']);
const TERMINAL = new Set(['done', 'error', 'canceled']);
const OFFSCREEN_URL = 'offscreen/offscreen.html';

// Job state lives in storage.session so the popup can render it and it survives this worker
// being shut down. Every change goes through one queue so updates never overwrite each other.
let stateQueue = Promise.resolve();
function withState(fn) {
  const run = stateQueue.then(async () => {
    const state = await chrome.storage.session.get({ jobs: {}, downloads: {} });
    const result = await fn(state);
    await chrome.storage.session.set(state);
    return result;
  });
  stateQueue = run.catch((e) => console.error(e));
  return run;
}

// Lets the on-page download button show progress for the jobs it started.
chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' });

// If the offscreen document is gone (browser restart, crash), anything still "active" is dead.
withState(async ({ jobs }) => {
  if (await hasOffscreen()) return;
  for (const job of Object.values(jobs)) {
    if (ACTIVE.has(job.status)) Object.assign(job, { status: 'error', detail: 'Interrupted. Please try again.' });
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg?.type) {
    case 'get-choices':
      getChoices(sender.tab?.id, msg.videoId).then(sendResponse, (e) => sendResponse({ error: e.message }));
      return true;
    case 'start-job':
      startJob(msg.job).then((id) => sendResponse({ id }), (e) => sendResponse({ error: e.message }));
      return true;
    case 'cancel-job':
      cancelJob(msg.id);
      break;
    case 'clear-finished':
      withState(({ jobs }) => {
        for (const [id, job] of Object.entries(jobs)) if (TERMINAL.has(job.status)) delete jobs[id];
      });
      break;
    case 'job-update':
      withState(({ jobs }) => {
        const job = jobs[msg.id];
        if (job && !TERMINAL.has(job.status)) Object.assign(job, msg.patch);
      }).then(() => {
        if (TERMINAL.has(msg.patch.status)) closeOffscreenIfIdle();
      });
      break;
    case 'job-file':
      saveFile(msg.id, msg.url);
      break;
  }
});

chrome.downloads.onChanged.addListener((delta) => {
  const state = delta.state?.current;
  if (state !== 'complete' && state !== 'interrupted') return;
  withState(({ jobs, downloads }) => {
    const entry = downloads[delta.id];
    if (!entry) return;
    delete downloads[delta.id];
    revoke(entry.url);
    const job = jobs[entry.jobId];
    if (!job) return;
    if (state === 'complete') Object.assign(job, { status: 'done', progress: 1, detail: 'Saved' });
    else if (delta.error?.current === 'USER_CANCELED') Object.assign(job, { status: 'canceled', detail: 'Save canceled' });
    else Object.assign(job, { status: 'error', detail: `Saving failed (${delta.error?.current || 'unknown error'})` });
  }).then(closeOffscreenIfIdle);
});

// For the on-page button: the same quality list the popup builds, fetched through the asking tab.
async function getChoices(tabId, videoId) {
  if (tabId == null) throw new Error('Not called from a tab.');
  const info = await fetchVideoInfo(tabId, videoId);
  const choices = buildChoices(info);
  return {
    info: { videoId: info.videoId, title: info.title, author: info.author },
    choices,
    defaultIndex: defaultChoice(choices),
  };
}

function startJob(job) {
  const id = crypto.randomUUID();
  return withState(async ({ jobs }) => {
    jobs[id] = {
      id,
      videoId: job.videoId,
      title: job.title,
      label: job.label,
      filename: `${safeFilename(job.title)}.${job.plan.ext}`,
      status: 'queued',
      progress: 0,
      detail: 'Waiting…',
      createdAt: Date.now(),
    };
    await ensureOffscreen();
    await sendToOffscreen({ type: 'run-job', job: { ...job, id } });
    return id;
  });
}

function cancelJob(id) {
  return withState(async ({ jobs }) => {
    const job = jobs[id];
    if (!job || !ACTIVE.has(job.status) || job.status === 'saving') return;
    if (await hasOffscreen()) await sendToOffscreen({ type: 'cancel-job', id }).catch(() => {});
    else Object.assign(job, { status: 'canceled', detail: 'Canceled' });
  });
}

// Runs inside the state queue, so a download-finished event can't be handled before we've
// recorded which job the download belongs to.
function saveFile(id, url) {
  return withState(async ({ jobs, downloads }) => {
    const job = jobs[id];
    if (!job || TERMINAL.has(job.status)) {
      revoke(url);
      return;
    }
    try {
      const downloadId = await chrome.downloads.download({ url, filename: job.filename, conflictAction: 'uniquify' });
      downloads[downloadId] = { jobId: id, url };
      job.downloadId = downloadId;
    } catch (e) {
      revoke(url);
      Object.assign(job, { status: 'error', detail: `Couldn't save the file: ${e.message}` });
    }
  }).then(closeOffscreenIfIdle);
}

function closeOffscreenIfIdle() {
  return withState(async ({ jobs, downloads }) => {
    if (Object.values(jobs).some((j) => ACTIVE.has(j.status)) || Object.keys(downloads).length) return;
    if (await hasOffscreen()) await chrome.offscreen.closeDocument();
  });
}

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['WORKERS', 'BLOBS'],
    justification: 'Downloads the selected streams and merges or converts them with ffmpeg in a worker.',
  });
}

function sendToOffscreen(msg) {
  return chrome.runtime.sendMessage({ target: 'offscreen', ...msg });
}

function revoke(url) {
  sendToOffscreen({ type: 'revoke', url }).catch(() => {});
}
