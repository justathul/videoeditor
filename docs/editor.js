import { draw, exportShort, findMoments, loudness, openVideo, speechAudio, thumbnail } from './engine.js';
import { downloadClip, parseLink } from './kick.js';

const $ = id => document.getElementById(id);
const all = (s, r = document) => [...r.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const player = $('player'), canvas = $('live'), g = canvas.getContext('2d');

// Streamers and edits are remembered in this browser only
let store = { streamers: [], projects: {} };
try { store = JSON.parse(localStorage.clipdesk) } catch { }
function remember() { try { localStorage.clipdesk = JSON.stringify(store) } catch { toast('This browser is not saving your edits.') } }

let V = null, P = null, streamer = null; // open video, its saved project, whose video it is
let E = null;                            // selected clip
let db = null, stopAt = null, recorder = null, busy = '', stop = false;
let win = [0, 1];
const extra = {};                        // clip id -> { thumb, voice, out }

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
function toast(m) { $('toast').textContent = m; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 6000) }
const act = fn => async e => { e?.preventDefault?.(); try { await fn(e) } catch (x) { console.error(x); toast(x.message) } };
function ask(title, text, ok, fields) {
  $('askt').textContent = title; $('askp').textContent = text; $('askok').textContent = ok; $('askf').hidden = !fields;
  $('ask').returnValue = 'no'; $('ask').showModal();
  return new Promise(r => $('ask').onclose = () => r($('ask').returnValue === 'ok'));
}

// ---------- start screen ----------
function drawStreamers(pick) {
  $('who').innerHTML = store.streamers.map(s => `<option value="${esc(s.slug)}">${esc(s.slug)}</option>`).join('') + '<option value="">Add a new streamer</option>';
  $('who').value = pick ?? store.streamers[0]?.slug ?? ''; whoChanged();
}
function whoChanged() {
  const s = store.streamers.find(s => s.slug === $('who').value);
  $('whorow').hidden = !store.streamers.length; $('newwho').hidden = !!s; $('forget').hidden = !s;
  $('whonote').textContent = s ? `Approval: ${s.proof}` : '';
  all('#newwho input').forEach(i => i.required = !s);
}
$('who').onchange = whoChanged;
$('forget').onclick = act(async () => {
  if (!await ask('Remove this streamer?', 'Use this if their approval ended. Shorts you already saved are not deleted.', 'Remove streamer')) return;
  store.streamers = store.streamers.filter(s => s.slug !== $('who').value); remember(); drawStreamers();
});
let chosen = null;
function choose(f) { chosen = f ?? null; if (f) { $('link').value = ''; linkChanged() } $('dropname').textContent = f ? f.name : 'Choose a video or drop it here'; $('drop').classList.toggle('has', !!f) }
function linkChanged() {
  const l = parseLink($('link').value), full = !!l?.video;
  $('vodhelp').hidden = !full; $('begin').hidden = full;
  if (full) $('handoff').href = 'http://127.0.0.1:5077/#link=' + encodeURIComponent(l.video);
  $('begin').textContent = l?.clip ? 'Download clip' : 'Find moments';
  if (!l) return;
  if (chosen) { choose(null); $('file').value = '' }
  if (store.streamers.some(s => s.slug === l.slug)) { $('who').value = l.slug; whoChanged() }
  else { $('who').value = ''; whoChanged(); $('slug').value = l.slug }
}
$('link').oninput = linkChanged;
$('file').onchange = () => choose($('file').files[0]);
for (const ev of ['dragover', 'dragleave', 'drop']) $('drop').addEventListener(ev, e => { e.preventDefault(); $('drop').classList.toggle('over', ev === 'dragover'); if (ev === 'drop' && e.dataTransfer.files[0]) choose(e.dataTransfer.files[0]) });
for (const ev of ['dragover', 'drop']) window.addEventListener(ev, e => e.preventDefault()); // a missed drop must not leave the page

