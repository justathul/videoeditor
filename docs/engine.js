// Video work in the browser: finding moments, drawing the Short, and exporting it.
// Nothing is uploaded. Files are read straight from the computer.
import {
  ALL_FORMATS, AudioBufferSink, AudioBufferSource, BlobSource, BufferTarget, CanvasSource,
  getFirstEncodableAudioCodec, Input, Mp4OutputFormat, Output, VideoSampleSink,
} from './vendor/mediabunny.min.mjs';

const STEP = 0.5;  // seconds per loudness sample
const FPS = 30;
const RATE = 48000;
export const HOOK_SECS = 4;

export async function openVideo(file) {
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  let video, audio;
  try {
    video = await input.getPrimaryVideoTrack();
    audio = await input.getPrimaryAudioTrack();
  } catch { throw Error('This file could not be read as a video. MP4 works best.') }
  if (!video) throw Error('That file has no video in it.');
  if (!await video.canDecode()) throw Error('This browser cannot read this video format. Try Chrome or Edge, or convert the file to MP4 (H.264).');
  if (audio && !await audio.canDecode()) audio = null;
  return { input, video, audio, frames: new VideoSampleSink(video), duration: await input.computeDuration() };
}

export async function thumbnail(v, t) {
  const s = await v.frames.getSample(t);
  if (!s) return '';
  const c = document.createElement('canvas'); c.width = 240; c.height = 135;
  const x = c.getContext('2d'), k = Math.max(240 / s.displayWidth, 135 / s.displayHeight), w = s.displayWidth * k, h = s.displayHeight * k;
  s.draw(x, (240 - w) / 2, (135 - h) / 2, w, h); s.close();
  return c.toDataURL('image/jpeg', .7);
}

// ---------- finding moments (same method as engine.py) ----------
export async function loudness(v, progress) {
  const n = Math.max(1, Math.floor(v.duration / STEP)), sum = new Float64Array(n), count = new Float64Array(n);
  let seen = 0;
  for await (const { buffer, timestamp } of new AudioBufferSink(v.audio).buffers()) {
    const data = buffer.getChannelData(0), rate = buffer.sampleRate;
    for (let i = 0; i < data.length; i += 4) {
      const b = Math.floor((timestamp + i / rate) / STEP);
      if (b >= 0 && b < n) { sum[b] += data[i] * data[i]; count[b]++ }
    }
    if (++seen % 500 === 0) { progress(Math.min(.99, timestamp / v.duration)); await new Promise(r => setTimeout(r)) }
  }
  return Array.from(sum, (s, i) => 20 * Math.log10(Math.max(Math.sqrt(s / (count[i] || 1)), 1e-3)));
}

export function findMoments(db, count, length) {
  const n = db.length, total = n * STEP;
  if (total < 5) return [];
  length = Math.min(length, total);
  const half = 60 / STEP, base = [];
  for (let c = 0; c < n; c += 10) {
    const w = db.slice(Math.max(0, c - half), c + half + 1).sort((a, b) => a - b);
    base.push(w[w.length >> 1]);
  }
  const at = i => db[Math.min(n - 1, Math.max(0, i))];
  const smooth = db.map((_, i) => { let s = 0; for (let k = -3; k <= 2; k++) s += at(i + k); return s / 6 });
  const score = smooth.map((s, i) => {
    const p = i / 10, a = Math.floor(p), b0 = base[a], b1 = base[a + 1] ?? b0;
    return Math.max(0, s - (b0 + (b1 - b0) * (p - a))) + .5 * Math.max(0, s - smooth[Math.max(0, i - 8)]);
  });
  const quiet = t => { // quietest point within 2 seconds, so words are less likely to be cut
    if (t <= 0 || t >= total) return Math.min(Math.max(t, 0), total);
    const a = Math.max(0, Math.floor((t - 2) / STEP)), b = Math.min(n, Math.floor((t + 2) / STEP) + 1);
    let best = a; for (let i = a; i < b; i++) if (db[i] < db[best]) best = i;
    return best * STEP;
  };
  const free = [...score], picks = [];
  while (picks.length < count) {
    let i = 0; for (let k = 1; k < n; k++) if (free[k] > free[i]) i = k;
    if (free[i] < 3) break; // under 3 dB above normal is not a reaction
    const from = Math.min(Math.max(0, i * STEP - length * .65), total - length), start = quiet(from), end = quiet(from + length);
    if (picks.every(p => end <= p.start || start >= p.end)) picks.push({ start, end, raw: score[i] });
    const pad = Math.floor(length * .5 / STEP); free.fill(0, Math.max(0, i - pad), i + pad + 1);
  }
  return picks.map(p => ({ start: p.start, end: p.end, score: Math.round(100 * p.raw / picks[0].raw) }));
}

