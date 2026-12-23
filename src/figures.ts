// Buried figures: solid voxel sculptures hidden under the terrain.
//
// A Figure is a dense voxel grid (block id per cell, 0 = empty). Figures are
// solid — no internal cavities — so digging into one only ever reveals more of
// the same stone, and every block is an ordinary block: break it, blast it with
// TNT or vaporize it with the laser.
//
// Pipeline:  STL mesh (glTF via tools/gltf-to-stl.mjs)  →  tools/stl-to-figure.mjs (offline: voxelize, fill
// pockets, bake to a bitmask in src/models/)  →  loadFigure() resamples it to
// the wanted size  →  turn() faces it some way, always upright  →
// planBurial() finds a spot where the ground covers all of it  →
// buryFigure() writes it into the world.

export interface Figure {
  name: string;
  sx: number;
  sy: number;
  sz: number;
  /** block id per cell, index = (x * sz + z) * sy + y; 0 = empty */
  cells: Uint8Array;
}

export function figureIndex(f: Figure, x: number, y: number, z: number): number {
  return (x * f.sz + z) * f.sy + y;
}

export function figureCount(f: Figure): number {
  let n = 0;
  for (let i = 0; i < f.cells.length; i++) if (f.cells[i]) n++;
  return n;
}

/** Crop empty margins. */
export function trim(f: Figure): Figure {
  let x0 = f.sx, y0 = f.sy, z0 = f.sz, x1 = -1, y1 = -1, z1 = -1;
  for (let x = 0; x < f.sx; x++)
    for (let z = 0; z < f.sz; z++)
      for (let y = 0; y < f.sy; y++)
        if (f.cells[figureIndex(f, x, y, z)]) {
          x0 = Math.min(x0, x); x1 = Math.max(x1, x);
          y0 = Math.min(y0, y); y1 = Math.max(y1, y);
          z0 = Math.min(z0, z); z1 = Math.max(z1, z);
        }
  if (x1 < 0) return { ...f, sx: 0, sy: 0, sz: 0, cells: new Uint8Array(0) };
  const out: Figure = { name: f.name, sx: x1 - x0 + 1, sy: y1 - y0 + 1, sz: z1 - z0 + 1, cells: new Uint8Array(0) };
  out.cells = new Uint8Array(out.sx * out.sy * out.sz);
  for (let x = 0; x < out.sx; x++)
    for (let z = 0; z < out.sz; z++)
      for (let y = 0; y < out.sy; y++)
        out.cells[figureIndex(out, x, y, z)] = f.cells[figureIndex(f, x + x0, y + y0, z + z0)];
  return out;
}

/**
 * Make the figure solid: any empty cell not connected to the outside of the
 * bounding box (an enclosed pocket) is filled with the most common block.
 */
export function fillCavities(f: Figure): Figure {
  const { sx, sy, sz, cells } = f;
  if (!cells.length) return f;
  const outside = new Uint8Array(cells.length);
  const stack: number[] = [];
  const push = (x: number, y: number, z: number) => {
    if (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz) return;
    const i = (x * sz + z) * sy + y;
    if (cells[i] || outside[i]) return;
    outside[i] = 1;
    stack.push(i);
  };
  for (let x = 0; x < sx; x++)
    for (let z = 0; z < sz; z++)
      for (let y = 0; y < sy; y++)
        if (x === 0 || y === 0 || z === 0 || x === sx - 1 || y === sy - 1 || z === sz - 1) push(x, y, z);
  while (stack.length) {
    const i = stack.pop()!;
    const y = i % sy;
    const xz = (i - y) / sy;
    const z = xz % sz;
    const x = (xz - z) / sz;
    push(x + 1, y, z); push(x - 1, y, z);
    push(x, y + 1, z); push(x, y - 1, z);
    push(x, y, z + 1); push(x, y, z - 1);
  }
  const counts = new Map<number, number>();
  for (const id of cells) if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
  let main = 0, best = -1;
  for (const [id, n] of counts) if (n > best) { best = n; main = id; }
  const out = new Uint8Array(cells);
  for (let i = 0; i < out.length; i++) if (!out[i] && !outside[i]) out[i] = main;
  return { ...f, cells: out };
}

/** Rotate a figure by quarter turns about the vertical axis (it stays upright). */
export function turn(f: Figure, turns: number): Figure {
  let g = f;
  for (let t = 0; t < (((turns % 4) + 4) % 4); t++) {
    // (x, z) -> (sz-1-z, x)
    const out: Figure = { name: g.name, sx: g.sz, sy: g.sy, sz: g.sx, cells: new Uint8Array(g.cells.length) };
    for (let x = 0; x < g.sx; x++)
      for (let z = 0; z < g.sz; z++)
        for (let y = 0; y < g.sy; y++)
          out.cells[figureIndex(out, g.sz - 1 - z, y, x)] = g.cells[figureIndex(g, x, y, z)];
    g = out;
  }
  return g;
}

/** A baked figure: base64 bitmask over (x * sz + z) * sy + y, from tools/stl-to-figure.mjs. */
export interface BakedFigure {
  name: string;
  sx: number;
  sy: number;
  sz: number;
  bits: string;
}

