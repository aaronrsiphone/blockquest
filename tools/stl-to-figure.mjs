#!/usr/bin/env node
// Bake a closed STL mesh into a solid voxel figure the game can bury.
//
//   node tools/stl-to-figure.mjs <in.stl> <out.ts> --name Moai --height 64 \
//        [--up z] [--front -y] [--source 'where the mesh came from'] [--png preview.png]
//
// --up     mesh axis that points up        (x|y|z, optionally signed; default z)
// --front  mesh axis the figure faces     (default -y); becomes the game's +z
// --height voxels from base to top of the baked grid (the game resamples it)
//
// The mesh is voxelized by casting rays along the game x axis through every
// (y,z) cell center and filling between surface crossings (even-odd), then any
// enclosed pocket is filled so the figure is solid. Output is a TypeScript
// module exporting { name, sx, sy, sz, bits } where `bits` is a base64
// bitmask in figure index order (x * sz + z) * sy + y.
import fs from 'node:fs';

const args = process.argv.slice(2);
const opt = (k, d) => {
  const i = args.indexOf('--' + k);
  return i >= 0 ? args[i + 1] : d;
};
const [inPath, outPath] = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
if (!inPath || !outPath) {
  console.error('usage: stl-to-figure.mjs <in.stl> <out.ts> [--name N] [--height H] [--up z] [--front -y] [--png p.png]');
  process.exit(1);
}
const name = opt('name', 'Figure');
const source = opt('source', inPath.split('/').pop());
const height = Number(opt('height', 64));

// ---- parse STL (binary or ASCII)
function parseSTL(buf) {
  if (buf.length >= 84) {
    const n = buf.readUInt32LE(80);
    if (84 + n * 50 === buf.length) {
      const out = new Float64Array(n * 9);
      for (let t = 0; t < n; t++) for (let k = 0; k < 9; k++) out[t * 9 + k] = buf.readFloatLE(84 + t * 50 + 12 + k * 4);
      return out;
    }
  }
  const nums = [];
  for (const m of buf.toString('utf8').matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) nums.push(+m[1], +m[2], +m[3]);
  return Float64Array.from(nums);
}

// ---- axis remap: game (x right, y up, z toward the viewer the figure faces)
const axis = (s) => {
  const neg = s.startsWith('-');
  return { i: 'xyz'.indexOf(s.replace(/^[-+]/, '')), sign: neg ? -1 : 1 };
};
const up = axis(opt('up', 'z'));
const front = axis(opt('front', '-y'));
if (up.i < 0 || front.i < 0 || up.i === front.i) throw new Error('bad --up/--front');
const side = 3 - up.i - front.i;
// right-handed: game x = up × front... choose sign so the figure isn't mirrored
const e = (a) => [0, 1, 2].map((k) => (k === a.i ? a.sign : 0));
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const X = cross(e(up), e(front)); // y × z = x
const xSign = X[side];

const src = parseSTL(fs.readFileSync(inPath));
const tris = new Float64Array(src.length);
for (let v = 0; v < src.length; v += 3) {
  tris[v] = src[v + side] * xSign;
  tris[v + 1] = src[v + up.i] * up.sign;
  tris[v + 2] = src[v + front.i] * front.sign;
}
const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
for (let i = 0; i < tris.length; i++) {
  mn[i % 3] = Math.min(mn[i % 3], tris[i]);
  mx[i % 3] = Math.max(mx[i % 3], tris[i]);
}
const s = height / (mx[1] - mn[1]);
// Center the mesh in x and z so its middle lands exactly on the grid's middle:
// a left/right symmetric statue then maps cell centers onto mirrored cell
// centers. (Pinning it to one edge put the mirror plane off the grid, so the
// two halves were sampled at different offsets and came out lopsided.)
const sx = Math.ceil((mx[0] - mn[0]) * s - 1e-9);
const sy = height;
const sz = Math.ceil((mx[2] - mn[2]) * s - 1e-9);
const ox = sx / 2 - ((mn[0] + mx[0]) / 2) * s; // grid coord = mesh coord * s + o
const oz = sz / 2 - ((mn[2] + mx[2]) / 2) * s;
const oy = -mn[1] * s;
const cells = new Uint8Array(sx * sy * sz);
const at = (x, y, z) => (x * sz + z) * sy + y;

