// Decides what file a chosen video/audio pair becomes and builds the ffmpeg command for it.
// Shared by the popup (to show the result before downloading) and the offscreen document.

const MIME = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  m4a: 'audio/mp4',
  opus: 'audio/ogg',
  mp3: 'audio/mpeg',
};

export function planOutput(video, audio, audioFormat = 'original') {
  let ext;
  if (video) {
    if (!audio) ext = video.container;
    else if (video.container === 'mp4' && audio.codec === 'mp4a') ext = 'mp4';
    else if (video.container === 'webm' && audio.codec === 'opus') ext = 'webm';
    else ext = 'mkv'; // e.g. VP9 + AAC: Matroska holds any mix without re-encoding
  } else {
    ext = audioFormat === 'mp3' ? 'mp3' : audio.codec === 'opus' ? 'opus' : 'm4a';
  }
  return { ext, mime: MIME[ext], convert: ext === 'mp3' };
}

// MP4, M4A and MP3 take the thumbnail as an attached picture stream. Ogg can't carry one, so Opus
// gets it as a tag instead. WebM and MKV go without.
const PICTURE_STREAM_FORMATS = new Set(['mp4', 'm4a', 'mp3']);

export function canEmbedCover(ext) {
  return PICTURE_STREAM_FORMATS.has(ext) || ext === 'opus';
}

// cover: { path } of a JPEG, plus { tag } (from pictureTag) when the output is Opus.
export function ffmpegArgs(job, inputPaths, outPath, cover = null) {
  const ext = job.plan.ext;
  const coverStream = cover && PICTURE_STREAM_FORMATS.has(ext);
  const args = [];
  for (const path of inputPaths) args.push('-i', path);
  if (coverStream) args.push('-i', cover.path);
  inputPaths.forEach((_, i) => args.push('-map', String(i)));
  if (coverStream) args.push('-map', String(inputPaths.length));
  if (ext === 'mp3') {
    // LAME VBR quality 2 (~190 kbps); downmix since MP3 can't hold surround audio.
    args.push('-c:a', 'libmp3lame', '-q:a', '2', '-ac', '2');
    // ID3v2.3 is the version Windows and most players read best.
    if (coverStream) args.push('-c:v', 'copy', '-id3v2_version', '3', '-metadata:s:v:0', 'comment=Cover (front)');
  } else {
    args.push('-c', 'copy');
  }
  if (coverStream) args.push(`-disposition:v:${job.video ? 1 : 0}`, 'attached_pic');
  if (cover?.tag && ext === 'opus') args.push('-metadata:s:a:0', `METADATA_BLOCK_PICTURE=${cover.tag}`);
  if (job.title) args.push('-metadata', `title=${job.title}`);
  if (job.author) args.push('-metadata', `artist=${job.author}`);
  if (job.plan.ext === 'mp4' || job.plan.ext === 'm4a') args.push('-movflags', '+faststart');
  args.push(outPath);
  return args;
}

// The base64 FLAC picture block that Ogg/Opus players read cover art from.
export function pictureTag(bytes, mime, width, height) {
  const mimeBytes = new TextEncoder().encode(mime);
  const block = new Uint8Array(32 + mimeBytes.length + bytes.length);
  const view = new DataView(block.buffer);
  let offset = 0;
  const u32 = (n) => {
    view.setUint32(offset, n);
    offset += 4;
  };
  u32(3); // picture type: front cover
  u32(mimeBytes.length);
  block.set(mimeBytes, offset);
  offset += mimeBytes.length;
  u32(0); // description length
  u32(width);
  u32(height);
  u32(24); // color depth
  u32(0); // palette size (not indexed)
  u32(bytes.length);
  block.set(bytes, offset);

  let binary = '';
  for (let i = 0; i < block.length; i += 0x8000) binary += String.fromCharCode(...block.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function safeFilename(name) {
  let s = String(name)
    .replace(/[\\/:*?"<>|~\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 150)
    .trim();
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `_${s}`;
  return s || 'video';
}