$('startform').onsubmit = act(async () => {
  let slug = $('who').value;
  const link = chosen ? null : parseLink($('link').value);
  if (!chosen && !$('link').value.trim()) throw Error('Choose a video or paste a Kick link first.');
  if (!chosen && !link?.clip) throw Error('Paste the link of one Kick clip, like https://kick.com/name/clips/...');
  const same = s => { if (link && link.slug !== s) throw Error(`That link belongs to ${link.slug}, but the approval selected is from ${s}.`) };
  if (slug) same(slug);
  else {
    slug = $('slug').value.trim().replace(/^(https?:\/\/)?(www\.)?kick\.com\//i, '').split(/[/?#]/)[0].toLowerCase();
    if (!/^[\w-]{1,60}$/.test(slug)) throw Error("Enter the streamer's Kick name or channel link.");
    same(slug);
    if (!$('proof').value.trim()) throw Error('Note where the approval is saved.');
    store.streamers = store.streamers.filter(s => s.slug !== slug).concat({ slug, proof: $('proof').value.trim() }); remember();
    $('slug').value = $('proof').value = ''; $('okbox').checked = false;
  }
  drawStreamers(slug);
  $('begin').disabled = $('link').disabled = true; $('begin').textContent = link ? 'Downloading clip' : 'Opening video';
  try {
    let file = chosen;
    if (link) {
      $('loadbar').hidden = false; $('loadnote').textContent = 'Downloading from Kick';
      file = await downloadClip(link, p => $('loadbar').firstElementChild.style.transform = `scaleX(${p})`);
    }
    await open(file, slug, !!link);
  } finally { $('begin').disabled = $('link').disabled = false; linkChanged(); $('loadbar').hidden = true; $('loadnote').textContent = '' }
});

async function open(file, slug, isClip) {
  const v = await openVideo(file), key = `${file.name}|${file.size}`;
  const known = store.projects[key];
  db = null;
  if (v.audio) {
    $('loadbar').hidden = false; $('loadnote').textContent = 'Listening for loud reactions. A long stream can take a few minutes.';
    db = await loudness(v, p => $('loadbar').firstElementChild.style.transform = `scaleX(${p})`);
  }
  V?.input.dispose(); if (player.src) URL.revokeObjectURL(player.src);
  V = v; streamer = store.streamers.find(s => s.slug === slug);
  P = store.projects[key] = known ?? { clips: [] };
  P.used = Date.now(); P.slug = slug;
  for (const k of Object.keys(store.projects).sort((a, b) => store.projects[b].used - store.projects[a].used).slice(20)) delete store.projects[k];
  if (!known && isClip) { P.clips = [newClip(0, Math.min(v.duration, 180))]; P.clips[0].edited = true } // a Kick clip is already one moment
  else if (!known && db) P.clips = findMoments(db, 12, 35).map(m => newClip(m.start, Math.min(m.end, v.duration), m.score));
  remember();
  player.src = URL.createObjectURL(file);
  $('savevideo').hidden = !isClip; $('savevideo').href = player.src; $('savevideo').download = file.name;
  $('start').hidden = true; $('editor').hidden = false; $('again').hidden = false; $('filename').textContent = file.name;
  E = null; select(sorted()[0]?.id);
  if (!P.clips.length) toast(v.audio ? 'No big reactions found. Add a clip by time.' : 'This video has no sound the browser can read. Add clips by time.');
}
player.onerror = () => { if (V && player.src) toast('This browser cannot play this file for previews. Convert it to MP4 (H.264) and open it again.') };
const newClip = (start, end, score = null) => ({ id: crypto.randomUUID(), start, end, score, edited: false, layout: streamer?.cam ? 'cam' : 'blur', focus: .5, cam: streamer?.cam ?? null, hook: '', captions: [], voice_at: 0 });
const sorted = () => [...P.clips].sort((a, b) => (b.score ?? 101) - (a.score ?? 101) || a.start - b.start);

$('again').onclick = act(async () => {
  if (busy) throw Error('Wait for the current work to finish, or stop it.');
  player.pause(); $('editor').hidden = true; $('start').hidden = false; $('again').hidden = $('savevideo').hidden = true; $('filename').textContent = '';
  choose(null); $('file').value = $('link').value = ''; linkChanged();
});

// ---------- clips ----------
function drawList() {
  $('clist').innerHTML = sorted().map(c => `<button class="clip" data-clip="${c.id}" aria-current="${c.id === E?.id}">
    <img src="${extra[c.id]?.thumb || 'data:image/gif;base64,R0lGODlhAQABAAAAACw='}" alt=""><span><strong>${fmt(c.start)}</strong> <span class="dim">${Math.round(c.end - c.start)}s</span>
    ${c.score != null ? `<span class="meter" role="img" aria-label="Reaction strength ${c.score} of 100"><i style="width:${c.score}%"></i></span>` : ''}
    <small class="${extra[c.id]?.out ? 'ok' : ''}">${extra[c.id]?.out ? 'Short ready' : esc(c.hook || (c.score == null ? 'Added by you' : 'Not made yet'))}</small></span></button>`).join('')
    || '<p class="dim">No moments found. Add a clip by time below.</p>';
  thumbs();
}
let making = false;
async function thumbs() {
  if (making) return; making = true;
  try {
    for (let c; c = sorted().find(c => extra[c.id]?.thumb == null);) {
      const x = extra[c.id] ??= {}, v = V;
      x.thumb = await thumbnail(v, c.start + (c.end - c.start) * .6).catch(() => '');
      const img = document.querySelector(`[data-clip="${c.id}"] img`); if (img && x.thumb) img.src = x.thumb;
    }
  } finally { making = false }
}
function select(id) {
  E = P.clips.find(c => c.id === id) ?? null; extra[id] ??= {};
  $('work').hidden = $('result').hidden = !E; stopAt = null; player.pause();
  drawList(); if (!E) return;
  player.currentTime = E.start;
  $('hook').value = E.hook; $('focus').value = E.focus; $('voiceat').value = E.voice_at;
  all('[name=layout]').forEach(r => r.checked = r.value === E.layout);
  $('draw').hidden = true; setWindow(); drawCaps(); drawVoice(); show(); drawResult();
}
$('clist').onclick = e => { const id = e.target.closest('[data-clip]')?.dataset.clip; if (id && id !== E?.id) { if (recorder) recorder.stop(); select(id) } };
$('addform').onsubmit = act(async () => {
  const t = secs($('addat').value);
  if (t > V.duration - 3) throw Error(`This video is ${fmt(V.duration)} long. Choose an earlier time.`);
  const c = newClip(t, Math.min(V.duration, t + 35)); c.edited = true; P.clips.push(c); remember(); $('addat').value = ''; select(c.id);
});
$('search').onclick = act(async () => {
  if (!db) throw Error('This video has no sound to search.');
  if (busy) throw Error('Wait for the current work to finish, or stop it.');
  if (!await ask('Search again', 'New suggestions replace the ones you have not edited.', 'Search', true)) return;
  const kept = P.clips.filter(c => c.edited);
  const found = findMoments(db, Math.min(50, +$('askn').value || 12), Math.min(170, Math.max(8, +$('asklen').value || 35)));
  P.clips = kept.concat(found.filter(m => !kept.some(c => m.start < c.end && m.end > c.start)).map(m => newClip(m.start, Math.min(m.end, V.duration), m.score)));
  remember(); select(sorted()[0]?.id);
});
$('drop2').onclick = act(async () => {
  if (!await ask('Delete this clip?', 'A Short you already downloaded is not deleted.', 'Delete clip')) return;
  const x = extra[E.id]; if (x?.out) URL.revokeObjectURL(x.out); delete extra[E.id];
  P.clips = P.clips.filter(c => c !== E); remember(); select(sorted()[0]?.id);
});

// ---------- editing ----------
let saveTimer;
function changed() {
  E.edited = true; const x = extra[E.id];
  if (x.out) { URL.revokeObjectURL(x.out); x.out = null; drawResult() }
  clearTimeout(saveTimer); saveTimer = setTimeout(() => { remember(); drawList() }, 500);
}
window.addEventListener('pagehide', () => { if (P) remember() });
function setWindow() {
  const pad = Math.max(20, (E.end - E.start) * .6);
  win = [Math.max(0, E.start - pad), Math.min(V.duration, E.end + pad)];
  for (const i of ['tstart', 'tend']) { $(i).min = win[0]; $(i).max = win[1] }
}
function show() {
  $('tstart').value = E.start; $('tend').value = E.end; $('startt').value = fmt(E.start); $('endt').value = fmt(E.end);
  const w = win[1] - win[0];
  $('range').style.left = (E.start - win[0]) / w * 100 + '%'; $('range').style.width = (E.end - E.start) / w * 100 + '%';
  $('len').textContent = `${(E.end - E.start).toFixed(1)} seconds`;
  $('camrow').hidden = E.layout !== 'cam'; $('focusrow').hidden = E.layout === 'blur';
  const b = $('cambox'), c = E.cam; b.hidden = E.layout !== 'cam' || !c;
  if (c) Object.assign(b.style, { left: c[0] * 100 + '%', top: c[1] * 100 + '%', width: c[2] * 100 + '%', height: c[3] * 100 + '%' });
}
function setTimes(a, b, rezoom) {
  a = Math.max(0, a); b = Math.min(V.duration, b);
  if (b - a < 3 || b - a > 180) { toast('A Short must be between 3 seconds and 3 minutes.'); show(); return }
  E.start = a; E.end = b; if (rezoom) setWindow(); show(); changed();
}
$('tstart').oninput = () => { setTimes(Math.min(+$('tstart').value, E.end - 3), E.end); player.currentTime = E.start };
$('tend').oninput = () => { setTimes(E.start, Math.max(+$('tend').value, E.start + 3)); player.currentTime = Math.max(E.start, E.end - .2) };
$('tstart').onchange = $('tend').onchange = () => { setWindow(); show(); drawCaps() };
$('startt').onchange = $('endt').onchange = () => { try { setTimes(secs($('startt').value), secs($('endt').value), true); drawCaps() } catch (x) { toast(x.message); show() } };
$('hook').oninput = () => { E.hook = $('hook').value; changed() };
$('focus').oninput = () => { E.focus = +$('focus').value; changed() };
$('voiceat').onchange = () => { E.voice_at = Math.min(180, Math.max(0, +$('voiceat').value || 0)); $('voiceat').value = E.voice_at; changed() };
all('[name=layout]').forEach(r => r.onchange = () => { E.layout = r.value; show(); changed(); if (r.value === 'cam' && !E.cam) $('drawcam').click() });

function playClip() {
  if (!player.paused) { player.pause(); return }
  if (player.currentTime < E.start || player.currentTime >= E.end - .15) player.currentTime = E.start;
  stopAt = E.end; player.play();
}
$('playclip').onclick = player.onclick = playClip;
player.onplay = player.onpause = () => $('playclip').lastElementChild.textContent = player.paused ? 'Play clip' : 'Pause';

const tabs = all('[role=tab]');
function openTab(t) { tabs.forEach(x => { const on = x === t; x.setAttribute('aria-selected', on); x.tabIndex = on ? 0 : -1; $(x.getAttribute('aria-controls')).hidden = !on }) }
tabs.forEach((t, i) => {
  t.onclick = () => openTab(t);
  t.onkeydown = e => { const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key]; if (d) { const n = tabs[(i + d + tabs.length) % tabs.length]; openTab(n); n.focus() } };
});
openTab(tabs[0]);