// ---------- drawing: used by both the live preview and the export ----------
const W = 540, H = 960; // drawn at double size when exporting
const small = document.createElement('canvas'); small.width = 68; small.height = 120;
const sg = small.getContext('2d');
const indian = /[ऀ-෿]/;
const font = (t, size) => indian.test(t) ? `700 ${size / 1.33}px "Nirmala UI","Noto Sans",sans-serif` : `900 ${size / 1.41}px "Arial Black",Arial,sans-serif`;

function cover(g, src, sx, sy, sw, sh, dx, dy, dw, dh, fx) {
  const k = Math.max(dw / sw, dh / sh), w = dw / k, h = dh / k;
  g.drawImage(src, sx + (sw - w) * fx, sy + (sh - h) / 2, w, h, dx, dy, dw, dh);
}
function lines(g, text, max) {
  const words = text.trim().split(/\s+/), fit = limit => {
    const out = [''];
    for (const w of words) { const t = (out.at(-1) + ' ' + w).trim(); if (out.at(-1) && g.measureText(t).width > limit) out.push(w); else out[out.length - 1] = t }
    return out;
  };
  const n = fit(max).length; let lim = max;
  while (lim > 40 && fit(lim - 10).length === n) lim -= 10;
  return fit(lim);
}
export function draw(g, src, vw, vh, t, clip, credit) {
  g.setTransform(g.canvas.width / W, 0, 0, g.canvas.height / H, 0, 0);
  if (clip.layout === 'cam' && clip.cam) {
    const [x, y, w, h] = clip.cam;
    cover(g, src, x * vw, y * vh, w * vw, h * vh, 0, 0, W, 360, .5); cover(g, src, 0, 0, vw, vh, 0, 360, W, 600, clip.focus);
  } else if (clip.layout === 'crop') cover(g, src, 0, 0, vw, vh, 0, 0, W, H, clip.focus);
  else {
    sg.filter = 'blur(3px)'; cover(sg, src, 0, 0, vw, vh, -4, -4, 76, 128, .5);
    g.drawImage(small, 0, 0, W, H); g.fillStyle = '#0002'; g.fillRect(0, 0, W, H);
    const k = Math.min(W / vw, H / vh); g.drawImage(src, (W - vw * k) / 2, (H - vh * k) / 2, vw * k, vh * k);
  }
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
  g.font = '700 16px Arial,sans-serif'; g.lineWidth = 3; g.strokeStyle = '#000'; g.fillStyle = '#fff';
  g.strokeText(credit, W / 2, 74); g.fillText(credit, W / 2, 74);
  if (clip.hook.trim() && t - clip.start < HOOK_SECS) {
    g.font = font(clip.hook, 32); const y = (clip.layout === 'cam' ? 380 : 115) + 16, ls = lines(g, clip.hook, 430);
    ls.forEach((l, i) => { const w = g.measureText(l).width; g.fillRect((W - w) / 2 - 9, y + i * 32 - 25, w + 18, 50) });
    g.fillStyle = '#111'; ls.forEach((l, i) => g.fillText(l, W / 2, y + i * 32));
  }
  const i = clip.captions.findIndex(c => t >= c.start && t < c.end && c.text.trim());
  if (i >= 0) caption(g, clip.captions[i], t);
  return i;
}
function caption(g, c, t) {
  g.font = font(c.text, 39);
  const words = c.text.trim().split(/\s+/), total = words.reduce((n, w) => n + w.length + 1, 0), p = (t - c.start) / (c.end - c.start) * total;
  let now = 0, acc = 0, n = 0;
  words.some((w, i) => { now = i; acc += w.length + 1; return p < acc });
  const ls = lines(g, c.text, 450);
  g.textAlign = 'left'; g.lineWidth = 7; g.strokeStyle = '#000';
  ls.forEach((l, row) => {
    const y = 661 - (ls.length - 1 - row) * 39; let x = (W - g.measureText(l).width) / 2;
    g.strokeText(l, x, y);
    for (const w of l.split(' ')) { g.fillStyle = n++ === now ? '#ffe637' : '#fff'; g.fillText(w, x, y); x += g.measureText(w + ' ').width }
  });
}

