#!/usr/bin/env node
// Flatten a glTF 2.0 binary (.glb) or .gltf scene into one binary STL, so
// tools/stl-to-figure.mjs can bake it.
//
//   node tools/gltf-to-stl.mjs <in.glb|in.gltf> <out.stl> [--skip name1,name2] [--only name1,name2]
//
// Walks the default scene, applies every node's transform, and writes all
// triangle primitives. --skip / --only filter nodes or meshes by name
// (case-insensitive substring), to drop a base plate or keep one piece of a set.
// Draco-compressed meshes (KHR_draco_mesh_compression) are decoded with the
// decoder three.js ships; meshopt is not supported.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const args = process.argv.slice(2);
const opt = (k) => {
  const i = args.indexOf('--' + k);
  return i >= 0 ? args[i + 1].split(',').map((s) => s.toLowerCase()) : null;
};
const [inPath, outPath] = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
if (!inPath || !outPath) {
  console.error('usage: gltf-to-stl.mjs <in.glb|in.gltf> <out.stl> [--skip a,b] [--only a,b]');
  process.exit(1);
}
const skip = opt('skip');
const only = opt('only');

// ---- load JSON + buffers
let json, bin = null;
const raw = fs.readFileSync(inPath);
if (raw.readUInt32LE(0) === 0x46546c67) {
  let off = 12;
  while (off < raw.length) {
    const len = raw.readUInt32LE(off), type = raw.readUInt32LE(off + 4);
    const chunk = raw.subarray(off + 8, off + 8 + len);
    if (type === 0x4e4f534a) json = JSON.parse(chunk.toString('utf8'));
    else if (type === 0x004e4942) bin = chunk;
    off += 8 + len;
  }
} else json = JSON.parse(raw.toString('utf8'));
for (const ext of json.extensionsRequired || []) {
  if (/meshopt/i.test(ext)) throw new Error(`compressed meshes (${ext}) are not supported`);
}
let draco = null;
if ((json.extensionsUsed || []).includes('KHR_draco_mesh_compression')) {
  // three's emscripten build is CommonJS-shaped; run it with a CJS-style scope.
  const req = createRequire(import.meta.url);
  const file = req.resolve('three/examples/jsm/libs/draco/draco_decoder.js');
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', '__dirname', '__filename', fs.readFileSync(file, 'utf8'))(
    mod, mod.exports, req, path.dirname(file), file);
  draco = await mod.exports();
}
const buffers = (json.buffers || []).map((b, i) => {
  if (b.uri === undefined) return bin;
  if (b.uri.startsWith('data:')) return Buffer.from(b.uri.split(',')[1], 'base64');
  return fs.readFileSync(path.join(path.dirname(inPath), decodeURIComponent(b.uri)));
});

/** Decode one Draco primitive to { pos, idx }. */
function decodeDraco(ext) {
  const bv = json.bufferViews[ext.bufferView];
  const buf = buffers[bv.buffer];
  const data = new Int8Array(buf.buffer, buf.byteOffset + (bv.byteOffset || 0), bv.byteLength);
  const dec = new draco.Decoder();
  const mesh = new draco.Mesh();
  const st = dec.DecodeArrayToMesh(data, data.length, mesh);
  if (!st.ok()) throw new Error('draco: ' + st.error_msg());
  const attr = dec.GetAttributeByUniqueId(mesh, ext.attributes.POSITION);
  const nv = mesh.num_points();
  const fa = new draco.DracoFloat32Array();
  dec.GetAttributeFloatForAllPoints(mesh, attr, fa);
  const pos = new Float64Array(nv * 3);
  for (let i = 0; i < nv * 3; i++) pos[i] = fa.GetValue(i);
  const nf = mesh.num_faces();
  const ia = new draco.DracoInt32Array();
  const idx = new Float64Array(nf * 3);
  for (let f = 0; f < nf; f++) {
    dec.GetFaceFromMesh(mesh, f, ia);
    for (let k = 0; k < 3; k++) idx[f * 3 + k] = ia.GetValue(k);
  }
  for (const o of [fa, ia, mesh, dec]) draco.destroy(o);
  return { pos, idx };
}