let from = null;
const at = e => { const r = $('draw').getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height].map(v => Math.min(1, Math.max(0, v))) };
$('drawcam').onclick = () => { player.pause(); $('draw').hidden = false; toast('Drag a box around the facecam in the video.') };
$('draw').onpointerdown = e => { from = at(e); $('draw').setPointerCapture(e.pointerId) };
$('draw').onpointermove = e => {
  if (!from) return;
  const p = at(e), box = [Math.min(from[0], p[0]), Math.min(from[1], p[1]), Math.abs(p[0] - from[0]), Math.abs(p[1] - from[1])];
  if (box[2] > .03 && box[3] > .03) { E.cam = box; show() }
};
$('draw').onpointerup = () => { from = null; $('draw').hidden = true; if (E.cam) { streamer.cam = E.cam; changed() } };

// ---------- captions ----------
function drawCaps() {
  $('caps').innerHTML = E.captions.map((c, i) => `<div class="cap" data-i="${i}">
    <input type="number" step="0.1" min="0" aria-label="Line ${i + 1} starts" data-k="start" value="${(c.start - E.start).toFixed(1)}">
    <input type="number" step="0.1" min="0" aria-label="Line ${i + 1} ends" data-k="end" value="${(c.end - E.start).toFixed(1)}">
    <input aria-label="Line ${i + 1} words" data-k="text" value="${esc(c.text)}" maxlength="200">
    <button data-delcap aria-label="Remove line ${i + 1}"><svg><use href="#i-x"/></svg></button></div>`).join('')
    || '<p class="dim">No captions on this clip yet.</p>';
}
$('caps').oninput = e => { if (e.target.dataset.k === 'text') { E.captions[e.target.closest('.cap').dataset.i].text = e.target.value; changed() } };
$('caps').onchange = e => {
  const k = e.target.dataset.k, c = E.captions[e.target.closest('.cap').dataset.i]; if (k === 'text') return;
  const t = E.start + Math.max(0, +e.target.value || 0);
  if (k === 'start' ? t >= c.end : t <= c.start) { toast('A line must end after it starts.'); e.target.value = (c[k] - E.start).toFixed(1); return }
  c[k] = t; changed();
};
$('caps').onclick = e => { if (e.target.closest('[data-delcap]')) { E.captions.splice(+e.target.closest('.cap').dataset.i, 1); drawCaps(); changed() } };
$('addcap').onclick = () => {
  const t = Math.min(Math.max(player.currentTime, E.start), E.end - .5), c = { start: t, end: Math.min(E.end, t + 2), text: '' };
  E.captions.push(c); E.captions.sort((a, b) => a.start - b.start); drawCaps(); changed();
  all('.cap')[E.captions.indexOf(c)].querySelector('[data-k=text]').focus();
};
function chunk(words, shift) { // up to four words on screen at once
  const out = []; let cur = [];
  for (const w of words) {
    if (cur.length && (cur.length >= 4 || w.s - cur.at(-1).e > .6 || /[.!?।]$/.test(cur.at(-1).t))) { out.push(cur); cur = [] }
    cur.push(w);
  }
  if (cur.length) out.push(cur);
  return out.map(c => ({ start: shift + c[0].s, end: shift + Math.max(c.at(-1).e, c[0].s + .3), text: c.map(w => w.t).join(' ') }));
}
let worker = null, stopCaptions = null;
$('auto').onclick = act(async () => {
  if (busy) throw Error('Wait for the current work to finish, or stop it.');
  if (!V.audio) throw Error('This video has no sound the browser can read.');
  if (E.captions.length && !await ask('Replace these captions?', 'The lines on this clip will be written again from the sound.', 'Replace captions')) return;
  const clip = E; setBusy('captions', 'Getting ready to listen');
  try {
    const audio = await speechAudio(V, clip.start, clip.end), shift = clip.start;
    worker ??= new Worker('./captions-worker.js', { type: 'module' });
    const { words, unsure } = await new Promise((ok, no) => {
      stopCaptions = () => { worker?.terminate(); worker = null; no(Error('Captions stopped.')) };
      worker.onerror = () => { worker = null; no(Error('The caption tool could not be loaded. Check your internet connection.')) };
      worker.onmessage = ({ data: d }) => {
        if (d.progress != null) setProgress(d.progress, 'Loading the speech model. The first time is the slowest.');
        if (d.listening) setProgress(.97, 'Writing captions');
        if (d.error) no(Error('Captions failed: ' + d.error));
        if (d.words) ok(d);
      };
      worker.postMessage({ audio, language: $('lang').value });
    });
    clip.captions = chunk(words, shift); clip.edited = true; remember();
    if (E === clip) { drawCaps(); changed() }
    toast(unsure ? 'These captions are probably wrong. Check the spoken language, or type them yourself.' : words.length ? 'Captions are ready. Check the words.' : 'No speech was found in this clip.');
  } finally { stopCaptions = null; setBusy('') }
});

