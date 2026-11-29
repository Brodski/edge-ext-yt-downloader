// Offscreen document: downloads the chosen streams and merges/converts them with ffmpeg.wasm.
// It lives here rather than in the popup (closes when you click away) or the service worker
// (can't run long jobs or hold large blobs).

import { FFmpeg } from '../vendor/ffmpeg/index.js';
import { ffmpegArgs, canEmbedCover, pictureTag } from '../lib/output.js';

const CHUNK_SIZE = 10 * 1024 * 1024; // YouTube rejects or throttles large single requests
const PARALLEL_CHUNKS = 3;
const MAX_ATTEMPTS = 4;
const REPORT_INTERVAL_MS = 250;
// Largest first. maxresdefault (1280x720) is missing on some videos; hqdefault always exists.
const COVER_NAMES = ['maxresdefault', 'sddefault', 'hqdefault'];

const queue = [];
const controllers = new Map();
let busy = false;

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return;
  switch (msg.type) {
    case 'run-job':
      queue.push(msg.job);
      pump();
      break;
    case 'cancel-job':
      cancel(msg.id);
      break;
    case 'revoke':
      URL.revokeObjectURL(msg.url);
      break;
  }
  sendResponse({ ok: true });
});

function send(msg) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

function report(id, patch) {
  send({ type: 'job-update', id, patch });
}

function throttled(fn) {
  let last = 0;
  return () => {
    const now = Date.now();
    if (now - last >= REPORT_INTERVAL_MS) {
      last = now;
      fn();
    }
  };
}

async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const job = queue.shift();
    const controller = new AbortController();
    controllers.set(job.id, controller);
    try {
      const blob = await runJob(job, controller.signal);
      report(job.id, { status: 'saving', progress: 1, detail: 'Saving file…' });
      send({ type: 'job-file', id: job.id, url: URL.createObjectURL(blob) });
    } catch (e) {
      if (controller.signal.aborted) report(job.id, { status: 'canceled', detail: 'Canceled' });
      else report(job.id, { status: 'error', detail: e?.message || String(e) });
    } finally {
      controllers.delete(job.id);
    }
  }
  busy = false;
}

function cancel(id) {
  const i = queue.findIndex((j) => j.id === id);
  if (i >= 0) {
    queue.splice(i, 1);
    report(id, { status: 'canceled', detail: 'Canceled' });
  } else {
    controllers.get(id)?.abort();
  }
}

async function runJob(job, signal) {
  const streams = [job.video, job.audio].filter(Boolean);
  const total = streams.reduce((n, s) => n + s.size, 0);
  let received = 0;
  const reportProgress = throttled(() => report(job.id, {
    status: 'downloading',
    progress: total ? received / total : 0,
    detail: total ? `Downloading ${mb(received)} of ${mb(total)}` : `Downloading ${mb(received)}`,
  }));

  report(job.id, { status: 'downloading', progress: 0, detail: 'Starting download…' });
  const [cover, ...blobs] = await Promise.all([
    fetchCover(job, signal),
    ...streams.map((s) => downloadStream(s, signal, (n) => {
      received += n;
      reportProgress();
    })),
  ]);

  report(job.id, { status: 'processing', progress: 0, detail: job.plan.convert ? 'Converting to MP3…' : 'Merging…' });
  const inputs = streams.map((s, i) => ({ name: `${s.kind}.${s.container}`, blob: blobs[i] }));
  return runFfmpeg(job, inputs, cover, signal);
}

// The video's YouTube thumbnail, for cover art. Best effort: a missing thumbnail never fails
// the download.
async function fetchCover(job, signal) {
  if (!job.videoId || !canEmbedCover(job.plan.ext)) return null;
  for (const name of COVER_NAMES) {
    try {
      const res = await fetch(`https://i.ytimg.com/vi/${job.videoId}/${name}.jpg`, { signal, credentials: 'omit' });
      if (!res.ok) continue;
      const blob = await res.blob();
      const bitmap = await createImageBitmap(blob); // also proves it's a real image
      const { width, height } = bitmap;
      bitmap.close();
      return { blob, width, height };
    } catch (e) {
      if (signal.aborted) throw e;
    }
  }
  return null;
}

