// Background removal. Runs on the phone: the photo is never sent anywhere.
// The tool (about 8 MB) comes from WearWise's own address in small parts. Finished parts are kept, so a broken download carries on.
const STORE = 'wearwise-bg-1';
const PARTS = {
  engine: [['engine-1.bin', 1048576], ['engine-2.bin', 1048576], ['engine-3.bin', 1048576], ['engine-4.bin', 79427]],
  model: [['model-1.bin', 1048576], ['model-2.bin', 1048576], ['model-3.bin', 1048576], ['model-4.bin', 1048576], ['model-5.bin', 43814]]
};
const TOTAL = [...PARTS.engine, ...PARTS.model].reduce((t, x) => t + x[1], 0);
const SIZE = 320;      // the model looks at a picture this size
const QUIET = 25000;   // give up on a part after this long without any data
const TRIES = 4;

const fail = (code, e) => Object.assign(new Error(`${code}: ${e?.message || e}`), { code });
const wait = ms => new Promise(r => setTimeout(r, ms));

async function fetchPart(name, size, onBytes) {
  const stop = new AbortController();
  let timer = setTimeout(() => stop.abort(), QUIET), got = 0;
  const chunks = [];
  try {
    const res = await fetch(new URL('bg/' + name, import.meta.url), { signal: stop.signal });
    if (!res.ok) throw new Error(`${name} ${res.status}`);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      clearTimeout(timer); timer = setTimeout(() => stop.abort(), QUIET);
      chunks.push(value); got += value.length; onBytes(got);
    }
  } finally { clearTimeout(timer); }
  if (got !== size) throw new Error(`${name} is ${got} of ${size}`);
  return new Blob(chunks);
}

async function loadTool(onProgress) {
  let store = null;
  try { store = await caches.open(STORE); } catch {} // private windows: use it without keeping it
  const have = {};
  const report = () => onProgress?.(Object.values(have).reduce((a, b) => a + b, 0) / TOTAL);
  const get = async ([name, size]) => {
    const saved = await store?.match(name);
    if (saved) { const b = await saved.blob(); if (b.size === size) { have[name] = size; return b; } }
    for (let t = 1; ; t++) {
      try {
        const b = await fetchPart(name, size, n => { have[name] = n; report(); });
        await store?.put(name, new Response(b)).catch(() => {});
        return b;
      } catch (e) {
        have[name] = 0;
        if (t >= TRIES || !navigator.onLine) throw fail('download', e);
        await wait(t * 1500);
      }
    }
  };
  const open = async parts => {
    const blobs = [];
    for (const x of parts) blobs.push(await get(x)); // one at a time, which suits a weak connection
    return new Response(new Blob(blobs).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  };
  return { engine: await open(PARTS.engine), model: await open(PARTS.model) };
}

let worker = null, starting = null, sleep = null, turn = Promise.resolve();
function stopWorker() { clearTimeout(sleep); worker?.terminate(); worker = null; starting = null; }
function ask(msg, transfer, ms) {
  return new Promise((resolve, reject) => {
    const w = worker, timer = setTimeout(() => reject(new Error('took too long')), ms);
    w.onmessage = e => { clearTimeout(timer); e.data.error ? reject(new Error(e.data.error)) : resolve(e.data); };
    w.onerror = e => { clearTimeout(timer); reject(new Error(e.message || 'could not start')); };
    w.postMessage(msg, transfer);
  });
}
function start(onProgress) {
  return starting ||= (async () => {
    if (typeof DecompressionStream === 'undefined' || typeof WebAssembly === 'undefined') throw fail('old', 'browser');
    const tool = await loadTool(onProgress);
    worker = new Worker(new URL('bg/worker.js', import.meta.url), { type: 'module' });
    await ask(tool, [tool.engine, tool.model], 60000).catch(e => { throw fail('run', e); });
  })();
}

/** Downloads the tool so it is ready without internet. */
export async function prepareBackground(onProgress) {
  try { await start(onProgress); } finally { stopWorker(); }
}

/** Returns a copy of the photo with everything but the item transparent. */
export function cutOut(canvas, onProgress) {
  const job = turn.then(async () => {
    clearTimeout(sleep);
    try {
      await start(onProgress);
      const small = document.createElement('canvas'); small.width = small.height = SIZE;
      const sc = small.getContext('2d', { willReadFrequently: true });
      sc.imageSmoothingQuality = 'high'; sc.fillStyle = '#fff'; sc.fillRect(0, 0, SIZE, SIZE); sc.drawImage(canvas, 0, 0, SIZE, SIZE);
      const { mask } = await ask({ pixels: sc.getImageData(0, 0, SIZE, SIZE).data }, [], 90000).catch(e => { throw fail('run', e); });
      if (mask.reduce((n, a) => n + (a > 128), 0) < SIZE * SIZE * 0.005) throw fail('nothing', 'no item found');
      const shape = sc.createImageData(SIZE, SIZE);
      for (let i = 0; i < mask.length; i++) shape.data[i * 4 + 3] = mask[i];
      sc.putImageData(shape, 0, 0);
      const out = document.createElement('canvas'); out.width = canvas.width; out.height = canvas.height;
      const oc = out.getContext('2d');
      oc.drawImage(canvas, 0, 0);
      oc.globalCompositeOperation = 'destination-in'; oc.imageSmoothingQuality = 'high';
      oc.drawImage(small, 0, 0, out.width, out.height);
      sleep = setTimeout(stopWorker, 60000); // frees the memory when not in use
      return out;
    } catch (e) { if (e.code !== 'nothing') stopWorker(); throw e; } // the next try starts afresh
  });
  turn = job.catch(() => {});
  return job;
}