/**
 * Decode a baked figure and resample it to `height` blocks tall, every solid
 * cell made of block `id`. Each target block covers a k×k×k box of source
 * voxels (k = source voxels per block, the same on every axis), centered on
 * the source grid, and is solid when at least half of that box's volume is.
 * Partial voxels count by their overlap, so the result is mirror symmetric
 * whenever the source is: no floor()-cut bins favoring one side. Thin parts
 * that fell below half and left pieces floating are joined back on (see
 * joinPieces), and enclosed pockets are filled so it stays solid.
 */
export function loadFigure(baked: BakedFigure, height: number, id: number): Figure {
  const bin = atob(baked.bits);
  const src = (x: number, y: number, z: number) => (bin.charCodeAt(((x * baked.sz + z) * baked.sy + y) >> 3) >> (((x * baked.sz + z) * baked.sy + y) & 7)) & 1;
  const k = baked.sy / height;
  // per axis: for each target cell, the source cells it overlaps and by how much
  const axis = (max: number) => {
    const n = Math.max(1, Math.round(max / k));
    const spans: [number, number][][] = [];
    for (let t = 0; t < n; t++) {
      const lo = max / 2 + (t - n / 2) * k, hi = lo + k;
      const span: [number, number][] = [];
      for (let i = Math.max(0, Math.floor(lo)); i < Math.min(max, Math.ceil(hi)); i++) {
        const w = Math.min(hi, i + 1) - Math.max(lo, i);
        if (w > 1e-9) span.push([i, w]);
      }
      spans.push(span);
    }
    return { n, spans };
  };
  const X = axis(baked.sx), Y = axis(baked.sy), Z = axis(baked.sz);
  const sx = X.n, sy = Y.n, sz = Z.n;
  const cells = new Uint8Array(sx * sy * sz);
  const cover = new Float32Array(sx * sy * sz); // share of each block's box that is solid
  const half = (k * k * k) / 2 - 1e-6; // tolerance: mirrored cells sum in a different order
  for (let x = 0; x < sx; x++)
    for (let z = 0; z < sz; z++)
      for (let y = 0; y < sy; y++) {
        let on = 0;
        for (const [a, wa] of X.spans[x])
          for (const [c, wc] of Z.spans[z])
            for (const [b, wb] of Y.spans[y]) if (src(a, b, c)) on += wa * wb * wc;
        cover[(x * sz + z) * sy + y] = on / (k * k * k);
        if (on >= half) cells[(x * sz + z) * sy + y] = id;
      }
  const f = { name: baked.name, sx, sy, sz, cells };
  joinPieces(f, cover, id);
  return fillCavities(trim(f));
}

/**
 * Join every loose piece of `f` to its biggest piece, in place, so the figure
 * is one connected lump (face to face) and a thin leg or stem doesn't leave a
 * floating hoof or flower head behind. Pieces are joined one at a time,
 * nearest first, along the path that costs least, where stepping onto an
 * empty block costs more the less of it the source model covered (`cover`,
 * 0..1). Bridges therefore follow the thin part that was lost, and only cross
 * plain air when nothing better exists.
 */
export function joinPieces(f: Figure, cover: Float32Array, id: number): number {
  const { sx, sy, sz, cells } = f;
  const n = cells.length;
  // label pieces
  const piece = new Int32Array(n).fill(-1);
  const sizes: number[] = [];
  const stack: number[] = [];
  const neighbors = (i: number, visit: (j: number) => void) => {
    const y = i % sy, xz = (i - y) / sy, z = xz % sz, x = (xz - z) / sz;
    if (x > 0) visit(i - sz * sy);
    if (x < sx - 1) visit(i + sz * sy);
    if (z > 0) visit(i - sy);
    if (z < sz - 1) visit(i + sy);
    if (y > 0) visit(i - 1);
    if (y < sy - 1) visit(i + 1);
  };
  for (let i = 0; i < n; i++) {
    if (!cells[i] || piece[i] >= 0) continue;
    const p = sizes.length;
    let count = 0;
    piece[i] = p;
    stack.push(i);
    while (stack.length) {
      const j = stack.pop()!;
      count++;
      neighbors(j, (q) => {
        if (cells[q] && piece[q] < 0) { piece[q] = p; stack.push(q); }
      });
    }
    sizes.push(count);
  }
  if (sizes.length < 2) return 0;

  // grow outward from the joined set (Dijkstra); each time the search reaches
  // a loose piece, lay its path and add the piece to the set as fresh sources
  const joined = new Uint8Array(n);
  const dist = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  const heap = new MinHeap();
  const addPiece = (p: number) => {
    for (let i = 0; i < n; i++) if (piece[i] === p) { joined[i] = 1; dist[i] = 0; heap.push(0, i); }
  };
  addPiece(sizes.indexOf(Math.max(...sizes)));
  let left = sizes.length - 1, added = 0;
  while (left > 0 && heap.size) {
    const [d, i] = heap.pop();
    if (d > dist[i]) continue;
    if (cells[i] && !joined[i]) {
      for (let j = prev[i]; j >= 0 && !joined[j]; j = prev[j]) {
        if (!cells[j]) { cells[j] = id; added++; }
        joined[j] = 1;
        dist[j] = 0;
        heap.push(0, j);
      }
      addPiece(piece[i]);
      left--;
      continue;
    }
    neighbors(i, (j) => {
      if (joined[j]) return;
      const step = cells[j] ? 0 : 1.05 - cover[j] + (cover[j] === 0 ? 2 : 0);
      if (d + step < dist[j]) { dist[j] = d + step; prev[j] = i; heap.push(dist[j], j); }
    });
  }
  return added;
}