// ---------- voice ----------
function drawVoice() {
  const b = extra[E.id].voice; $('voice').hidden = $('atrow').hidden = $('delvoice').hidden = !b;
  if ($('voice').src) URL.revokeObjectURL($('voice').src);
  if (b) $('voice').src = URL.createObjectURL(b); else $('voice').removeAttribute('src');
}
$('rec').onclick = act(async () => {
  if (recorder) { recorder.stop(); return }
  const clip = E, label = $('rec').lastElementChild; let mic;
  try { mic = await navigator.mediaDevices.getUserMedia({ audio: true }) } catch { throw Error('The microphone is not available. Allow it in the browser and try again.') }
  const parts = []; recorder = new MediaRecorder(mic);
  recorder.ondataavailable = e => parts.push(e.data);
  recorder.onstop = () => {
    mic.getTracks().forEach(t => t.stop()); label.textContent = 'Record voice'; player.pause(); player.muted = false;
    if (extra[clip.id]) extra[clip.id].voice = new Blob(parts, { type: recorder.mimeType }); recorder = null;
    if (E === clip) { drawVoice(); changed() }
  };
  recorder.start(); label.textContent = 'Stop recording';
  player.pause(); player.muted = true; player.currentTime = E.start; stopAt = E.end; player.play();
});
$('delvoice').onclick = () => { extra[E.id].voice = null; drawVoice(); changed() };

