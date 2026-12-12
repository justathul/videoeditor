// Downloads public Kick clips in the browser. Kick lets other websites read clips, but answers
// requests for full stream videos only on kick.com, so those go to the Windows version.
import { ALL_FORMATS, BlobSource, BufferTarget, Conversion, Input, Mp4OutputFormat, Output } from './vendor/mediabunny.min.mjs';

export function parseLink(text) {
  let u; try { u = new URL(/^https?:/i.test(text.trim()) ? text.trim() : 'https://' + text.trim()) } catch { return null }
  if (!/^(www\.)?kick\.com$/i.test(u.hostname)) return null;
  const [slug, kind, id] = u.pathname.split('/').filter(Boolean), clip = kind === 'clips' ? id : u.searchParams.get('clip');
  if (!/^[\w-]{1,60}$/.test(slug ?? '')) return null;
  if (/^clip_\w+$/.test(clip ?? '')) return { slug: slug.toLowerCase(), clip };
  if (kind === 'videos' && /^[\da-f-]{36}$/i.test(id ?? '')) return { slug: slug.toLowerCase(), video: `https://kick.com/${slug}/videos/${id}` };
  return { slug: slug.toLowerCase() };
}

async function get(url, what, options) {
  let r; try { r = await fetch(url, { credentials: 'omit', ...options }) } catch { throw Error(`Kick did not answer when asked for the ${what}. Check your internet connection and try again.`) }
  if (r.status === 404) throw Error('That clip was not found. It may have been deleted.');
  if (!r.ok) throw Error(`Kick refused the ${what}. Ask the streamer for the file instead.`);
  return r;
}

function segments(text, base) { // several segments can be parts of one file
  const out = []; let range = null, end = 0;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^#EXT-X-BYTERANGE:(\d+)(?:@(\d+))?/);
    if (m) { const from = m[2] == null ? end : +m[2]; end = from + +m[1]; range = `bytes=${from}-${end - 1}` }
    else if (line.startsWith('#EXT-X-KEY') && !line.includes('METHOD=NONE')) throw Error('This clip is protected and cannot be downloaded.');
    else if (line && !line.startsWith('#')) { out.push({ url: new URL(line, base).href, range }); range = null }
  }
  return out;
}

export async function downloadClip({ slug, clip }, progress) {
  const info = (await (await get(`https://kick.com/api/v2/clips/${clip}`, 'clip')).json()).clip;
  if (info?.channel?.slug?.toLowerCase() !== slug) throw Error('That clip belongs to a different channel than its link says.');
  if (info.privacy && info.privacy !== 'public') throw Error('That clip is private.');
  const src = new URL(info.video_url || info.clip_url);
  if (src.protocol !== 'https:' || !src.hostname.endsWith('.kick.com')) throw Error('Kick returned an unexpected address for this clip.');
  let raw;
  if (/\.m3u8$/i.test(src.pathname)) {
    let list = src.href, text = await (await get(list, 'clip')).text();
    const sizes = [...text.matchAll(/#EXT-X-STREAM-INF:.*?BANDWIDTH=(\d+).*\r?\n(\S+)/g)].sort((a, b) => b[1] - a[1]);
    if (sizes.length) { list = new URL(sizes[0][2], list).href; text = await (await get(list, 'clip')).text() }
    const parts = segments(text, list), data = [];
    if (!parts.length) throw Error('Kick returned an empty clip.');
    for (const p of parts) {
      const r = await get(p.url, 'video', p.range ? { headers: { Range: p.range } } : {});
      if (p.range && r.status !== 206) throw Error('Kick returned the wrong part of the video. Try again.');
      data.push(await r.blob()); progress(data.length / parts.length * .9);
    }
    raw = new Blob(data);
  } else raw = await (await get(src.href, 'video')).blob();
  // Repackage as MP4 without changing the picture, so every browser can play it
  const input = new Input({ source: new BlobSource(raw), formats: ALL_FORMATS });
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const job = await Conversion.init({ input, output });
  if (!job.isValid) throw Error('This browser cannot read that clip.');
  await job.execute(); input.dispose(); progress(1);
  const name = `${slug} ${info.title || 'clip'}`.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim().slice(0, 80);
  return new File([output.target.buffer], `${name}.mp4`, { type: 'video/mp4' });
}
