// Photo handling: load, background removal, rotate/crop, colour detection, compression.

const BG_LIB = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';
const BG_DATA = 'https://staticimgly.com/@imgly/background-removal-data/1.7.0/dist/';

export const MAX_WORK = 1200;   // working size while editing
export const MAX_SAVE = 800;    // saved photo, longest side
export const THUMB = 320;       // grid thumbnail

export function loadImageFile(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, MAX_WORK / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('This photo could not be opened.')); };
    img.src = url;
  });
}

export function canvasToBlob(canvas, type, quality) {
  return new Promise(resolve => canvas.toBlob(b => resolve(b), type, quality));
}

let bgModule = null;
export async function removeBackground(canvas, onProgress) {
  if (!bgModule) bgModule = await import(BG_LIB);
  const input = await canvasToBlob(canvas, 'image/png');
  const fn = bgModule.removeBackground || bgModule.default;
  const out = await fn(input, {
    publicPath: BG_DATA,
    model: 'isnet_quint8',
    output: { format: 'image/png' },
    progress: (key, current, total) => { if (onProgress && total) onProgress(current / total, key); }
  });
  const img = await createImageBitmap(out);
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  c.getContext('2d').drawImage(img, 0, 0);
  return trimTransparent(c);
}

// Crop away empty transparent space around a cut-out item, leaving a small margin.
export function trimTransparent(canvas) {
  const { width: w, height: h } = canvas;
  const data = canvas.getContext('2d').getImageData(0, 0, w, h).data;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[(y * w + x) * 4 + 3] > 20) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return canvas;
  const pad = Math.round(Math.max(maxX - minX, maxY - minY) * 0.04);
  minX = Math.max(0, minX - pad); minY = Math.max(0, minY - pad);
  maxX = Math.min(w - 1, maxX + pad); maxY = Math.min(h - 1, maxY + pad);
  const c = document.createElement('canvas');
  c.width = maxX - minX + 1; c.height = maxY - minY + 1;
  c.getContext('2d').drawImage(canvas, minX, minY, c.width, c.height, 0, 0, c.width, c.height);
  return c;
}

// Apply rotation (0/90/180/270) and crop margins (fractions 0-0.45 of each side).
export function applyEdits(src, rotation, crop) {
  const r = ((rotation % 360) + 360) % 360;
  const rot = document.createElement('canvas');
  const swap = r === 90 || r === 270;
  rot.width = swap ? src.height : src.width;
  rot.height = swap ? src.width : src.height;
  const ctx = rot.getContext('2d');
  ctx.translate(rot.width / 2, rot.height / 2);
  ctx.rotate(r * Math.PI / 180);
  ctx.drawImage(src, -src.width / 2, -src.height / 2);
  const x = Math.round(rot.width * crop.left), y = Math.round(rot.height * crop.top);
  const cw = Math.max(10, Math.round(rot.width * (1 - crop.left - crop.right)));
  const ch = Math.max(10, Math.round(rot.height * (1 - crop.top - crop.bottom)));
  const out = document.createElement('canvas');
  out.width = cw; out.height = ch;
  out.getContext('2d').drawImage(rot, x, y, cw, ch, 0, 0, cw, ch);
  return out;
}

function scaled(src, max, background) {
  const s = Math.min(1, max / Math.max(src.width, src.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(src.width * s));
  c.height = Math.max(1, Math.round(src.height * s));
  const ctx = c.getContext('2d');
  if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, c.width, c.height); }
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

// Compress for storage. WebP keeps transparency; where WebP is not supported (older Safari)
// the item is placed on an off-white background and saved as JPEG.
export async function compress(src, max) {
  let blob = await canvasToBlob(scaled(src, max), 'image/webp', 0.82);
  if (blob && blob.type === 'image/webp') return blob;
  return canvasToBlob(scaled(src, max, '#f6f3ee'), 'image/jpeg', 0.85);
}

