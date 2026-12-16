// Chunked world storage, greedy-ish face meshing with vertex AO, DDA raycasting.
import * as THREE from 'three';
import { AIR, WATER, GLASS, BLOCKS, DIRT, GRASS, BEDROCK, WOOD, LEAVES, TUFF, isOpaque, isSolid } from './blocks';
import { WORLD_SIZE, WORLD_HEIGHT, WorldGenerator } from './worldgen';
import { ATLAS_COLS, ATLAS_ROWS } from './textures';
import type { TextureSet } from './textures';
import { buryFigure } from './figures';
import type { Burial, Figure } from './figures';

const CHUNK = 16;
const CHUNKS_X = WORLD_SIZE / CHUNK;
const CHUNKS_Z = WORLD_SIZE / CHUNK;

// Water levels: 0 = none, 1..FLOW_MAX = flowing (FLOW_MAX also = falling),
// WATER_SOURCE = source. Sources (lakes, the sea) never dry up. Flowing water
// loses one level per block it spreads sideways and only exists while it is
// fed — by water above it, or by a stronger neighbor that rests on something.
// Cut the feed (plug the source, punch a hole upstream) and the flow recedes.
/** How far water spreads across flat ground from a source or a waterfall landing. Tune here. */
export const FLOW_RANGE = 10;
const FLOW_MAX = FLOW_RANGE;
export const WATER_SOURCE = 255;
/** Saves before finite flow stored sources as 8 and flowing water as 1-7. */
export const WATER_FORMAT = 2;
const LEGACY_WATER_SOURCE = 8;
const WATER_TICK = 0.2; // seconds between water simulation steps
const WATER_BATCH = 160; // max cells processed per tick

/** Visible height (0..1) of a water cell by level. */
function waterHeight(lvl: number): number {
  if (lvl >= FLOW_MAX) return 0.9; // full, flat surface
  if (lvl <= 0) return 0.85; // default water without level info
  return 0.18 + lvl * (0.7 / FLOW_MAX);
}

const H4: [number, number][] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

const NEIGHBORS: [number, number, number][] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

/** A world flattened by the cheat menu: level field of `block` with its surface at y=`height`. */
export interface FlatBase {
  height: number;
  block: number;
}

export interface RayHit {
  x: number; y: number; z: number;       // block coords
  nx: number; ny: number; nz: number;    // face normal
  t?: number;                            // distance along the ray to where it enters the block
}

interface GeomData {
  positions: number[];
  normals: number[];
  uvs: number[];
  colors: number[];
  indices: number[];
}

function newGeom(): GeomData {
  return { positions: [], normals: [], uvs: [], colors: [], indices: [] };
}

export class World {
  data: Uint8Array;
  waterLevel: Uint8Array;
  seed: number;
  chunkMeshes: THREE.Mesh[][][] = []; // per chunk: [solid, glass, water]
  group = new THREE.Group();
  edits = new Map<number, [number, number]>(); // index -> [blockId, waterLevel]
  /** Set when the terrain has been flattened; edits are stored relative to this base. */
  flat: FlatBase | null = null;
  /** Figures known to be buried in this world (from worldgen or the cheat menu). */
  buried: Burial[] = [];
  /** Statue (tuff) blocks destroyed so far, by any means. */
  statueLost = 0;
  /** Called whenever a statue block is destroyed. */
  onStatueLost?: () => void;
  /** Easy mode (cheat): statue blocks can't be changed by anything. */
  statueLocked = false;
  textures: TextureSet;
  materials: { solid: THREE.Material; glass: THREE.Material; water: THREE.Material };
  private queue: number[] = [];
  private waterQueue = new Set<number>();
  private waterTimer = 0;