// ---------- making the Short ----------
function setBusy(kind, note = '') {
  busy = kind; $('bar').hidden = !kind; $('cnote').textContent = note; setProgress(0, note);
  $('make').textContent = kind ? 'Stop' : 'Make Short'; $('auto').disabled = !!kind; $('drop2').disabled = !!kind;
}
function setProgress(p, note) { $('bar').firstElementChild.style.transform = `scaleX(${Math.max(.03, p)})`; if (note) $('cnote').textContent = note }
const fileName = c => [streamer.slug, c.hook].join(' ').replace(/[^\p{L}\p{M}\p{N}]+/gu, '_').slice(0, 60).replace(/^_|_$/g, '') + '.mp4';
function drawResult() {
  const url = extra[E.id].out;
  $('done').hidden = $('out').hidden = !url; canvas.hidden = !!url;
  if (url) {
    $('out').src = url; $('save').href = url; $('save').download = fileName(E);
    $('title').value = (E.hook || `${streamer.slug} live on Kick`).slice(0, 100);
    $('desc').value = `${streamer.slug} live on Kick: https://kick.com/${streamer.slug}\nPosted with ${streamer.slug}'s permission.\n\n#shorts #kick #${streamer.slug.replace(/\W/g, '')}`;
  } else { $('out').pause(); $('out').removeAttribute('src') }
}
$('make').onclick = act(async () => {
  if (busy === 'export') { stop = true; return }
  if (busy === 'captions') { stopCaptions?.(); return }
  if (E.layout === 'cam' && !E.cam) throw Error('Draw a box around the facecam first.');
  const clip = E, copy = structuredClone(E), before = JSON.stringify(E); player.pause(); stop = false; setBusy('export', 'Making your Short');
  try {
    const blob = await exportShort(V, copy, 'kick.com/' + streamer.slug, extra[clip.id].voice, p => setProgress(p, `Making your Short: ${Math.round(p * 100)}%`), () => stop);
    const same = JSON.stringify({ ...clip, edited: 0 }) === JSON.stringify({ ...JSON.parse(before), edited: 0 });
    if (!same) throw Error('You changed the clip while it was being made. Make it again.');
    extra[clip.id].out = URL.createObjectURL(blob); drawList(); if (E === clip) drawResult();
    setBusy(''); $('cnote').textContent = `Ready, ${(blob.size / 1e6).toFixed(1)} MB`;
  } catch (e) { setBusy(''); if (!stop) throw e; $('cnote').textContent = 'Stopped' }
});
$('ctitle').onclick = act(async () => { await navigator.clipboard.writeText($('title').value); toast('Title copied') });
$('cdesc').onclick = act(async () => { await navigator.clipboard.writeText($('desc').value); toast('Description copied') });
window.addEventListener('beforeunload', e => { if (busy || recorder) e.preventDefault() });

// ---------- live preview ----------
function paint() {
  requestAnimationFrame(paint);
  if (stopAt != null && player.currentTime >= stopAt) { player.pause(); stopAt = null; if (recorder?.state === 'recording') recorder.stop() }
  if (!E || $('editor').hidden) return;
  const t = player.currentTime;
  $('head').style.left = Math.min(100, Math.max(0, (t - win[0]) / (win[1] - win[0]) * 100)) + '%';
  if (canvas.hidden || player.readyState < 2 || !player.videoWidth) return;
  const now = draw(g, player, player.videoWidth, player.videoHeight, t, E, 'kick.com/' + streamer.slug);
  all('.cap').forEach((r, j) => r.classList.toggle('now', j === now));
}
drawStreamers(); paint();
if (!window.VideoEncoder) { $('unsupported').hidden = false }