async function downloadStream(stream, signal, onBytes) {
  if (!stream.size) return fetchWhole(stream, signal, onBytes);

  const ranges = [];
  for (let start = 0; start < stream.size; start += CHUNK_SIZE) {
    ranges.push([start, Math.min(start + CHUNK_SIZE, stream.size) - 1]);
  }
  // Stop the sibling chunk fetches as soon as one fails for good.
  const inner = new AbortController();
  const forwardAbort = () => inner.abort(signal.reason);
  signal.addEventListener('abort', forwardAbort, { once: true });

  const parts = new Array(ranges.length);
  let next = 0;
  const worker = async () => {
    while (next < ranges.length) {
      const i = next++;
      parts[i] = await fetchRange(stream.url, ranges[i][0], ranges[i][1], inner.signal, onBytes);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PARALLEL_CHUNKS, ranges.length) }, worker));
  } catch (e) {
    inner.abort(e);
    throw e;
  } finally {
    signal.removeEventListener('abort', forwardAbort);
  }
  return new Blob(parts, { type: stream.mimeType });
}

async function fetchRange(url, start, end, signal, onBytes) {
  const expected = end - start + 1;
  for (let attempt = 1; ; attempt++) {
    let got = 0;
    try {
      const res = await fetch(`${url}&range=${start}-${end}`, { signal, credentials: 'omit', cache: 'no-store' });
      if (!res.ok) throw httpError(res.status);
      const buf = new Uint8Array(expected);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (got + value.length > expected) throw new Error('The server sent more data than expected.');
        buf.set(value, got);
        got += value.length;
        onBytes(value.length);
      }
      if (got !== expected) throw new Error(`Download cut off (${got} of ${expected} bytes).`);
      return buf;
    } catch (e) {
      onBytes(-got);
      if (signal.aborted || e.fatal || attempt >= MAX_ATTEMPTS) throw e;
      await sleep(1000 * attempt, signal);
    }
  }
}

// Fallback for the rare format without a known size: one streamed request.
async function fetchWhole(stream, signal, onBytes) {
  const res = await fetch(stream.url, { signal, credentials: 'omit', cache: 'no-store' });
  if (!res.ok) throw httpError(res.status);
  const parts = [];
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    onBytes(value.length);
  }
  return new Blob(parts, { type: stream.mimeType });
}

function httpError(status) {
  const e = new Error(status === 403
    ? 'YouTube refused the download (HTTP 403). Reopen the popup and try again. If it keeps happening, YouTube changed something and the extension needs an update.'
    : `Download failed (HTTP ${status}).`);
  e.fatal = status === 403 || status === 404 || status === 410;
  return e;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

async function runFfmpeg(job, inputs, cover, signal) {
  const ffmpeg = new FFmpeg();
  const log = [];
  ffmpeg.on('log', ({ message }) => {
    log.push(message);
    if (log.length > 40) log.shift();
  });
  let progress = 0;
  const reportProgress = throttled(() => report(job.id, { progress }));
  ffmpeg.on('progress', ({ progress: p }) => {
    progress = Math.min(Math.max(p, 0), 1);
    reportProgress();
  });

  const onAbort = () => ffmpeg.terminate();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await ffmpeg.load({
      coreURL: chrome.runtime.getURL('vendor/ffmpeg/core/ffmpeg-core.js'),
      wasmURL: chrome.runtime.getURL('vendor/ffmpeg/core/ffmpeg-core.wasm'),
    });
    // WORKERFS lets ffmpeg read the downloaded blobs in place instead of copying them into
    // its own memory, which is what makes large videos possible.
    const blobs = inputs.map((i) => ({ name: i.name, data: i.blob }));
    let coverArg = null;
    if (cover) {
      blobs.push({ name: 'cover.jpg', data: cover.blob });
      coverArg = { path: '/in/cover.jpg' };
      if (job.plan.ext === 'opus') {
        coverArg.tag = pictureTag(new Uint8Array(await cover.blob.arrayBuffer()), 'image/jpeg', cover.width, cover.height);
      }
    }
    await ffmpeg.createDir('/in');
    await ffmpeg.mount('WORKERFS', { blobs }, '/in');
    const paths = inputs.map((i) => `/in/${i.name}`);
    const out = `/out.${job.plan.ext}`;
    let code = await ffmpeg.exec(ffmpegArgs(job, paths, out, coverArg));
    if (code !== 0 && coverArg && !signal.aborted) {
      // Never lose a download over the thumbnail: try once more without it.
      console.warn('Embedding the thumbnail failed, saving without it.', log.slice(-3).join(' '));
      await ffmpeg.deleteFile(out).catch(() => {});
      code = await ffmpeg.exec(ffmpegArgs(job, paths, out));
    }
    if (code !== 0) throw new Error(`ffmpeg failed (exit code ${code}): ${log.slice(-3).join(' ').trim()}`);
    const data = await ffmpeg.readFile(out);
    return new Blob([data], { type: job.plan.mime });
  } finally {
    signal.removeEventListener('abort', onAbort);
    ffmpeg.terminate();
  }
}

function mb(bytes) {
  return `${(bytes / 1048576).toFixed(1)} MB`;
}
