#!/usr/bin/env node
// Hand touch-up for src/models/lunar-module.ts: redraw the four landing legs.
//
//   node tools/lunar-module-legs.mjs            (rewrites the file in place)
//
// The NASA mesh has hairline struts that voxelize to one-voxel threads, so at
// in-game size the legs fell apart into loose footpads and stray blocks. This
// clears everything outside the descent stage below its top deck (keeping the
// engine bell) and draws each leg again as solid shapes: a footpad, a thick
// primary strut up to the deck edge and a secondary strut to the stage floor.
// Safe to re-run: it always clears the leg region first.
import fs from 'node:fs';

const path = new URL('../src/models/lunar-module.ts', import.meta.url);
const text = fs.readFileSync(path, 'utf8');
const num = (k) => Number(text.match(new RegExp(`\\b${k}: (\\d+)`))[1]);
const sx = num('sx'), sy = num('sy'), sz = num('sz');
const name = text.match(/name: ("[^"]*")/)[1];
const b64 = [...text.matchAll(/'([A-Za-z0-9+/=]+)'/g)].map((m) => m[1]).join('');
const bytes = Buffer.from(b64, 'base64');
const at = (x, y, z) => (x * sz + z) * sy + y;
const get = (x, y, z) => (bytes[at(x, y, z) >> 3] >> (at(x, y, z) & 7)) & 1;
const set = (x, y, z, v) => {
  if (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz) return;
  const i = at(x, y, z);
  if (v) bytes[i >> 3] |= 1 << (i & 7);
  else bytes[i >> 3] &= ~(1 << (i & 7));
};

// Geometry, in source voxels (the grid is centred on the stage).
const cx = sx / 2, cz = sz / 2;
const DECK = 22; // top of the descent stage
const FLOOR = 9; // underside of the descent stage
const HALF = 14.5; // half width of the stage's square footprint
const BELL = 7; // engine bell radius kept below the floor
const PAD_OUT = 28, PAD_R = 4, PAD_TOP = 3;
const STRUT_R = 2.6, BRACE_R = 2;

// 1. clear the old legs
for (let x = 0; x < sx; x++)
  for (let z = 0; z < sz; z++) {
    const dx = x + 0.5 - cx, dz = z + 0.5 - cz;
    for (let y = 0; y <= DECK; y++) {
      const outside = Math.abs(dx) > HALF || Math.abs(dz) > HALF;
      const belowFloor = y < FLOOR && Math.hypot(dx, dz) > BELL;
      if (outside || belowFloor) set(x, y, z, 0);
    }
  }

// 2. draw the new ones: solid capsules between points, in (out, y) per leg
function capsule(dir, a, b, r) {
  const [ux, uz] = dir;
  for (let x = 0; x < sx; x++)
    for (let z = 0; z < sz; z++)
      for (let y = 0; y < sy; y++) {
        const p = [x + 0.5 - cx, y + 0.5, z + 0.5 - cz];
        const A = [ux * a[0], a[1], uz * a[0]], B = [ux * b[0], b[1], uz * b[0]];
        const ab = A.map((v, i) => B[i] - v), ap = A.map((v, i) => p[i] - v);
        const t = Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / (ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2)));
        const d = Math.hypot(...ap.map((v, i) => v - t * ab[i]));
        if (d <= r) set(x, y, z, 1);
      }
}
for (const dir of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
  // footpad: a flat disc
  for (let x = 0; x < sx; x++)
    for (let z = 0; z < sz; z++)
      for (let y = 0; y < PAD_TOP; y++)
        if (Math.hypot(x + 0.5 - cx - dir[0] * PAD_OUT, z + 0.5 - cz - dir[1] * PAD_OUT) <= PAD_R) set(x, y, z, 1);
  capsule(dir, [PAD_OUT, PAD_TOP], [HALF, DECK - 2], STRUT_R); // primary strut
  const mid = [PAD_OUT + (HALF - PAD_OUT) * 0.3, PAD_TOP + (DECK - 2 - PAD_TOP) * 0.3];
  capsule(dir, mid, [HALF - 2, FLOOR + 1], BRACE_R); // secondary strut
}

let solid = 0;
for (let i = 0; i < sx * sy * sz; i++) solid += (bytes[i >> 3] >> (i & 7)) & 1;
const lines = bytes.toString('base64').match(/.{1,100}/g).map((l) => `  '${l}'`).join(' +\n');
const head = text.split('\n')[0];
fs.writeFileSync(
  path,
  `${head}\n// Legs redrawn by tools/lunar-module-legs.mjs (the mesh's struts are too thin to voxelize).\n` +
    `// ${sx}×${sy}×${sz} voxels (x × y-up × z-front), ${solid} solid.\n` +
    `export default {\n  name: ${name},\n  sx: ${sx},\n  sy: ${sy},\n  sz: ${sz},\n  bits:\n${lines},\n};\n`,
);
console.log(`lunar module: legs redrawn, ${solid} solid voxels`);
