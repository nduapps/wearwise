// Finds the item in a photo, away from the main screen so the app stays responsive.
import * as ort from './ort.js';
const SIZE = 320, MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
let session;
const N = SIZE * SIZE;

// Quarter turn clockwise of a square picture with `c` values per point.
function turn(a, c) {
  const o = new a.constructor(a.length);
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
    const from = (y * SIZE + x) * c, to = (x * SIZE + SIZE - 1 - y) * c;
    for (let k = 0; k < c; k++) o[to + k] = a[from + k];
  }
  return o;
}
async function look(p) {
  const x = new Float32Array(3 * N);
  let max = 1;
  for (let i = 0; i < p.length; i++) if (i % 4 !== 3 && p[i] > max) max = p[i];
  for (let i = 0; i < N; i++) for (let c = 0; c < 3; c++) x[c * N + i] = (p[i * 4 + c] / max - MEAN[c]) / STD[c];
  const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', x, [1, 3, SIZE, SIZE]) }, [session.outputNames[0]]);
  const r = out[session.outputNames[0]].data, m = new Float32Array(N);
  let lo = Infinity, hi = -Infinity;
  for (const v of r) { if (v < lo) lo = v; if (v > hi) hi = v; }
  for (let i = 0; i < N; i++) m[i] = (r[i] - lo) / (hi - lo || 1);
  return m;
}
// Separate patches above `level`: a patch number for every point, and the size of each patch.
function patches(m, level) {
  const id = new Int32Array(N), sizes = [0], stack = [];
  for (let s = 0; s < N; s++) {
    if (id[s] || !(m[s] > level)) continue;
    const n = sizes.length; let size = 0;
    id[s] = n; stack.push(s);
    while (stack.length) {
      const i = stack.pop(), x = i % SIZE; size++;
      for (const j of [x ? i - 1 : -1, x < SIZE - 1 ? i + 1 : -1, i - SIZE, i + SIZE]) if (j >= 0 && j < N && !id[j] && m[j] > level) { id[j] = n; stack.push(j); }
    }
    sizes.push(size);
  }
  return { id, sizes };
}
// How much a result looks like one solid item: clear-cut, in one piece, away from the edges, not tiny.
function trust(m) {
  let area = 0, sharp = 0, some = 0, edge = 0;
  for (let i = 0; i < N; i++) { if (m[i] > 0.5) area++; if (m[i] > 0.1) { some++; sharp += Math.abs(m[i] - 0.5); } }
  if (area < N * 0.01) return 0;
  for (let i = 0; i < SIZE; i++) edge += m[i] + m[N - 1 - i] + m[i * SIZE] + m[i * SIZE + SIZE - 1];
  return (2 * sharp / some) * (Math.max(...patches(m, 0.5).sizes) / area) * (1 - edge / (4 * SIZE)) * Math.min(1, area / N / 0.12);
}
function overlap(a, b) {
  let both = 0, any = 0;
  for (let i = 0; i < N; i++) { const p = a[i] > 0.5, q = b[i] > 0.5; if (p && q) both++; if (p || q) any++; }
  return both / Math.max(1, any);
}
function blur(m, s) {
  const r = Math.ceil(s * 3), k = Array.from({ length: 2 * r + 1 }, (_, i) => Math.exp(-((i - r) ** 2) / (2 * s * s))), sum = k.reduce((a, b) => a + b);
  const pass = (a, step) => {
    const o = new Float32Array(N);
    for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) {
      let v = 0;
      for (let d = -r; d <= r; d++) {
        const q = Math.min(SIZE - 1, Math.max(0, (step === 1 ? x : y) + d));
        v += k[d + r] * a[step === 1 ? y * SIZE + q : q * SIZE + x];
      }
      o[y * SIZE + x] = v / sum;
    }
    return o;
  };
  return pass(pass(m, 1), SIZE);
}
// The same photo can come out differently lying on its side, so it is tried turned as well, up to all four ways round,
// and the results that agree with the best one are combined.
async function find(p) {
  const views = [];
  let pic = p;
  for (let t = 0; t < 4; t++) {
    let m = await look(pic);
    for (let back = 0; back < (4 - t) % 4; back++) m = turn(m, 1);
    views.push(m);
    if (t === 1 && overlap(m, views[0]) > 0.96) break; // clear enough already, which saves half the wait
    pic = turn(pic, 4);
  }
  const marks = views.map(trust), best = views[marks.indexOf(Math.max(...marks))];
  const weights = views.map((v, i) => marks[i] * Math.max(0, overlap(v, best) - 0.6)), total = weights.reduce((a, b) => a + b, 0);
  let m = best;
  if (total) { m = new Float32Array(N); views.forEach((v, k) => { if (weights[k]) for (let i = 0; i < N; i++) m[i] += v[i] * weights[k] / total; }); }
  // Smooths a ragged outline, then clears faint leftovers.
  m = blur(m, 1.6);
  for (let i = 0; i < N; i++) { const t = Math.min(1, Math.max(0, (m[i] - 0.3) / 0.35)); m[i] = t * t * (3 - 2 * t); }
  // Drops stray bits next to the item, but keeps both shoes of a pair.
  const { id, sizes } = patches(m, 0.02), main = Math.max(...sizes);
  return Uint8Array.from(m, (v, i) => sizes[id[i]] >= main * 0.08 ? Math.round(255 * v) : 0);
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
