// Turns a video's stream lists into the ready-made picks offered by the popup and the on-page
// download button.

import { planOutput } from './output.js';

const DEFAULT_MAX_RES = 1080;
const MP3_BYTES_PER_SECOND = 24000; // ~190 kbps VBR

// One MP4 per video quality, paired with the best AAC audio so it stays a plain MP4, plus two
// audio picks: the best Opus stream saved as-is, and an MP3 converted from the best stereo
// stream. Both format lists are sorted best-first, so the first match is the one to keep.
export function buildChoices(info) {
  const tracks = info.audio.filter((f) => f.trackDefault && !f.drc);
  const stereo = tracks.filter((f) => f.channels <= 2);
  const aac = stereo.find((f) => f.codec === 'mp4a') || tracks.find((f) => f.codec === 'mp4a') || stereo[0] || tracks[0] || null;
  const opus = tracks.find((f) => f.codec === 'opus') || tracks[0]; // rare videos have no Opus
  const mp3Source = stereo[0] || tracks[0];

  const list = [];
  // H.264 sorts ahead of AV1 at the same quality, so the first of each keeps the most compatible.
  const seen = new Set();
  for (const video of info.video) {
    if (video.container !== 'mp4') continue;
    const key = video.qualityLabel || video.res;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(makeChoice(info, 'Video', video, aac));
  }
  if (opus) list.push(makeChoice(info, 'Audio only', null, opus));
  if (mp3Source) list.push(makeChoice(info, 'Audio only', null, mp3Source, 'mp3'));
  return list;
}

function makeChoice(info, group, video, audio, audioFormat = 'original') {
  const plan = planOutput(video, audio, audioFormat);
  const size = plan.convert
    ? info.lengthSeconds * MP3_BYTES_PER_SECOND
    : (video?.size || 0) + (audio?.size || 0);
  const name = [
    video && (video.qualityLabel || `${video.res}p`),
    plan.ext.toUpperCase(),
    !video && !plan.convert && kbps(audio),
  ].filter(Boolean).join(' · ');
  const sizeLabel = size ? formatSize(size) : '';
  return {
    group,
    video,
    audio,
    plan,
    size,
    name,
    sizeLabel,
    label: sizeLabel ? `${name} · ${sizeLabel}` : name,
  };
}

// Up to 1080p by default: plays everywhere and merges quickly. Higher is one click away.
export function defaultChoice(choices) {
  const videos = choices.filter((c) => c.video);
  const pick = videos.find((c) => c.video.res <= DEFAULT_MAX_RES && !c.video.hdr)
    || videos.at(-1)
    || choices[0];
  return pick ? choices.indexOf(pick) : -1;
}

function kbps(f) {
  return `${Math.round(f.bitrate / 1000)} kbps`;
}

function formatSize(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(bytes >= 100 * 1024 ** 2 ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
