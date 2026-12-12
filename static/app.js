'use strict';
const $ = id => document.getElementById(id);
const all = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const player = $('player');

let S = null;               // latest state from the server
let vid = null, cid = null; // selected video and clip
let E = null;               // the clip being edited (local copy)
let edits = 0, savedAt = 0; // edit counters: unsaved work exists while they differ
let saveTimer, stopAt = null, recorder = null, outKey = '', lastStatus = '';
let win = [0, 1];           // seconds shown on the trim track

// ---------- helpers ----------
function fmt(t) {
  t = Math.max(0, Math.round(t * 10) / 10);
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = (t % 60).toFixed(1).padStart(4, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}
function secs(x) {
  const p = String(x).trim().split(':').map(Number);
  if (!String(x).trim() || p.length > 3 || p.some(n => isNaN(n) || n < 0)) throw Error('Write times like 1:23:45 or 12:30.');
  return p.reduce((a, b) => a * 60 + b, 0);
}
let toastTimer;
function toast(m) {
  $('toast').textContent = m; $('toast').hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 5000);
}
async function api(path, body, method = 'POST') {
  const r = await fetch('/api/' + path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(d.error || 'Something went wrong. Check the Clip Desk window.');
  return d;
}
// Runs an action, shows any problem, then refreshes
const act = fn => async e => {
  e?.preventDefault?.();
  try { await fn(e) } catch (x) { toast(x.message) }
  await refresh();
};
const seen = {};
function html(id, h) { if (seen[id] !== h) { seen[id] = h; $(id).innerHTML = h } }
function ask(title, text, ok, fields) {
  $('askt').textContent = title; $('askp').textContent = text; $('askok').textContent = ok; $('askf').hidden = !fields;
  $('ask').returnValue = 'no'; $('ask').showModal();
  return new Promise(r => $('ask').onclose = () => r($('ask').returnValue === 'ok'));
}

// ---------- pages ----------
function route() {
  if (location.hash.startsWith('#link=')) { // sent here by the website: fill in the form, and let the person start it
    let link = ''; try { link = decodeURIComponent(location.hash.slice(6)) } catch { }
    history.replaceState(null, '', '#videos');
    const slug = link.match(/^https:\/\/kick\.com\/([\w-]+)\//)?.[1].toLowerCase();
    if (slug) {
      document.querySelector('[name=kind][value=vod]').click(); $('vform').elements.url.value = link;
      const s = Object.values(S?.streamers ?? {}).find(s => s.slug === slug);
      if (s && !s.blocked) $('vstreamer').value = s.id;
      else { $('sform').elements.slug.value = slug; history.replaceState(null, '', '#streamers'); toast(`Add ${slug} and their approval first. The link is ready under Videos.`) }
    }
  }
  const page = ['streamers', 'videos', 'clips'].find(p => location.hash === '#' + p) || 'streamers';
  all('.page').forEach(p => p.hidden = p.id !== page);
  all('nav a').forEach(a => a.getAttribute('href') === '#' + page ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
  if (page !== 'clips') player.pause();
}
window.addEventListener('hashchange', route);

async function refresh() {
  try {
    const r = await fetch('/api/state');
    if (!r.ok) throw 0;
    S = await r.json();
  } catch { $('disk').textContent = 'Clip Desk is not running'; return }
  $('disk').textContent = S.free_gb + ' GB free';
  drawStreamers(); drawVideos(); drawClips();
}

function drawStreamers() {
  const list = Object.values(S.streamers);
  html('slist', list.map(s => `<div class="item"><div><strong>${esc(s.name)}</strong> <span class="dim">kick.com/${esc(s.slug)}</span>
    <br><span class="dim">Approval: ${esc(s.proof)}${s.expires ? ', until ' + esc(s.expires) : ''}</span>
    <br>${s.blocked ? `<span class="bad">${esc(s.blocked)}</span>` : s.monetise ? '<span class="ok">Earning money agreed</span>' : '<span class="warn">Earning money not agreed yet</span>'}</div>
    <button data-revoke="${s.id}">${s.revoked ? 'Restore approval' : 'Approval withdrawn'}</button></div>`).join('')
    || '<div class="empty"><h3>Start with one streamer</h3><p>Add someone who approved you, and note where their approval is saved.</p></div>');
  const keep = $('vstreamer').value, usable = list.filter(s => !s.blocked);
  html('vstreamer', usable.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('') || '<option value="">Add a streamer first</option>');
  if (usable.some(s => s.id === keep)) $('vstreamer').value = keep;
  $('getvideo').disabled = !usable.length;
}

function drawVideos() {
  const list = Object.values(S.videos).sort((a, b) => b.added - a.added);
  html('vlist', list.map(v => {
    const idle = ['ready', 'error'].includes(v.status), pct = v.note.match(/(\d+)%/);
    return `<div class="item"><div><strong>${esc(v.title)}</strong> <span class="dim">${v.duration ? fmt(v.duration).replace(/\.\d$/, '') : ''}</span>
      <br><span class="${v.status === 'error' ? 'bad' : 'dim'}">${esc(v.note)}</span>${!idle && pct ? `<span class="meter"><i style="width:${pct[1]}%"></i></span>` : ''}</div>
      ${v.status === 'recording' || (v.status === 'fetching' && v.kind === 'vod') ? `<button data-stop="${v.id}">Stop</button>` : ''}
      ${idle ? `<button class="quiet" data-delv="${v.id}">Delete</button>` : ''}
      ${idle && v.path ? `<button data-find="${v.id}">Search again</button>` : ''}
      ${v.status === 'ready' && v.kind !== 'file' ? `<a class="btn" href="/media/${v.id}" download="${esc(v.title)}.mp4">Save video</a>` : ''}
      ${v.status === 'ready' ? `<button data-open="${v.id}">Edit clips</button>` : ''}</div>`;
  }).join('') || '<div class="empty"><h3>No videos yet</h3><p>Paste a Kick link, record a stream while it is live, or choose a file you already have.</p></div>');
}

function drawClips() {
  const ready = Object.values(S.videos).filter(v => v.status === 'ready').sort((a, b) => b.added - a.added);
  if (!ready.some(v => v.id === vid)) vid = ready[0]?.id ?? null;
  $('noclip').hidden = !!ready.length; $('editor').hidden = !ready.length; $('capnote').hidden = S.captions_ready;
  html('cvideo', ready.map(v => `<option value="${v.id}">${esc(v.title)}</option>`).join(''));
  if (vid) $('cvideo').value = vid;
  const list = Object.values(S.clips).filter(c => c.video === vid).sort((a, b) => (b.score ?? 101) - (a.score ?? 101) || a.start - b.start);
  if (!list.some(c => c.id === cid)) cid = list[0]?.id ?? null;
  html('clist', list.map(c => `<button class="clip" data-clip="${c.id}" aria-current="${c.id === cid}">
    <img src="/thumb/${c.id}?t=${c.start}" alt="" loading="lazy"><span><strong>${fmt(c.start)}</strong> <span class="dim">${Math.round(c.end - c.start)}s</span>
    ${c.score != null ? `<span class="meter" role="img" aria-label="Reaction strength ${c.score} of 100"><i style="width:${c.score}%"></i></span>` : ''}
    <small class="${c.status === 'exported' ? 'ok' : c.status === 'error' ? 'bad' : ''}">${esc(c.status === 'exported' ? 'Short ready' : c.status === 'new' ? c.hook || (c.score == null ? 'Added by you' : 'Not made yet') : c.note)}</small></span></button>`).join('')
    || '<p class="dim">No moments found. Add a clip by time below.</p>');
  $('work').hidden = $('result').hidden = !cid;
  const c = S.clips[cid];
  if (!c) { E = null; player.pause(); return }
  if (E?.id !== c.id) load(c);
  else if (lastStatus === 'captioning' && c.status !== 'captioning') { E.captions = c.captions; drawCaps() }
  lastStatus = c.status;
  const busy = ['captioning', 'rendering'].includes(c.status), pct = c.note.match(/(\d+)%/);
  $('cnote').textContent = c.note; $('cnote').className = c.status === 'error' ? 'bad' : 'dim';
  $('bar').hidden = !busy; $('bar').firstElementChild.style.transform = `scaleX(${pct ? pct[1] / 100 : .03})`;
  ['make', 'drop', 'auto', 'delvoice'].forEach(b => $(b).disabled = busy);
  $('rec').disabled = busy && !recorder;
  $('make').textContent = c.status === 'exported' ? 'Make again' : 'Make Short';
  const key = c.status === 'exported' && edits === savedAt ? c.id + c.made : '';
  if (key !== outKey) {
    outKey = key;
    $('done').hidden = $('out').hidden = !key; $('live').hidden = !!key;
    if (key) { $('out').src = `/export/${c.id}?t=${c.made}`; suggest(c) } else { $('out').pause(); $('out').removeAttribute('src') }
  }
}

function suggest(c) {
  const s = S.streamers[S.videos[c.video].streamer];
  $('title').value = (c.hook || `${s.name} live on Kick`).slice(0, 100);
  $('desc').value = `${s.name} live on Kick: https://kick.com/${s.slug}\nPosted with ${s.name}'s permission.\n\n#shorts #kick #${s.slug.replace(/\W/g, '')}`;
}

// ---------- editing ----------
function load(c) {
  E = structuredClone(c); edits = savedAt = 0; lastStatus = c.status; stopAt = null;
  const url = '/media/' + c.video;
  if (player.dataset.u !== url) { player.src = url; player.dataset.u = url }
  player.pause(); player.currentTime = E.start;
  $('hook').value = E.hook; $('focus').value = E.focus; $('voiceat').value = E.voice_at;
  all('[name=layout]').forEach(r => r.checked = r.value === E.layout);
  $('draw').hidden = true;
  setWindow(); drawCaps(); drawVoice(); show();
}
function setWindow() {
  const d = S.videos[E.video].duration, pad = Math.max(20, (E.end - E.start) * .6);
  win = [Math.max(0, E.start - pad), Math.min(d, E.end + pad)];
  for (const i of ['tstart', 'tend']) { $(i).min = win[0]; $(i).max = win[1] }
}
function show() {
  $('tstart').value = E.start; $('tend').value = E.end;
  $('start').value = fmt(E.start); $('end').value = fmt(E.end);
  const w = win[1] - win[0];
  $('range').style.left = (E.start - win[0]) / w * 100 + '%'; $('range').style.width = (E.end - E.start) / w * 100 + '%';
  $('len').textContent = `${(E.end - E.start).toFixed(1)} seconds`;
  $('camrow').hidden = E.layout !== 'cam'; $('focusrow').hidden = E.layout === 'blur';
  const b = $('cambox'), c = E.cam; b.hidden = E.layout !== 'cam' || !c;
  if (c) Object.assign(b.style, { left: c[0] * 100 + '%', top: c[1] * 100 + '%', width: c[2] * 100 + '%', height: c[3] * 100 + '%' });
}
function changed() {
  edits++;
  if (outKey) drawClips(); // back to the live preview while editing
  clearTimeout(saveTimer); saveTimer = setTimeout(() => save().catch(x => toast(x.message)), 900);
}
let saving = Promise.resolve();
function save() {
  clearTimeout(saveTimer);
  return saving = saving.catch(() => { }).then(async () => {
    if (!E || edits === savedAt) return;
    const n = edits, id = E.id, { start, end, hook, layout, focus, voice_at, cam, captions } = E;
    await api('clips/' + id, { start, end, hook, layout, focus, voice_at, cam, captions: captions.filter(c => c.text.trim()) });
    if (E?.id === id) savedAt = n;
  });
}
function setTimes(a, b, rezoom) {
  const d = S.videos[E.video].duration;
  a = Math.max(0, a); b = Math.min(d, b);
  if (b - a < 3 || b - a > 180) { show(); throw Error('A Short must be between 3 seconds and 3 minutes.') }
  E.start = a; E.end = b; if (rezoom) setWindow(); show(); changed();
}
$('tstart').oninput = () => { try { setTimes(Math.min(+$('tstart').value, E.end - 3), E.end) } catch (x) { toast(x.message) } player.currentTime = E.start };
$('tend').oninput = () => { try { setTimes(E.start, Math.max(+$('tend').value, E.start + 3)) } catch (x) { toast(x.message) } player.currentTime = Math.max(E.start, E.end - .2) };
$('tstart').onchange = $('tend').onchange = () => { setWindow(); show() };
$('start').onchange = $('end').onchange = () => { try { setTimes(secs($('start').value), secs($('end').value), true) } catch (x) { toast(x.message); show() } };
$('hook').oninput = () => { E.hook = $('hook').value; changed() };
$('focus').oninput = () => { E.focus = +$('focus').value; changed() };
$('voiceat').onchange = () => { E.voice_at = Math.min(180, Math.max(0, +$('voiceat').value || 0)); $('voiceat').value = E.voice_at; changed() };
all('[name=layout]').forEach(r => r.onchange = () => { E.layout = r.value; show(); changed(); if (r.value === 'cam' && !E.cam) $('drawcam').click() });

function playClip() {
  if (!player.paused) { player.pause(); return }
  if (player.currentTime < E.start || player.currentTime >= E.end - .15) player.currentTime = E.start;
  stopAt = E.end; player.play();
}
$('playclip').onclick = playClip;
player.onclick = playClip;
player.onplay = player.onpause = () => $('playclip').lastElementChild.textContent = player.paused ? 'Play clip' : 'Pause';

const tabs = all('[role=tab]');
function openTab(t) { tabs.forEach(x => { const on = x === t; x.setAttribute('aria-selected', on); x.tabIndex = on ? 0 : -1; $(x.getAttribute('aria-controls')).hidden = !on }) }
tabs.forEach((t, i) => {
  t.onclick = () => openTab(t);
  t.onkeydown = e => { const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key]; if (d) { const n = tabs[(i + d + tabs.length) % tabs.length]; openTab(n); n.focus() } };
});
openTab(tabs[0]);

// captions: times are shown from the clip start, stored on the video's clock
function drawCaps() {
  $('caps').innerHTML = E.captions.map((c, i) => `<div class="cap" data-i="${i}">
    <input type="number" step="0.1" min="0" aria-label="Line ${i + 1} starts" data-k="start" value="${(c.start - E.start).toFixed(1)}">
    <input type="number" step="0.1" min="0" aria-label="Line ${i + 1} ends" data-k="end" value="${(c.end - E.start).toFixed(1)}">
    <input aria-label="Line ${i + 1} words" data-k="text" value="${esc(c.text)}" maxlength="200">
    <button data-delcap aria-label="Remove line ${i + 1}"><svg><use href="#i-x"/></svg></button></div>`).join('')
    || '<p class="dim">No captions on this clip yet.</p>';
}
$('caps').addEventListener('input', e => {
  const c = E.captions[e.target.closest('.cap').dataset.i];
  if (e.target.dataset.k === 'text') { c.text = e.target.value; changed() }
});
$('caps').addEventListener('change', e => {
  const k = e.target.dataset.k, c = E.captions[e.target.closest('.cap').dataset.i];
  if (k === 'text') return;
  const t = E.start + Math.max(0, +e.target.value || 0);
  if (k === 'start' ? t >= c.end : t <= c.start) { toast('A line must end after it starts.'); e.target.value = (c[k] - E.start).toFixed(1); return }
  c[k] = t; changed();
});
$('caps').addEventListener('click', e => {
  if (e.target.closest('[data-delcap]')) { E.captions.splice(+e.target.closest('.cap').dataset.i, 1); drawCaps(); changed() }
});
$('addcap').onclick = () => {
  const t = Math.min(Math.max(player.currentTime, E.start), E.end - .5), c = { start: t, end: Math.min(E.end, t + 2), text: '' };
  E.captions.push(c); E.captions.sort((a, b) => a.start - b.start); drawCaps(); changed();
  all('.cap')[E.captions.indexOf(c)].querySelector('[data-k=text]').focus();
};

// facecam box
let from = null;
const at = e => { const r = $('draw').getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height].map(v => Math.min(1, Math.max(0, v))) };
$('drawcam').onclick = () => { player.pause(); $('draw').hidden = false; toast('Drag a box around the facecam in the video.') };
$('draw').onpointerdown = e => { from = at(e); $('draw').setPointerCapture(e.pointerId) };
$('draw').onpointermove = e => {
  if (!from) return;
  const p = at(e), box = [Math.min(from[0], p[0]), Math.min(from[1], p[1]), Math.abs(p[0] - from[0]), Math.abs(p[1] - from[1])];
  if (box[2] > .03 && box[3] > .03) { E.cam = box; show() }
};
$('draw').onpointerup = () => { from = null; $('draw').hidden = true; if (E.cam) changed() };

// voice
function drawVoice() {
  $('voice').hidden = $('atrow').hidden = $('delvoice').hidden = !E.voice;
  if (E.voice) $('voice').src = `/voice/${E.id}?t=${Date.now()}`; else $('voice').removeAttribute('src');
}
async function putVoice(id, blob) {
  const r = await fetch(`/api/clips/${id}/voice`, { method: 'POST', body: blob });
  if (!r.ok) throw Error((await r.json().catch(() => ({}))).error || 'The recording was not saved.');
  await refresh();
  if (E?.id === id) { E.voice = S.clips[id].voice; drawVoice(); changed() }
}
$('rec').onclick = async () => {
  if (recorder) { recorder.stop(); return }
  const id = cid, label = $('rec').lastElementChild;
  let mic;
  try { mic = await navigator.mediaDevices.getUserMedia({ audio: true }) }
  catch { toast('The microphone is not available. Allow it in the browser and try again.'); return }
  const parts = [];
  recorder = new MediaRecorder(mic);
  recorder.ondataavailable = e => parts.push(e.data);
  recorder.onstop = async () => {
    mic.getTracks().forEach(t => t.stop()); recorder = null; label.textContent = 'Record voice';
    player.pause(); player.muted = false;
    try { await putVoice(id, new Blob(parts)) } catch (x) { toast(x.message) }
  };
  recorder.start(); label.textContent = 'Stop recording';
  player.pause(); player.muted = true; player.currentTime = E.start; stopAt = E.end; player.play();
};
$('delvoice').onclick = act(() => putVoice(cid, new Blob([])));

// ---------- live preview: mirrors the layouts in engine.py at half size ----------
const cv = $('live'), g = cv.getContext('2d'), small = document.createElement('canvas');
small.width = 68; small.height = 120;
const sg = small.getContext('2d');
const indian = /[ऀ-෿]/;
function cover(ctx, sx, sy, sw, sh, dx, dy, dw, dh, fx) { // fill the target, cropping what overflows
  const k = Math.max(dw / sw, dh / sh), w = dw / k, h = dh / k;
  ctx.drawImage(player, sx + (sw - w) * fx, sy + (sh - h) / 2, w, h, dx, dy, dw, dh);
}
function lines(text, max) {
  const words = text.trim().split(/\s+/), fit = limit => {
    const out = ['']; for (const w of words) { const t = (out.at(-1) + ' ' + w).trim(); if (out.at(-1) && g.measureText(t).width > limit) out.push(w); else out[out.length - 1] = t } return out;
  };
  const n = fit(max).length; let lim = max; // same line count, evenly balanced
  while (lim > 40 && fit(lim - 10).length === n) lim -= 10;
  return fit(lim);
}
// Subtitle sizes count the font's full line height, so canvas sizes are smaller
const font = (text, size) => indian.test(text) ? `700 ${size / 1.33}px "Nirmala UI"` : `900 ${size / 1.41}px "Arial Black","Arial"`;
function paint() {
  requestAnimationFrame(paint);
  if (stopAt != null && player.currentTime >= stopAt) { player.pause(); stopAt = null }
  if (!E || $('clips').hidden) return;
  const t = player.currentTime;
  $('head').style.left = Math.min(100, Math.max(0, (t - win[0]) / (win[1] - win[0]) * 100)) + '%';
  if (cv.hidden || player.readyState < 2) return;
  const W = 540, H = 960, vw = player.videoWidth, vh = player.videoHeight, rel = t - E.start;
  if (!vw) return;
  if (E.layout === 'cam' && E.cam) {
    const [x, y, w, h] = E.cam;
    cover(g, x * vw, y * vh, w * vw, h * vh, 0, 0, W, 360, .5); cover(g, 0, 0, vw, vh, 0, 360, W, 600, E.focus);
  } else if (E.layout === 'crop') cover(g, 0, 0, vw, vh, 0, 0, W, H, E.focus);
  else {
    sg.filter = 'blur(3px)'; cover(sg, 0, 0, vw, vh, -4, -4, 76, 128, .5);
    g.drawImage(small, 0, 0, W, H); g.fillStyle = '#0002'; g.fillRect(0, 0, W, H);
    const k = Math.min(W / vw, H / vh); g.drawImage(player, (W - vw * k) / 2, (H - vh * k) / 2, vw * k, vh * k);
  }
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
  const s = S.streamers[S.videos[E.video].streamer];
  g.font = '700 16px Arial'; g.lineWidth = 3; g.strokeStyle = '#000'; g.fillStyle = '#fff';
  g.strokeText('kick.com/' + s.slug, W / 2, 74); g.fillText('kick.com/' + s.slug, W / 2, 74);
  if (E.hook.trim() && rel < E.hook_secs) {
    g.font = font(E.hook, 32); let y = (E.layout === 'cam' ? 380 : 115) + 16;
    const ls = lines(E.hook, 430); g.fillStyle = '#fff';
    ls.forEach((l, i) => { const w = g.measureText(l).width; g.fillRect((W - w) / 2 - 9, y + i * 32 - 25, w + 18, 50) });
    g.fillStyle = '#111'; ls.forEach((l, i) => g.fillText(l, W / 2, y + i * 32));
  }
  const i = E.captions.findIndex(c => t >= c.start && t < c.end && c.text.trim());
  all('.cap').forEach((r, j) => r.classList.toggle('now', i === j));
  if (i >= 0) caption(E.captions[i], t, W);
}
function caption(c, t, W) {
  g.font = font(c.text, 39);
  const words = c.text.trim().split(/\s+/), total = words.reduce((n, w) => n + w.length + 1, 0);
  let now = 0, acc = 0; const p = (t - c.start) / (c.end - c.start) * total;
  words.some((w, i) => { now = i; acc += w.length + 1; return p < acc });
  const ls = lines(c.text, 450); let n = 0;
  g.textAlign = 'left'; g.lineWidth = 7;
  ls.forEach((l, row) => {
    const y = 680 - 19 - (ls.length - 1 - row) * 39; let x = (W - g.measureText(l).width) / 2;
    const parts = l.split(' ');
    g.strokeText(l, x, y);
    parts.forEach(w => { g.fillStyle = n++ === now ? '#ffe637' : '#fff'; g.fillText(w, x, y); x += g.measureText(w + ' ').width });
  });
}

// ---------- actions ----------
$('sform').onsubmit = act(async () => {
  const f = new FormData($('sform'));
  await api('streamers', { ...Object.fromEntries(f), confirmed: f.has('confirmed'), monetise: f.has('monetise') });
  $('sform').reset(); toast('Streamer added. Next, get a video.'); location.hash = '#videos';
});
$('vform').onsubmit = act(async () => { await api('videos', Object.fromEntries(new FormData($('vform')))); $('vform').elements.url.value = '' });
all('[name=kind]').forEach(r => r.onchange = () => {
  all('[data-kind]').forEach(x => x.hidden = !x.dataset.kind.split(' ').includes(r.value));
  $('getvideo').textContent = r.value === 'live' ? 'Start recording' : 'Get video';
});
$('pick').onclick = act(async () => { const r = await api('pick'); if (r.path) $('path').value = r.path });
$('folder').onclick = act(() => api('open-exports'));
$('cvideo').onchange = act(async () => { const n = $('cvideo').value; await save(); vid = n });
$('addform').onsubmit = act(async () => { const t = secs($('addat').value); await save(); cid = (await api('clips', { video: vid, start: t })).id; $('addat').value = '' });
$('make').onclick = act(async () => { await save(); player.pause(); await api(`clips/${cid}/render`) });
$('auto').onclick = act(async () => {
  if (E.captions.length && !await ask('Replace these captions?', 'The lines on this clip will be written again from the sound.', 'Replace captions')) return;
  await save(); await api(`clips/${cid}/captions`, { language: $('lang').value });
});
$('drop').onclick = act(async () => {
  if (!await ask('Delete this clip?', 'A finished Short already in your Shorts folder stays there.', 'Delete clip')) return;
  clearTimeout(saveTimer); savedAt = edits; await api('clips/' + cid, {}, 'DELETE');
});
$('ctitle').onclick = act(async () => { await navigator.clipboard.writeText($('title').value); toast('Title copied') });
$('cdesc').onclick = act(async () => { await navigator.clipboard.writeText($('desc').value); toast('Description copied') });
document.addEventListener('click', e => {
  const d = e.target.closest('button')?.dataset; if (!d) return;
  if (d.revoke) act(() => api(`streamers/${d.revoke}/revoke`))();
  if (d.stop) act(() => api(`videos/${d.stop}/stop`))();
  if (d.find) act(async () => {
    if (await ask('Search again', 'New suggestions replace the ones you have not edited.', 'Search', true))
      await api(`videos/${d.find}/analyse`, { length: +$('asklen').value, count: +$('askn').value });
  })();
  if (d.delv) act(async () => {
    if (await ask('Delete this video?', 'Its clips are removed too. Finished Shorts and your own files stay.', 'Delete video')) {
      if (player.dataset.u === '/media/' + d.delv) { player.removeAttribute('src'); player.load(); player.dataset.u = '' } // release the file
      await api('videos/' + d.delv, {}, 'DELETE');
    }
  })();
  if (d.open) act(async () => { await save(); vid = d.open; location.hash = '#clips' })();
  if (d.clip && d.clip !== cid) act(async () => { await save(); cid = d.clip })();
});
window.addEventListener('beforeunload', e => { if (edits !== savedAt) e.preventDefault() });

refresh().then(() => {
  if (!location.hash && S) history.replaceState(null, '', Object.keys(S.clips).length ? '#clips' : Object.keys(S.streamers).length ? '#videos' : '#streamers');
  route(); paint();
});
setInterval(refresh, 1500);
