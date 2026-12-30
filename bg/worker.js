// Finds the item in a photo, away from the main screen so the app stays responsive.
import * as ort from './ort.js';
const SIZE = 320, MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
let session;
async function find(p) {
  const n = SIZE * SIZE, x = new Float32Array(3 * n);
  let max = 1;
  for (let i = 0; i < p.length; i++) if (i % 4 !== 3 && p[i] > max) max = p[i];
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) x[c * n + i] = (p[i * 4 + c] / max - MEAN[c]) / STD[c];
  const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', x, [1, 3, SIZE, SIZE]) }, [session.outputNames[0]]);
  const r = out[session.outputNames[0]].data, mask = new Uint8Array(n);
  let lo = Infinity, hi = -Infinity;
  for (const v of r) { if (v < lo) lo = v; if (v > hi) hi = v; }
  // Clears faint leftovers and firms up the edge.
  for (let i = 0; i < n; i++) { const t = Math.min(1, Math.max(0, ((r[i] - lo) / (hi - lo || 1) - 0.2) / 0.6)); mask[i] = Math.round(255 * t * t * (3 - 2 * t)); }
  return mask;
}
self.onmessage = async e => {
  try {
    if (e.data.engine) {
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.wasmPaths = { mjs: new URL('./ort-loader.js', import.meta.url).href };
      ort.env.wasm.wasmBinary = e.data.engine;
      session = await ort.InferenceSession.create(e.data.model, { executionProviders: ['wasm'] });
      self.postMessage({ ready: true });
    } else self.postMessage({ mask: await find(e.data.pixels) });
  } catch (err) { self.postMessage({ error: String(err?.message || err) }); }
};