const COMP = { 5120: [1, 'getInt8'], 5121: [1, 'getUint8'], 5122: [2, 'getInt16'], 5123: [2, 'getUint16'], 5125: [4, 'getUint32'], 5126: [4, 'getFloat32'] };
const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
function readAccessor(ai) {
  const a = json.accessors[ai];
  const n = NCOMP[a.type], [size, get] = COMP[a.componentType];
  const out = new Float64Array(a.count * n);
  if (a.bufferView === undefined) return out;
  const bv = json.bufferViews[a.bufferView];
  const buf = buffers[bv.buffer];
  const dv = new DataView(buf.buffer, buf.byteOffset + (bv.byteOffset || 0) + (a.byteOffset || 0));
  const stride = bv.byteStride || n * size;
  const norm = a.normalized ? { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }[a.componentType] : 0;
  for (let i = 0; i < a.count; i++)
    for (let k = 0; k < n; k++) {
      let v = dv[get](i * stride + k * size, true);
      if (norm) v = Math.max(v / norm, -1);
      out[i * n + k] = v;
    }
  return out;
}

// ---- 4x4 column-major matrices
const mul = (a, b) => {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
};
function localMatrix(node) {
  if (node.matrix) return node.matrix;
  const [tx, ty, tz] = node.translation || [0, 0, 0];
  const [qx, qy, qz, qw] = node.rotation || [0, 0, 0, 1];
  const [sx, sy, sz] = node.scale || [1, 1, 1];
  return [
    (1 - 2 * (qy * qy + qz * qz)) * sx, 2 * (qx * qy + qz * qw) * sx, 2 * (qx * qz - qy * qw) * sx, 0,
    2 * (qx * qy - qz * qw) * sy, (1 - 2 * (qx * qx + qz * qz)) * sy, 2 * (qy * qz + qx * qw) * sy, 0,
    2 * (qx * qz + qy * qw) * sz, 2 * (qy * qz - qx * qw) * sz, (1 - 2 * (qx * qx + qy * qy)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

const tris = [];
const match = (list, names) => names.some((nm) => nm && list.some((s) => nm.toLowerCase().includes(s)));
function visit(ni, parent, kept) {
  const node = json.nodes[ni];
  const m = mul(parent, localMatrix(node));
  const mesh = node.mesh !== undefined ? json.meshes[node.mesh] : null;
  const names = [node.name, mesh && mesh.name];
  if (skip && match(skip, names)) return;
  const keep = kept || !only || match(only, names);
  if (mesh && keep) {
    for (const p of mesh.primitives) {
      if ((p.mode ?? 4) !== 4) continue;
      const dr = p.extensions && p.extensions.KHR_draco_mesh_compression;
      let pos, idx;
      if (dr) ({ pos, idx } = decodeDraco(dr));
      else {
        pos = readAccessor(p.attributes.POSITION);
        idx = p.indices !== undefined ? readAccessor(p.indices) : Float64Array.from({ length: pos.length / 3 }, (_, i) => i);
      }
      const nv = pos.length / 3;
      const w = new Float64Array(nv * 3);
      for (let v = 0; v < nv; v++) {
        const x = pos[v * 3], y = pos[v * 3 + 1], z = pos[v * 3 + 2];
        for (let r = 0; r < 3; r++) w[v * 3 + r] = m[r] * x + m[4 + r] * y + m[8 + r] * z + m[12 + r];
      }
      for (let t = 0; t + 2 < idx.length; t += 3)
        for (let k = 0; k < 3; k++) { const v = idx[t + k]; tris.push(w[v * 3], w[v * 3 + 1], w[v * 3 + 2]); }
    }
  }
  for (const c of node.children || []) visit(c, m, keep);
}
const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const scene = json.scenes ? json.scenes[json.scene || 0] : { nodes: json.nodes.map((_, i) => i) };
for (const n of scene.nodes) visit(n, I, false);

const nt = tris.length / 9;
const out = Buffer.alloc(84 + nt * 50);
out.write('gltf-to-stl', 0);
out.writeUInt32LE(nt, 80);
for (let t = 0; t < nt; t++) for (let k = 0; k < 9; k++) out.writeFloatLE(tris[t * 9 + k], 84 + t * 50 + 12 + k * 4);
fs.writeFileSync(outPath, out);
const mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
for (let i = 0; i < tris.length; i++) { mn[i % 3] = Math.min(mn[i % 3], tris[i]); mx[i % 3] = Math.max(mx[i % 3], tris[i]); }
console.log(`${nt} triangles, bounds ${mn.map((v, i) => `${v.toFixed(2)}..${mx[i].toFixed(2)}`).join(' × ')} (glTF is y-up)`);
