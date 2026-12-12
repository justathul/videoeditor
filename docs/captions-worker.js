// Speech to text in a background thread. The model is downloaded once and cached by the browser;
// the sound itself never leaves the computer.
import { pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2';

const loaded = {};

async function model(name, progress) {
  if (loaded[name]) return loaded[name];
  const files = {};
  const progress_callback = p => {
    if (p.status !== 'progress' || !p.total) return;
    files[p.file] = [p.loaded, p.total];
    const all = Object.values(files);
    progress(all.reduce((a, f) => a + f[0], 0) / all.reduce((a, f) => a + f[1], 0));
  };
  const gpu = !!(await navigator.gpu?.requestAdapter().catch(() => null));
  return loaded[name] = await pipeline('automatic-speech-recognition', name, {
    progress_callback, device: gpu ? 'webgpu' : 'wasm',
    // The larger model's full-size encoder is too big for the browser to keep, so it uses the compact one
    dtype: gpu ? { encoder_model: name.includes('small') ? 'q4' : 'fp32', decoder_model_merged: 'q4' } : 'q8',
  });
}

onmessage = async ({ data: { audio, language } }) => {
  try {
    // English works well on the smaller model; other languages need the larger one
    const name = `onnx-community/whisper-${language === 'en' ? 'base' : 'small'}_timestamped`;
    const run = await model(name, p => postMessage({ progress: p }));
    postMessage({ listening: true });
    const r = await run(audio, { language, task: 'transcribe', return_timestamps: 'word', chunk_length_s: 30, stride_length_s: 5, no_repeat_ngram_size: 5 });
    const words = r.chunks.map(c => ({ s: c.timestamp[0], e: c.timestamp[1] ?? c.timestamp[0] + .4, t: c.text.trim() })).filter(w => w.t && !w.t.includes('\uFFFD'));
    // On noise or the wrong language the model can loop on one word: keep at most three in a row
    const plain = w => w?.t.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, '');
    const kept = words.filter((w, i) => !(i > 2 && [1, 2, 3].every(k => plain(words[i - k]) === plain(w))));
    postMessage({ words: kept, unsure: kept.length < words.length * .8 });
  } catch (e) { postMessage({ error: String(e?.message ?? e) }) }
};