// ---------- sound ----------
async function clipAudio(v, start, end) { // the clip's own sound as one continuous buffer
  let out = null;
  for await (const { buffer, timestamp } of new AudioBufferSink(v.audio).buffers(start, end)) {
    out ??= new AudioBuffer({ length: Math.ceil((end - start) * buffer.sampleRate), numberOfChannels: Math.min(2, buffer.numberOfChannels), sampleRate: buffer.sampleRate });
    const at = Math.round((timestamp - start) * buffer.sampleRate), skip = Math.max(0, -at), room = out.length - Math.max(0, at);
    if (room <= 0 || skip >= buffer.length) continue;
    for (let ch = 0; ch < out.numberOfChannels; ch++) out.copyToChannel(buffer.getChannelData(ch).subarray(skip, skip + room), ch, Math.max(0, at));
  }
  return out;
}
export async function speechAudio(v, start, end) { // 16 kHz mono, for the caption model
  const src = await clipAudio(v, start, end);
  if (!src) return new Float32Array();
  const ctx = new OfflineAudioContext(1, Math.ceil((end - start) * 16000), 16000), n = ctx.createBufferSource();
  n.buffer = src; n.connect(ctx.destination); n.start();
  return (await ctx.startRendering()).getChannelData(0);
}
async function mix(v, clip, voice) {
  const dur = clip.end - clip.start, ctx = new OfflineAudioContext(2, Math.ceil(dur * RATE), RATE);
  const src = v.audio && await clipAudio(v, clip.start, clip.end), duck = ctx.createGain();
  if (src) { const n = ctx.createBufferSource(); n.buffer = src; n.connect(duck).connect(ctx.destination); n.start() }
  if (voice) {
    const buf = await ctx.decodeAudioData(await voice.arrayBuffer()), d = buf.getChannelData(0), hop = Math.floor(buf.sampleRate / 20);
    let peak = .01; for (const x of d) if (Math.abs(x) > peak) peak = Math.abs(x);
    const n = ctx.createBufferSource(), up = ctx.createGain(); up.gain.value = .8 / peak;
    n.buffer = buf; n.connect(up).connect(ctx.destination); n.start(clip.voice_at);
    let hold = 0; // the stream gets quieter while the commentary is speaking
    for (let i = 0; i < d.length; i += hop) {
      let s = 0; const e = Math.min(d.length, i + hop); for (let k = i; k < e; k++) s += d[k] * d[k];
      hold = Math.sqrt(s / (e - i)) > peak * .06 ? 8 : hold - 1;
      duck.gain.setTargetAtTime(hold > 0 ? .22 : 1, clip.voice_at + i / buf.sampleRate, hold > 0 ? .04 : .2);
    }
    duck.gain.setTargetAtTime(1, clip.voice_at + buf.duration, .2);
  }
  const out = await ctx.startRendering(), chans = [out.getChannelData(0), out.getChannelData(1)];
  // Bring it near YouTube's normal loudness, with peaks rounded off instead of clipped
  const hop = RATE * .4, levels = [];
  for (let i = 0; i + hop <= out.length; i += hop) { let s = 0; for (const c of chans) for (let k = i; k < i + hop; k++) s += c[k] * c[k]; levels.push(s / hop / 2) }
  const loud = levels.filter(x => x > 1e-6), avg = loud.reduce((a, b) => a + b, 0) / (loud.length || 1), kept = loud.filter(x => x > avg / 10);
  const rms = Math.sqrt(kept.reduce((a, b) => a + b, 0) / (kept.length || 1));
  const gain = rms ? Math.min(8, .16 / rms) : 1;
  for (const c of chans) for (let i = 0; i < c.length; i++) { const x = c[i] * gain, a = Math.abs(x); c[i] = a > .7 ? Math.sign(x) * (.7 + .22 * Math.tanh((a - .7) / .22)) : x }
  return out;
}

// ---------- export ----------
export async function exportShort(v, clip, credit, voice, progress, stopped) {
  const codec = await getFirstEncodableAudioCodec(['aac', 'opus'], { numberOfChannels: 2, sampleRate: RATE });
  if (!codec || !window.VideoEncoder) throw Error('This browser cannot make videos. Use an up-to-date Chrome or Edge.');
  const canvas = document.createElement('canvas'); canvas.width = 1080; canvas.height = 1920;
  const g = canvas.getContext('2d', { alpha: false });
  const out = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const pictures = new CanvasSource(canvas, { codec: 'avc', bitrate: 10e6 }), sound = new AudioBufferSource({ codec, bitrate: 192e3 });
  out.addVideoTrack(pictures, { frameRate: FPS }); out.addAudioTrack(sound);
  let last = null;
  try {
    const audio = await mix(v, clip, voice);
    await out.start();
    await sound.add(audio);
    const n = Math.round((clip.end - clip.start) * FPS);
    const times = function* () { for (let i = 0; i < n; i++) yield clip.start + i / FPS };
    let i = 0;
    for await (const s of v.frames.samplesAtTimestamps(times())) {
      if (stopped()) { s?.close(); throw Error('Stopped.') }
      if (s) { last?.close(); last = s }
      if (last) draw(g, last.toCanvasImageSource(), last.displayWidth, last.displayHeight, clip.start + i / FPS, clip, credit);
      await pictures.add(i / FPS, 1 / FPS);
      if (++i % 10 === 0) { progress(i / n); await new Promise(r => setTimeout(r)) }
    }
    await out.finalize();
    return new Blob([out.target.buffer], { type: 'video/mp4' });
  } catch (e) {
    if (out.state === 'started') await out.cancel().catch(() => { });
    throw e;
  } finally { last?.close() }
}