// ---------- Colour detection ----------
export const COLOURS = [
  ['black', [25, 25, 25]], ['white', [245, 245, 242]], ['grey', [128, 128, 128]],
  ['charcoal', [60, 62, 66]], ['navy', [30, 40, 80]], ['blue', [40, 90, 180]],
  ['light blue', [150, 190, 230]], ['red', [200, 35, 40]], ['maroon', [110, 25, 40]],
  ['pink', [235, 150, 180]], ['purple', [110, 60, 140]], ['green', [40, 130, 70]],
  ['olive', [110, 115, 55]], ['yellow', [240, 205, 50]], ['orange', [235, 125, 40]],
  ['brown', [110, 70, 40]], ['tan', [190, 150, 105]], ['beige', [220, 205, 175]],
  ['cream', [245, 235, 210]], ['gold', [200, 165, 60]], ['wine', [95, 20, 45]], ['teal', [20, 120, 125]]
];
export const COLOUR_HEX = Object.fromEntries(COLOURS.map(([n, [r, g, b]]) => [n, `rgb(${r},${g},${b})`]));

function toLab([r, g, b]) {
  const f = v => { v /= 255; return v > 0.04045 ? Math.pow((v + 0.055) / 1.055, 2.4) : v / 12.92; };
  const R = f(r), G = f(g), B = f(b);
  let X = (R * 0.4124 + G * 0.3576 + B * 0.1805) / 0.95047;
  let Y = (R * 0.2126 + G * 0.7152 + B * 0.0722);
  let Z = (R * 0.0193 + G * 0.1192 + B * 0.9505) / 1.08883;
  const g3 = t => t > 0.008856 ? Math.cbrt(t) : (7.787 * t + 16 / 116);
  X = g3(X); Y = g3(Y); Z = g3(Z);
  return [116 * Y - 16, 500 * (X - Y), 200 * (Y - Z)];
}
const LAB = COLOURS.map(([n, rgb]) => [n, toLab(rgb)]);

export function detectColours(canvas, hasCutout) {
  const small = scaled(canvas, 72);
  const { width: w, height: h } = small;
  const data = small.getContext('2d').getImageData(0, 0, w, h).data;
  const counts = {};
  let total = 0;
  // Without a cut-out, estimate the backdrop colour from the photo's edges and ignore it.
  let bgLab = null;
  if (!hasCutout) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let x = 0; x < w; x++) for (const y of [0, 1, h - 2, h - 1]) { const i = (y * w + x) * 4; r += data[i]; g += data[i + 1]; b += data[i + 2]; n++; }
    for (let y = 0; y < h; y++) for (const x of [0, 1, w - 2, w - 1]) { const i = (y * w + x) * 4; r += data[i]; g += data[i + 1]; b += data[i + 2]; n++; }
    bgLab = toLab([r / n, g / n, b / n]);
  }
  const x0 = hasCutout ? 0 : Math.floor(w * 0.1), x1 = hasCutout ? w : Math.ceil(w * 0.9);
  const y0 = hasCutout ? 0 : Math.floor(h * 0.1), y1 = hasCutout ? h : Math.ceil(h * 0.9);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      if (data[i + 3] < 128) continue;
      const lab = toLab([data[i], data[i + 1], data[i + 2]]);
      if (bgLab && (lab[0] - bgLab[0]) ** 2 + (lab[1] - bgLab[1]) ** 2 + (lab[2] - bgLab[2]) ** 2 < 120) continue;
      let best = null, bd = Infinity;
      for (const [n, l] of LAB) {
        const d = (lab[0] - l[0]) ** 2 + (lab[1] - l[1]) ** 2 + (lab[2] - l[2]) ** 2;
        if (d < bd) { bd = d; best = n; }
      }
      counts[best] = (counts[best] || 0) + 1;
      total++;
    }
  }
  if (!total) return [];
  return Object.entries(counts)
    .filter(([, c]) => c / total >= 0.12)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([n]) => n);
}