// ---- ray-cast fill along x
const hits = Array.from({ length: sy * sz }, () => []);
for (let t = 0; t < tris.length; t += 9) {
  const P = [0, 3, 6].map((o) => [tris[t + o] * s + ox, tris[t + o + 1] * s + oy, tris[t + o + 2] * s + oz]);
  const [a, b, c] = P;
  const d = (b[1] - a[1]) * (c[2] - a[2]) - (b[2] - a[2]) * (c[1] - a[1]);
  if (Math.abs(d) < 1e-12) continue;
  const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1]) - 0.5)), y1 = Math.min(sy - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
  const z0 = Math.max(0, Math.floor(Math.min(a[2], b[2], c[2]) - 0.5)), z1 = Math.min(sz - 1, Math.ceil(Math.max(a[2], b[2], c[2])));
  for (let y = y0; y <= y1; y++)
    for (let z = z0; z <= z1; z++) {
      // tiny jitter keeps rays off shared edges and vertices
      const py = y + 0.5 + 1e-4, pz = z + 0.5 + 2e-4;
      const u = ((py - a[1]) * (c[2] - a[2]) - (pz - a[2]) * (c[1] - a[1])) / d;
      const v = ((b[1] - a[1]) * (pz - a[2]) - (b[2] - a[2]) * (py - a[1])) / d;
      if (u < 0 || v < 0 || u + v > 1) continue;
      hits[y * sz + z].push(a[0] + u * (b[0] - a[0]) + v * (c[0] - a[0]));
    }
}
let odd = 0;
for (let y = 0; y < sy; y++)
  for (let z = 0; z < sz; z++) {
    const h = hits[y * sz + z].sort((p, q) => p - q);
    if (h.length % 2) odd++;
    for (let k = 0; k + 1 < h.length; k += 2)
      // solid where the cell center lies strictly between the crossings (no
      // round-half-up, which would favor one side on exact ties)
      for (let x = Math.max(0, Math.floor(h[k] - 0.5) + 1); x < Math.min(sx, Math.ceil(h[k + 1] - 0.5)); x++) cells[at(x, y, z)] = 1;
  }

// ---- fill enclosed pockets (flood the outside from the box border)
const outside = new Uint8Array(cells.length);
const stack = [];
const push = (x, y, z) => {
  if (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz) return;
  const i = at(x, y, z);
  if (cells[i] || outside[i]) return;
  outside[i] = 1;
  stack.push(x, y, z);
};
for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++)
  if (!x || !y || !z || x === sx - 1 || y === sy - 1 || z === sz - 1) push(x, y, z);
while (stack.length) {
  const z = stack.pop(), y = stack.pop(), x = stack.pop();
  push(x + 1, y, z); push(x - 1, y, z); push(x, y + 1, z); push(x, y - 1, z); push(x, y, z + 1); push(x, y, z - 1);
}
let filled = 0, solid = 0;
for (let i = 0; i < cells.length; i++) {
  if (!cells[i] && !outside[i]) { cells[i] = 1; filled++; }
  if (cells[i]) solid++;
}

// ---- write module
const bytes = new Uint8Array(Math.ceil(cells.length / 8));
for (let i = 0; i < cells.length; i++) if (cells[i]) bytes[i >> 3] |= 1 << (i & 7);
const b64 = Buffer.from(bytes).toString('base64');
const lines = b64.match(/.{1,100}/g).map((l) => `  '${l}'`).join(' +\n');
fs.writeFileSync(
  outPath,
  `// Generated by tools/stl-to-figure.mjs from ${source} — do not edit.\n` +
    `// ${sx}×${sy}×${sz} voxels (x × y-up × z-front), ${solid} solid.\n` +
    `export default {\n  name: ${JSON.stringify(name)},\n  sx: ${sx},\n  sy: ${sy},\n  sz: ${sz},\n  bits:\n${lines},\n};\n`,
);
console.log(`${name}: ${tris.length / 9} triangles -> ${sx}x${sy}x${sz}, ${solid} solid voxels (${filled} pocket cells filled, ${odd} open rays)`);

// ---- optional preview: front and side depth maps
const pngPath = opt('png');
if (pngPath) {
  let PNG;
  try {
    ({ PNG } = await import('pngjs'));
  } catch {
    console.error('--png needs the pngjs package (npm i -D pngjs)');
    process.exit(1);
  }
  const S = 4, W = (sx + sz + 3) * S, H = sy * S;
  const png = new PNG({ width: W, height: H });
  for (let i = 0; i < png.data.length; i += 4) png.data.set([25, 25, 30, 255], i);
  const put = (px, py, v) => {
    for (let a = 0; a < S; a++) for (let b = 0; b < S; b++) png.data.set([v, v * 0.92, v * 0.85], ((py * S + b) * W + px * S + a) * 4);
  };
  for (let x = 0; x < sx; x++) for (let y = 0; y < sy; y++)
    for (let z = sz - 1; z >= 0; z--) if (cells[at(x, y, z)]) { put(x, sy - 1 - y, 50 + (205 * z) / sz); break; }
  for (let z = 0; z < sz; z++) for (let y = 0; y < sy; y++)
    for (let x = 0; x < sx; x++) if (cells[at(x, y, z)]) { put(sx + 3 + z, sy - 1 - y, 50 + (205 * (sx - x)) / sx); break; }
  fs.writeFileSync(pngPath, PNG.sync.write(png));
}
