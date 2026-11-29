// Fetches a video's stream list from YouTube's internal "player" API and turns it into the
// video/audio format lists the popup offers.
//
// The request is sent from inside the user's YouTube tab, so it carries YouTube's own Origin and
// the tab's visitor ID; without a visitor ID YouTube answers "Sign in to confirm you're not a bot".

// The app identity we ask the player API as. This one returns direct stream URLs that need no
// PO token and no deciphering. YouTube breaks clients from time to time; when every download
// fails, look in yt-dlp's INNERTUBE_CLIENTS (yt_dlp/extractor/youtube/_base.py) for a client with
// REQUIRE_JS_PLAYER False and no GVS PO token requirement, and copy its values here.
export const PLAYER_CLIENT = {
  id: 101,
  context: {
    clientName: 'VISIONOS',
    clientVersion: '1.02',
    deviceMake: 'Apple',
    deviceModel: 'RealityDevice17,1',
    osName: 'visionOS',
    osVersion: '26.5.23O471',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
    hl: 'en',
    gl: 'US',
  },
};

const CODEC_NAMES = { avc1: 'H.264', av01: 'AV1', vp9: 'VP9', vp09: 'VP9', mp4a: 'AAC', opus: 'Opus', 'ec-3': 'E-AC-3', 'ac-3': 'AC-3' };
const VIDEO_CODEC_PREFERENCE = ['avc1', 'av01', 'vp9', 'vp09'];

export function parseVideoId(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!/(^|\.)youtube\.com$/.test(u.hostname)) return null;
  const id = u.pathname === '/watch'
    ? u.searchParams.get('v')
    : u.pathname.match(/^\/(?:shorts|live|embed)\/([^/?#]+)/)?.[1];
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

export async function fetchVideoInfo(tabId, videoId) {
  const [{ result: visitorData }] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: readVisitorData,
  });
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: requestPlayer,
    args: [videoId, visitorData ?? null, PLAYER_CLIENT],
  });
  if (!result || result.error) throw new Error(result?.error || 'No response from YouTube.');
  return parsePlayerResponse(result.json);
}

// Injected into the page's own JS world, where YouTube keeps its config object.
function readVisitorData() {
  try {
    return window.ytcfg?.get?.('VISITOR_DATA') || window.ytcfg?.data_?.VISITOR_DATA || null;
  } catch {
    return null;
  }
}

// Injected as a content script. Must be self-contained: it is serialized into the tab.
// Cookies are left out on purpose; this client doesn't support signed-in requests.
async function requestPlayer(videoId, visitorData, client) {
  try {
    if (!visitorData) {
      const html = await (await fetch(location.origin + '/', { credentials: 'omit' })).text();
      visitorData = html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1] ?? null;
    }
    const headers = {
      'Content-Type': 'application/json',
      'X-YouTube-Client-Name': String(client.id),
      'X-YouTube-Client-Version': client.context.clientVersion,
    };
    const context = { client: { ...client.context } };
    if (visitorData) {
      headers['X-Goog-Visitor-Id'] = visitorData;
      context.client.visitorData = visitorData;
    }
    const res = await fetch(location.origin + '/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      credentials: 'omit',
      headers,
      body: JSON.stringify({ context, videoId, contentCheckOk: true, racyCheckOk: true }),
    });
    if (!res.ok) return { error: `YouTube returned HTTP ${res.status}.` };
    return { json: await res.json() };
  } catch (e) {
    return { error: String(e?.message || e) };
  }
}

export function parsePlayerResponse(json) {
  const playability = json?.playabilityStatus;
  if (playability?.status !== 'OK') {
    throw new Error(playability?.reason || `This video can't be played (${playability?.status || 'unknown status'}).`);
  }
  const details = json.videoDetails || {};
  if (details.isLive || details.isUpcoming) throw new Error("Live streams and premieres can't be downloaded.");

  const formats = (json.streamingData?.adaptiveFormats || []).filter((f) => f.url).map(toFormat).filter(Boolean);
  const video = formats.filter((f) => f.kind === 'video').sort(compareVideo);
  const audio = formats.filter((f) => f.kind === 'audio').sort(compareAudio);
  if (!video.length && !audio.length) throw new Error('YouTube returned no downloadable formats for this video.');

  return {
    videoId: details.videoId,
    title: details.title || details.videoId,
    author: details.author || '',
    lengthSeconds: Number(details.lengthSeconds) || 0,
    thumbnail: pickThumbnail(details.thumbnail?.thumbnails),
    video,
    audio,
  };
}

function toFormat(f) {
  const m = f.mimeType?.match(/^(video|audio)\/(\w+);\s*codecs="([^"]+)"/);
  if (!m) return null;
  const [, kind, container, codecs] = m;
  const codec = codecs.split('.')[0];
  const label = f.qualityLabel || '';
  return {
    itag: f.itag,
    url: f.url,
    kind,
    container,
    codec,
    codecName: CODEC_NAMES[codec] || codec,
    mimeType: `${kind}/${container}`,
    size: Number(f.contentLength) || 0,
    bitrate: f.averageBitrate || f.bitrate || 0,
    // Use the labelled resolution so vertical videos (Shorts) sort like their landscape twins.
    res: parseInt(label, 10) || Math.min(f.width || 0, f.height || 0),
    fps: f.fps || 0,
    qualityLabel: label,
    hdr: /HDR/i.test(label),
    channels: f.audioChannels || 0,
    trackName: f.audioTrack?.displayName || '',
    trackDefault: f.audioTrack ? !!f.audioTrack.audioIsDefault : true,
    drc: !!f.isDrc,
  };
}

function codecRank(codec) {
  const i = VIDEO_CODEC_PREFERENCE.indexOf(codec);
  return i < 0 ? VIDEO_CODEC_PREFERENCE.length : i;
}

function compareVideo(a, b) {
  return b.res - a.res || b.fps - a.fps || a.hdr - b.hdr || codecRank(a.codec) - codecRank(b.codec);
}

function compareAudio(a, b) {
  return b.trackDefault - a.trackDefault || a.trackName.localeCompare(b.trackName) || a.drc - b.drc || b.bitrate - a.bitrate;
}

function pickThumbnail(thumbs = []) {
  const sorted = [...thumbs].sort((a, b) => a.width - b.width);
  return (sorted.find((t) => t.width >= 168) || sorted.at(-1))?.url || '';
}