/** Binary min-heap of [priority, value] pairs. */
class MinHeap {
  private a: [number, number][] = [];
  get size(): number {
    return this.a.length;
  }
  push(pri: number, val: number): void {
    const a = this.a;
    a.push([pri, val]);
    for (let i = a.length - 1; i > 0; ) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): [number, number] {
    const a = this.a;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

// ------------------------------------------------------------ burial ----

export interface Burial {
  name: string;
  /** world position of the figure's min corner */
  x: number;
  y: number;
  z: number;
  sx: number;
  sy: number;
  sz: number;
  /** blocks of ground left above the figure's highest point */
  cover: number;
  /** horizontal direction the figure faces, as [dx, dz] (set by whoever buries it) */
  facing?: [number, number];
  /** how many blocks the figure was buried with */
  blocks?: number;
}

/** Direction a +z-facing figure faces after `turn(f, turns)`. */
export function facingAfter(turns: number): [number, number] {
  const t = ((turns % 4) + 4) % 4;
  return ([[0, 1], [-1, 0], [0, -1], [1, 0]] as [number, number][])[t];
}

/**
 * Find where to put `f` under ground. `surface(x, z)` is the y of the topmost
 * ground block of a column. At each candidate the figure is sunk until its top
 * is `cover` blocks below the ground over its footprint (each column checked
 * against the figure's own height there, so its head can sit under a hilltop
 * while its shoulders sit under lower slopes). Among the spots where it fits above the bedrock
 * floor (y ≥ 1) and `accept` allows every footprint column, the flattest wins.
 */
export function planBurial(
  f: Figure,
  surface: (x: number, z: number) => number,
  worldSize: number,
  opts: {
    cover?: number;
    margin?: number;
    candidates?: [number, number][];
    accept?: (x: number, z: number) => boolean;
  } = {},
): Burial | null {
  const cover = opts.cover ?? 4;
  const margin = opts.margin ?? 2;
  const top = topProfile(f);
  const cands: [number, number][] = opts.candidates ?? [];
  if (!opts.candidates)
    for (let x = margin; x + f.sx <= worldSize - margin; x += 3)
      for (let z = margin; z + f.sz <= worldSize - margin; z += 3) cands.push([x, z]);
  let best: Burial | null = null;
  let bestScore = -Infinity;
  for (const [cx, cz] of cands) {
    const x = Math.max(margin, Math.min(worldSize - margin - f.sx, cx));
    const z = Math.max(margin, Math.min(worldSize - margin - f.sz, cz));
    let baseY = Infinity, lo = Infinity, hi = -Infinity, ok = true;
    for (let fx = 0; fx < f.sx && ok; fx++)
      for (let fz = 0; fz < f.sz; fz++) {
        const t = top[fx * f.sz + fz];
        if (t < 0) continue;
        if (opts.accept && !opts.accept(x + fx, z + fz)) { ok = false; break; }
        const s = surface(x + fx, z + fz);
        lo = Math.min(lo, s);
        hi = Math.max(hi, s);
        baseY = Math.min(baseY, s - cover - t);
      }
    if (!ok || !Number.isFinite(baseY) || baseY < 1) continue;
    const score = -(hi - lo);
    if (score > bestScore) {
      bestScore = score;
      best = { name: f.name, x, y: baseY, z, sx: f.sx, sy: f.sy, sz: f.sz, cover };
    }
  }
  return best;
}

/** Highest filled y per (x,z) column of the figure, -1 for empty columns. */
function topProfile(f: Figure): Int16Array {
  const top = new Int16Array(f.sx * f.sz).fill(-1);
  for (let x = 0; x < f.sx; x++)
    for (let z = 0; z < f.sz; z++)
      for (let y = f.sy - 1; y >= 0; y--)
        if (f.cells[figureIndex(f, x, y, z)]) { top[x * f.sz + z] = y; break; }
  return top;
}

/** Write the figure's solid cells into the world at burial `b`. */
export function buryFigure(
  f: Figure,
  b: { x: number; y: number; z: number },
  set: (x: number, y: number, z: number, id: number) => void,
): number {
  let n = 0;
  for (let x = 0; x < f.sx; x++)
    for (let z = 0; z < f.sz; z++)
      for (let y = 0; y < f.sy; y++) {
        const id = f.cells[figureIndex(f, x, y, z)];
        if (id) { set(b.x + x, b.y + y, b.z + z, id); n++; }
      }
  return n;
}