  constructor(
    seed: number,
    textures: TextureSet,
    savedEdits?: number[][],
    savedFlat: FlatBase | null = null,
    waterFormat = WATER_FORMAT
  ) {
    this.seed = seed;
    this.textures = textures;
    this.data = new Uint8Array(WORLD_SIZE * WORLD_HEIGHT * WORLD_SIZE);
    this.waterLevel = new Uint8Array(WORLD_SIZE * WORLD_HEIGHT * WORLD_SIZE);

    const solid = new THREE.MeshLambertMaterial({
      map: textures.atlas,
      vertexColors: true,
    });
    const glass = new THREE.MeshLambertMaterial({
      map: textures.atlas,
      vertexColors: true,
      transparent: true,
      depthWrite: false,
    });
    const water = new THREE.MeshLambertMaterial({
      map: textures.water,
      vertexColors: true,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.materials = { solid, glass, water };

    if (savedEdits)
      for (const e of savedEdits) {
        // entries are [idx, id] (legacy) or [idx, id, waterLevel]
        let lvl = e.length > 2 ? e[2] : e[1] === WATER ? WATER_SOURCE : 0;
        if (waterFormat < WATER_FORMAT && lvl >= LEGACY_WATER_SOURCE) lvl = WATER_SOURCE;
        this.edits.set(e[0], [e[1], lvl]);
      }

    const gen = new WorldGenerator(seed);
    if (savedFlat) {
      this.flat = savedFlat;
      this.fillFlat();
    } else {
      gen.generate(this);
      if (gen.buried) this.buried.push(gen.buried);
    }
    // apply saved edits
    for (const [k, [id, lvl]] of this.edits) {
      this.data[k] = id;
      this.waterLevel[k] = id === WATER ? lvl : 0;
    }
    // Re-check saved flowing water so floods with no feed (e.g. from older
    // rules, which never drained) recede.
    for (const [k, [id, lvl]] of this.edits) if (id === WATER && lvl !== WATER_SOURCE) this.scheduleWaterIdx(k);

    // build all chunk meshes
    for (let cx = 0; cx < CHUNKS_X; cx++) {
      this.chunkMeshes[cx] = [];
      for (let cz = 0; cz < CHUNKS_Z; cz++) {
        this.buildChunk(cx, cz);
      }
    }
  }

  idx(x: number, y: number, z: number): number {
    return (x * WORLD_SIZE + z) * WORLD_HEIGHT + y;
  }

  inBounds(x: number, y: number, z: number): boolean {
    return x >= 0 && x < WORLD_SIZE && y >= 0 && y < WORLD_HEIGHT && z >= 0 && z < WORLD_SIZE;
  }

  getBlock(x: number, y: number, z: number): number {
    if (!this.inBounds(x, y, z)) return AIR;
    return this.data[this.idx(x, y, z)];
  }

  /** Out of bounds horizontally counts as solid stone to wall the world. */
  getBlockForMesh(x: number, y: number, z: number): number {
    if (y < 0) return 1; // solid
    if (y >= WORLD_HEIGHT) return AIR;
    if (x < 0 || x >= WORLD_SIZE || z < 0 || z >= WORLD_SIZE) return 1; // solid walls
    return this.data[this.idx(x, y, z)];
  }

  setBlockRaw(x: number, y: number, z: number, id: number) {
    if (!this.inBounds(x, y, z)) return;
    this.data[this.idx(x, y, z)] = id;
  }

  getBlockRaw(x: number, y: number, z: number): number {
    return this.getBlock(x, y, z);
  }

  setBlock(x: number, y: number, z: number, id: number, record = true, wlvl = 0) {
    if (!this.inBounds(x, y, z)) return;
    const i = this.idx(x, y, z);
    if (this.data[i] === id && this.waterLevel[i] === (id === WATER ? wlvl : 0)) return;
    if (this.data[i] === TUFF && id !== TUFF) {
      if (this.statueLocked) return;
      this.statueLost++;
      this.onStatueLost?.();
    }
    this.data[i] = id;
    this.waterLevel[i] = id === WATER ? wlvl : 0;
    if (record) {
      // In a flattened world only differences from the level field are kept.
      if (this.flat && id === this.flatBlockAt(y)) this.edits.delete(i);
      else this.edits.set(i, [id, this.waterLevel[i]]);
    }
    // water simulation: re-evaluate this cell and its neighbors
    this.scheduleWaterIdx(i);
    this.scheduleWaterAround(x, y, z);
    const cx = Math.floor(x / CHUNK);
    const cz = Math.floor(z / CHUNK);
    this.queueChunk(cx, cz);
    if (x % CHUNK === 0) this.queueChunk(cx - 1, cz);
    if (x % CHUNK === CHUNK - 1) this.queueChunk(cx + 1, cz);
    if (z % CHUNK === 0) this.queueChunk(cx, cz - 1);
    if (z % CHUNK === CHUNK - 1) this.queueChunk(cx, cz + 1);
  }

  // ---------------- flattened terrain ----------------

  /** Block of the level field at height y: bedrock floor, fill, surface, then air. */
  private flatBlockAt(y: number): number {
    const { height, block } = this.flat!;
    if (y === 0) return BEDROCK;
    if (y < height) return block === GRASS ? DIRT : block;
    if (y === height) return block;
    return AIR;
  }

  private fillFlat() {
    for (let x = 0; x < WORLD_SIZE; x++) {
      for (let z = 0; z < WORLD_SIZE; z++) {
        const base = (x * WORLD_SIZE + z) * WORLD_HEIGHT;
        for (let y = 0; y < WORLD_HEIGHT; y++) {
          this.data[base + y] = this.flatBlockAt(y);
          this.waterLevel[base + y] = 0;
        }
      }
    }
  }

  /** y of the topmost ground block of a column (trees, water and glass don't count), 0 if none. */
  groundAt(x: number, z: number): number {
    if (x < 0 || z < 0 || x >= WORLD_SIZE || z >= WORLD_SIZE) return 0;
    const base = (x * WORLD_SIZE + z) * WORLD_HEIGHT;
    for (let y = WORLD_HEIGHT - 1; y > 0; y--) {
      const id = this.data[base + y];
      if (id !== AIR && id !== WATER && id !== WOOD && id !== LEAVES && BLOCKS[id]?.opaque) return y;
    }
    return 0;
  }

  /**
   * Write a figure into the world as recorded edits (so it is saved) in one
   * pass: affected chunks are rebuilt now instead of block by block.
   */
  buryFigure(f: Figure, b: Burial): number {
    const chunks = new Set<number>();
    const n = buryFigure(f, b, (x, y, z, id) => {
      if (!this.inBounds(x, y, z) || y === 0) return;
      const i = this.idx(x, y, z);
      if (this.data[i] === WATER) this.scheduleWaterAround(x, y, z);
      this.data[i] = id;
      this.waterLevel[i] = 0;
      if (this.flat && id === this.flatBlockAt(y)) this.edits.delete(i);
      else this.edits.set(i, [id, 0]);
      const cx = Math.floor(x / CHUNK), cz = Math.floor(z / CHUNK);
      for (const [ox, oz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]])
        if (cx + ox >= 0 && cx + ox < CHUNKS_X && cz + oz >= 0 && cz + oz < CHUNKS_Z) chunks.add((cx + ox) * CHUNKS_Z + cz + oz);
    });
    for (const key of chunks) this.buildChunk(Math.floor(key / CHUNKS_Z), key % CHUNKS_Z);
    this.queue = this.queue.filter((k) => !chunks.has(k));
    b.blocks = n;
    this.buried.push(b);
    return n;
  }

  /** Replace every hill, tree, lake and cave with a level field. Erases all edits. */
  applyFlat(height: number, block: number) {
    this.flat = { height, block };
    this.buried = [];
    this.statueLost = 0;
    this.fillFlat();
    this.edits.clear();
    this.waterQueue.clear();
    this.queue.length = 0;
    for (let cx = 0; cx < CHUNKS_X; cx++) for (let cz = 0; cz < CHUNKS_Z; cz++) this.buildChunk(cx, cz);
  }

  private queueChunk(cx: number, cz: number) {
    if (cx < 0 || cx >= CHUNKS_X || cz < 0 || cz >= CHUNKS_Z) return;
    const key = cx * CHUNKS_Z + cz;
    if (!this.queue.includes(key)) this.queue.push(key);
  }

  /** Process queued chunk rebuilds + water simulation (call each frame). */
  update(dt = 0) {
    let n = 0;
    while (this.queue.length && n < 4) {
      const key = this.queue.shift()!;
      this.buildChunk(Math.floor(key / CHUNKS_Z), key % CHUNKS_Z);
      n++;
    }
    this.waterTimer += dt;
    if (this.waterTimer >= WATER_TICK) {
      this.waterTimer = 0;
      this.tickWater();
    }
  }

  // ---------------- water simulation ----------------

  scheduleWater(x: number, y: number, z: number) {
    if (!this.inBounds(x, y, z)) return;
    this.waterQueue.add(this.idx(x, y, z));
  }

  /**
   * Re-evaluate water that a change at (x,y,z) can affect: its six neighbors,
   * plus the side neighbors of the cell above — whether that cell rests on
   * something (and so feeds them) depends on this one.
   */
  private scheduleWaterAround(x: number, y: number, z: number) {
    for (const [dx, dy, dz] of NEIGHBORS) this.scheduleWater(x + dx, y + dy, z + dz);
    for (const [dx, dz] of H4) this.scheduleWater(x + dx, y + 1, z + dz);
  }

  private scheduleWaterIdx(i: number) {
    this.waterQueue.add(i);
  }

  getWaterLevel(x: number, y: number, z: number): number {
    if (!this.inBounds(x, y, z)) return 0;
    return this.waterLevel[this.idx(x, y, z)];
  }

  /** Used by worldgen to mark lake water as permanent source blocks. */
  setWaterSourceRaw(x: number, y: number, z: number) {
    if (!this.inBounds(x, y, z)) return;
    this.waterLevel[this.idx(x, y, z)] = WATER_SOURCE;
  }

  private decode(i: number): [number, number, number] {
    const plane = WORLD_SIZE * WORLD_HEIGHT;
    const x = Math.floor(i / plane);
    const rem = i - x * plane;
    const z = Math.floor(rem / WORLD_HEIGHT);
    const y = rem - z * WORLD_HEIGHT;
    return [x, y, z];
  }

  private tickWater() {
    if (this.waterQueue.size === 0) return;
    const batch = Array.from(this.waterQueue);
    this.waterQueue.clear();
    for (let i = 0; i < batch.length; i++) {
      if (i >= WATER_BATCH) {
        this.waterQueue.add(batch[i]); // defer overflow to next tick
        continue;
      }
      const idx = batch[i];
      if (this.data[idx] !== WATER) continue;
      const [x, y, z] = this.decode(idx);
      this.processWaterCell(x, y, z, idx);
    }
  }

  /** Feeding strength of a water cell: a source feeds its neighbors at FLOW_MAX. */
  private strength(lvl: number): number {
    return lvl === WATER_SOURCE ? FLOW_MAX + 1 : lvl;
  }

  /**
   * Whether water here can spread sideways (and so feed its neighbors): it
   * must rest on solid ground or on source water (a lake surface). Water over
   * a hole or on top of a falling column pours down instead.
   */
  private restsOnSomething(x: number, y: number, z: number): boolean {
    const below = this.getBlock(x, y - 1, z);
    if (isSolid(below)) return true;
    return below === WATER && this.getWaterLevel(x, y - 1, z) === WATER_SOURCE;
  }

  private processWaterCell(x: number, y: number, z: number, idx: number) {
    const lvl = this.waterLevel[idx];
    const isSource = lvl === WATER_SOURCE;

    // Flowing water holds what its feeders give it: full when water pours in
    // from above, else one less than its strongest resting neighbor. With no
    // feeder it dries up; levels only ever drop away from the feed, so a cut-
    // off flow can't sustain itself and recedes block by block.
    if (!isSource) {
      let want = 0;
      if (this.getBlock(x, y + 1, z) === WATER) want = FLOW_MAX;
      else
        for (const [dx, dz] of H4) {
          const nx = x + dx, nz = z + dz;
          if (this.getBlock(nx, y, nz) !== WATER || !this.restsOnSomething(nx, y, nz)) continue;
          want = Math.max(want, this.strength(this.getWaterLevel(nx, y, nz)) - 1);
        }
      if (want <= 0) {
        this.setBlock(x, y, z, AIR); // reschedules neighbors automatically
        return;
      }
      if (want !== lvl) {
        this.setBlock(x, y, z, WATER, true, want); // reschedules this cell and neighbors
        return;
      }
    }

    // Flow down: a column of falling water. Water over a hole doesn't spread.
    if (this.getBlock(x, y - 1, z) === AIR) {
      this.setBlock(x, y - 1, z, WATER, true, FLOW_MAX);
      return;
    }

    // Spread sideways into air, one level weaker per block.
    if (!this.restsOnSomething(x, y, z)) return;
    const out = this.strength(lvl) - 1;
    if (out <= 0) return;
    for (const [dx, dz] of H4) {
      if (this.getBlock(x + dx, y, z + dz) === AIR) this.setBlock(x + dx, y, z + dz, WATER, true, out);
    }
  }

  private buildChunk(cx: number, cz: number) {
    // dispose old
    const old = this.chunkMeshes[cx][cz];
    if (old) {
      for (const m of old) {
        this.group.remove(m);
        m.geometry.dispose();
      }
    }

    const geoms = { solid: newGeom(), glass: newGeom(), water: newGeom() };
    const x0 = cx * CHUNK, z0 = cz * CHUNK;

    for (let x = x0; x < x0 + CHUNK; x++) {
      for (let z = z0; z < z0 + CHUNK; z++) {
        for (let y = 0; y < WORLD_HEIGHT; y++) {
          const id = this.data[this.idx(x, y, z)];
          if (id === AIR) continue;
          const def = BLOCKS[id];
          if (!def) continue;
          const isWater = !!def.isWater;
          const isGlass = id === GLASS;
          const g = isWater ? geoms.water : isGlass ? geoms.glass : geoms.solid;
          this.addBlockFaces(g, x, y, z, id, def.tiles, isWater);
        }
      }
    }

    const meshes: THREE.Mesh[] = [];
    const mats: [THREE.Material, GeomData][] = [
      [this.materials.solid, geoms.solid],
      [this.materials.glass, geoms.glass],
      [this.materials.water, geoms.water],
    ];
    for (const [mat, g] of mats) {
      if (g.indices.length === 0) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(g.positions, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(g.normals, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(g.uvs, 2));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(g.colors, 3));
      geo.setIndex(g.indices);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = true;
      geo.computeBoundingSphere();
      this.group.add(mesh);
      meshes.push(mesh);
    }
    this.chunkMeshes[cx][cz] = meshes;
  }

  // Face definitions: [normal, 4 corner offsets, uv tile selector (0=top,1=side,2=bottom), shade]
  private static FACES = [
    { n: [0, 1, 0], verts: [[0, 1, 0], [0, 1, 1], [1, 1, 1], [1, 1, 0]], sel: 0, shade: 1.0 },   // top
    { n: [0, -1, 0], verts: [[0, 0, 0], [1, 0, 0], [1, 0, 1], [0, 0, 1]], sel: 2, shade: 0.55 },  // bottom
    { n: [1, 0, 0], verts: [[1, 0, 0], [1, 1, 0], [1, 1, 1], [1, 0, 1]], sel: 1, shade: 0.8 },    // +x
    { n: [-1, 0, 0], verts: [[0, 0, 1], [0, 1, 1], [0, 1, 0], [0, 0, 0]], sel: 1, shade: 0.8 },   // -x
    { n: [0, 0, 1], verts: [[1, 0, 1], [1, 1, 1], [0, 1, 1], [0, 0, 1]], sel: 1, shade: 0.7 },     // +z
    { n: [0, 0, -1], verts: [[0, 0, 0], [0, 1, 0], [1, 1, 0], [1, 0, 0]], sel: 1, shade: 0.7 },    // -z
  ];

  private addBlockFaces(g: GeomData, x: number, y: number, z: number, id: number, tiles: [number, number, number], isWater: boolean) {
    // Water surface height depends on flow level; full height when water sits
    // directly above (no gap under the block above).
    let hTop = 1;
    if (isWater) {
      const aboveWater = this.getBlockForMesh(x, y + 1, z) === WATER;
      hTop = aboveWater ? 1 : waterHeight(this.getWaterLevel(x, y, z));
    }

    for (const f of World.FACES) {
      const nx = x + f.n[0], ny = y + f.n[1], nz = z + f.n[2];
      const nId = this.getBlockForMesh(nx, ny, nz);
      if (nId === id) continue; // same type: skip (water-water, glass-glass)
      if (isOpaque(nId)) continue; // hidden face

      const tile = tiles[f.sel];
      const uv = tileUV(tile);
      const base = g.positions.length / 3;

      // AO per vertex
      const shades: number[] = [];
      for (let vi = 0; vi < 4; vi++) {
        const ao = isWater ? 1 : this.vertexAO(x, y, z, f, vi);
        shades.push(f.shade * ao);
      }

      for (let vi = 0; vi < 4; vi++) {
        const v = f.verts[vi];
        const vy = y + (v[1] === 1 ? hTop : 0);
        g.positions.push(x + v[0], vy, z + v[2]);
        g.normals.push(f.n[0], f.n[1], f.n[2]);
        // UVs: map quad corners to tile
        const uvIdx = UV_MAP[vi];
        g.uvs.push(uv[uvIdx * 2], uv[uvIdx * 2 + 1]);
        const s = shades[vi];
        g.colors.push(s, s, s);
      }
      g.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }

  /** Classic voxel AO: check two sides + corner adjacent to each face vertex. */
  private vertexAO(x: number, y: number, z: number, f: (typeof World.FACES)[number], vi: number): number {
    const n = f.n;
    const v = f.verts[vi];
    // direction from block center to vertex corner (in -1..1)
    const dx = v[0] * 2 - 1;
    const dy = v[1] * 2 - 1;
    const dz = v[2] * 2 - 1;

    let side1 = false, side2 = false, corner = false;
    if (n[1] !== 0) { // top/bottom face: neighbors in xz plane
      const oy = y + n[1];
      side1 = isOpaque(this.getBlockForMesh(x + dx, oy, z));
      side2 = isOpaque(this.getBlockForMesh(x, oy, z + dz));
      corner = isOpaque(this.getBlockForMesh(x + dx, oy, z + dz));
    } else if (n[0] !== 0) {
      const ox = x + n[0];
      side1 = isOpaque(this.getBlockForMesh(ox, y, z + dz));
      side2 = isOpaque(this.getBlockForMesh(ox, y + dy, z));
      corner = isOpaque(this.getBlockForMesh(ox, y + dy, z + dz));
    } else {
      const oz = z + n[2];
      side1 = isOpaque(this.getBlockForMesh(x, y + dy, oz));
      side2 = isOpaque(this.getBlockForMesh(x + dx, y, oz));
      corner = isOpaque(this.getBlockForMesh(x + dx, y + dy, oz));
    }

    if (side1 && side2) return 0.55;
    const occ = (side1 ? 1 : 0) + (side2 ? 1 : 0) + (corner ? 1 : 0);
    return [1.0, 0.82, 0.68, 0.55][occ];
  }

  /** Voxel DDA raycast. Returns hit block + face normal. */
  raycast(origin: THREE.Vector3, dir: THREE.Vector3, maxDist: number): RayHit | null {
    return this.raycastAll(origin, dir, maxDist, 1)[0] ?? null;
  }

  /** Voxel DDA walk collecting every solid block along the ray (up to `limit`), nearest first. */
  raycastAll(origin: THREE.Vector3, dir: THREE.Vector3, maxDist: number, limit = Infinity): RayHit[] {
    const hits: RayHit[] = [];
    let x = Math.floor(origin.x), y = Math.floor(origin.y), z = Math.floor(origin.z);
    const stepX = Math.sign(dir.x), stepY = Math.sign(dir.y), stepZ = Math.sign(dir.z);
    const tDeltaX = stepX !== 0 ? Math.abs(1 / dir.x) : Infinity;
    const tDeltaY = stepY !== 0 ? Math.abs(1 / dir.y) : Infinity;
    const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dir.z) : Infinity;
    let tMaxX = stepX > 0 ? (x + 1 - origin.x) * tDeltaX : stepX < 0 ? (origin.x - x) * tDeltaX : Infinity;
    let tMaxY = stepY > 0 ? (y + 1 - origin.y) * tDeltaY : stepY < 0 ? (origin.y - y) * tDeltaY : Infinity;
    let tMaxZ = stepZ > 0 ? (z + 1 - origin.z) * tDeltaZ : stepZ < 0 ? (origin.z - z) * tDeltaZ : Infinity;
    let nx = 0, ny = 0, nz = 0;
    let t = 0;

    while (t <= maxDist) {
      const id = this.getBlock(x, y, z);
      if (id !== AIR && id !== WATER) {
        hits.push({ x, y, z, nx, ny, nz, t });
        if (hits.length >= limit) return hits;
      }
      if (tMaxX < tMaxY && tMaxX < tMaxZ) {
        x += stepX; t = tMaxX; tMaxX += tDeltaX; nx = -stepX; ny = 0; nz = 0;
      } else if (tMaxY < tMaxZ) {
        y += stepY; t = tMaxY; tMaxY += tDeltaY; nx = 0; ny = -stepY; nz = 0;
      } else {
        z += stepZ; t = tMaxZ; tMaxZ += tDeltaZ; nx = 0; ny = 0; nz = -stepZ;
      }
      if (y < -1 || y > WORLD_HEIGHT + 2) break;
    }
    return hits;
  }

  serializeEdits(): number[][] {
    return Array.from(this.edits.entries()).map(([k, [id, lvl]]) => [k, id, lvl]);
  }
}

// UV corner order matching face vertex order: [v0,v1,v2,v3] -> uv corners
// Face verts are wound CCW seen from outside; map to (u,v) tile corners.
const UV_MAP = [0, 1, 2, 3];

function tileUV(tile: number): number[] {
  const cols = ATLAS_COLS, rows = ATLAS_ROWS;
  const eps = 0.02 / 16; // small inset to avoid bleeding
  const u0 = (tile % cols) / cols + eps;
  const v1 = 1 - Math.floor(tile / cols) / rows - eps;
  const v0 = v1 - 1 / rows + 2 * eps;
  const u1 = u0 + 1 / cols - 2 * eps;
  // corners: [u0,v0, u0,v1, u1,v1, u1,v0]
  return [u0, v0, u0, v1, u1, v1, u1, v0];
}
