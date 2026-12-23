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

// Water levels: 0 = none, 1-7 = flowing (7 also = falling), 8 = source.
// Sources never dry up (until something fills their cell). Flowing water
// spreads level and unbounded, but only while it is connected (through
// water) to a source: cut the connection and the cut-off body drains away,
// top layer first.
export const WATER_SOURCE = 8;
const WATER_TICK = 0.2; // seconds between water simulation steps
const WATER_BATCH = 160; // max cells processed per tick
const DRAIN_STEP = 2; // water level lost per tick by a draining top layer
const DRAIN_BATCH = 4000; // max draining cells updated per tick
const DRAIN_MIN = 200; // keep lowering further layers until this many cells changed (columns drain fast)

/** Visible height (0..1) of a water cell by level. */
function waterHeight(lvl: number): number {
  if (lvl >= 7) return 0.9; // full, flat surface
  if (lvl <= 0) return 0.85; // legacy/default water without level info
  return 0.18 + lvl * 0.1;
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
  /** Name of the figure this world's seed buries (kept in saves). */
  figureName = 'Moai';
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
  /** Cells whose removal (or loss of source status) may have cut flowing water off from its sources. */
  private connCheck = new Set<number>();
  /** Flowing water cut off from every source, draining: y -> cell indices. */
  private drainLayers = new Map<number, Set<number>>();
  private draining = new Set<number>();
  private visit!: Uint32Array; // BFS visit stamps
  /** 1 = falling water: poured down from above and not yet landed. It never spreads sideways. */
  private falling!: Uint8Array;
  private visitGen = 0;
  private waterTimer = 0;

  constructor(seed: number, textures: TextureSet, savedEdits?: number[][], savedFlat: FlatBase | null = null, figureName?: string) {
    this.seed = seed;
    this.textures = textures;
    this.data = new Uint8Array(WORLD_SIZE * WORLD_HEIGHT * WORLD_SIZE);
    this.waterLevel = new Uint8Array(WORLD_SIZE * WORLD_HEIGHT * WORLD_SIZE);
    this.visit = new Uint32Array(WORLD_SIZE * WORLD_HEIGHT * WORLD_SIZE);
    this.falling = new Uint8Array(WORLD_SIZE * WORLD_HEIGHT * WORLD_SIZE);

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
        this.edits.set(e[0], [e[1], e.length > 2 ? e[2] : e[1] === WATER ? WATER_SOURCE : 0]);
      }

    const gen = new WorldGenerator(seed, figureName);
    this.figureName = gen.figure.name;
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

    // Saved flowing water that no longer connects to a source (e.g. a cave
    // flood whose source was plugged under older rules) drains.
    const flowing: number[] = [];
    for (const [k, [id, lvl]] of this.edits) if (id === WATER && lvl !== WATER_SOURCE) flowing.push(k);
    this.drainDisconnected(flowing);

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
    // Losing water here — or a source turning into something else — can cut
    // flowing water off from its sources (draining cells don't count).
    const wasWater = this.data[i] === WATER;
    if (
      wasWater &&
      !this.draining.has(i) &&
      (id !== WATER || (this.waterLevel[i] === WATER_SOURCE && wlvl !== WATER_SOURCE))
    )
      this.connCheck.add(i);
    this.data[i] = id;
    this.waterLevel[i] = id === WATER ? wlvl : 0;
    this.falling[i] = 0;
    if (record) {
      // In a flattened world only differences from the level field are kept.
      if (this.flat && id === this.flatBlockAt(y)) this.edits.delete(i);
      else this.edits.set(i, [id, this.waterLevel[i]]);
    }
    // water simulation: re-evaluate this cell and its neighbors
    this.scheduleWaterIdx(i);
    for (const [dx, dy, dz] of NEIGHBORS) this.scheduleWater(x + dx, y + dy, z + dz);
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
      if (this.data[i] === WATER) {
        for (const [dx, dy, dz] of NEIGHBORS) this.scheduleWater(x + dx, y + dy, z + dz);
        this.connCheck.add(i);
      }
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
    this.connCheck.clear();
    this.drainLayers.clear();
    this.draining.clear();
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

  // Only water cells are queued: the flow step ignores anything else, and a
  // cell that turns into water later is queued then by setBlock. This keeps
  // big edits (TNT, the laser, mass deletes) from flooding the queue with
  // dry cells that would use up the per-tick budget.
  scheduleWater(x: number, y: number, z: number) {
    if (!this.inBounds(x, y, z)) return;
    this.scheduleWaterIdx(this.idx(x, y, z));
  }

  private scheduleWaterIdx(i: number) {
    if (this.data[i] === WATER) this.waterQueue.add(i);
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
    this.tickFlow();
    if (this.connCheck.size) {
      const seeds: number[] = [];
      for (const i of this.connCheck) {
        seeds.push(i); // a source that became flowing water
        const [x, y, z] = this.decode(i);
        for (const [dx, dy, dz] of NEIGHBORS) {
          if (this.inBounds(x + dx, y + dy, z + dz)) seeds.push(this.idx(x + dx, y + dy, z + dz));
        }
      }
      this.connCheck.clear();
      this.drainDisconnected(seeds);
    }
    this.tickDrain();
  }

  /**
   * Flood-fill flowing water from each seed (6-connected). A body that
   * reaches no source is cut off and starts draining. Each body is walked
   * once per call, however many seeds touch it.
   */
  private drainDisconnected(seeds: Iterable<number>) {
    const plane = WORLD_SIZE * WORLD_HEIGHT;
    if (++this.visitGen === 0xffffffff) {
      this.visit.fill(0);
      this.visitGen = 1;
    }
    const gen = this.visitGen;
    const isFlowing = (i: number) =>
      this.data[i] === WATER && this.waterLevel[i] !== WATER_SOURCE && !this.draining.has(i);
    const stack: number[] = [];
    for (const seed of seeds) {
      if (this.visit[seed] === gen || !isFlowing(seed)) continue;
      const body: number[] = [];
      let connected = false;
      this.visit[seed] = gen;
      stack.push(seed);
      while (stack.length && !connected) {
        const i = stack.pop()!;
        body.push(i);
        const y = i % WORLD_HEIGHT;
        const z = Math.floor(i / WORLD_HEIGHT) % WORLD_SIZE;
        const x = Math.floor(i / plane);
        const near: number[] = [];
        if (y > 0) near.push(i - 1);
        if (y < WORLD_HEIGHT - 1) near.push(i + 1);
        if (z > 0) near.push(i - WORLD_HEIGHT);
        if (z < WORLD_SIZE - 1) near.push(i + WORLD_HEIGHT);
        if (x > 0) near.push(i - plane);
        if (x < WORLD_SIZE - 1) near.push(i + plane);
        for (const n of near) {
          if (this.data[n] !== WATER) continue;
          if (this.waterLevel[n] === WATER_SOURCE) connected = true;
          else if (this.visit[n] !== gen && !this.draining.has(n)) {
            this.visit[n] = gen;
            stack.push(n);
          }
        }
      }
      stack.length = 0;
      // Reached a source: stop early. Cells visited so far belong to this
      // connected body, so other seeds that hit them are skipped correctly.
      if (connected) continue;
      for (const i of body) {
        this.draining.add(i);
        const y = i % WORLD_HEIGHT;
        let layer = this.drainLayers.get(y);
        if (!layer) this.drainLayers.set(y, (layer = new Set()));
        layer.add(i);
      }
    }
  }

  /**
   * Lower draining water a step, top layer first, so the surface visibly
   * sinks. Small layers (waterfall columns) don't hold up the ones below.
   * Cells that reach level 0 become air.
   */
  private tickDrain() {
    if (!this.drainLayers.size) return;
    const ys = [...this.drainLayers.keys()].sort((a, b) => b - a);
    let changed = 0;
    for (const y of ys) {
      if (changed >= DRAIN_MIN) break;
      const layer = this.drainLayers.get(y)!;
      for (const i of layer) {
        if (changed >= DRAIN_BATCH) return;
        changed++;
        const [x, , z] = this.decode(i);
        const lvl = this.data[i] === WATER ? Math.min(this.waterLevel[i], 7) : 0;
        const next = lvl - DRAIN_STEP;
        if (next > 0) {
          this.setBlock(x, y, z, WATER, true, next);
          continue;
        }
        if (lvl > 0) this.setBlock(x, y, z, AIR); // still marked draining: no reconnect check
        layer.delete(i);
        this.draining.delete(i);
      }
      if (layer.size === 0) this.drainLayers.delete(y);
    }
  }

  /**
   * Process up to WATER_BATCH queued water cells, oldest first. Cells queued
   * while this batch runs go to the back, so a busy flow can't starve cells
   * that have been waiting (e.g. a lake bottom over a fresh hole).
   */
  private tickFlow() {
    if (this.waterQueue.size === 0) return;
    const batch: number[] = [];
    for (const idx of this.waterQueue) {
      if (batch.length >= WATER_BATCH) break;
      this.waterQueue.delete(idx);
      if (this.data[idx] === WATER && !this.draining.has(idx)) batch.push(idx);
    }
    for (const idx of batch) {
      if (this.data[idx] !== WATER || this.draining.has(idx)) continue;
      const [x, y, z] = this.decode(idx);
      this.processWaterCell(x, y, z, idx);
    }
  }

  /** Water that is resting, not falling: a waterfall's landing spot or a pool. */
  private isRestingWater(x: number, y: number, z: number): boolean {
    if (!this.inBounds(x, y, z)) return false;
    const i = this.idx(x, y, z);
    return this.data[i] === WATER && !this.falling[i] && !this.draining.has(i);
  }

  /** Something water can rest on: solid ground or resting water. */
  private supportsWater(x: number, y: number, z: number): boolean {
    const b = this.getBlock(x, y, z);
    return isSolid(b) || (b === WATER && this.isRestingWater(x, y, z));
  }

  /**
   * The layer around (x, y, z) has filled in: no air on any side that water
   * could still spread into (air over a hole doesn't count; water falls there).
   */
  private layerFilled(x: number, y: number, z: number): boolean {
    for (const [dx, dz] of H4)
      if (this.getBlock(x + dx, y, z + dz) === AIR && this.supportsWater(x + dx, y - 1, z + dz)) return false;
    return true;
  }

  private fedFromSide(x: number, y: number, z: number): boolean {
    for (const [dx, dz] of H4) if (this.isRestingWater(x + dx, y, z + dz)) return true;
    return false;
  }

  /**
   * Down first, then sideways. Water poured from above is "falling": it drops
   * straight down and never spreads sideways, so a waterfall stays a curtain
   * instead of bulging out at the height of its lip. Falling water lands on
   * solid ground, or on resting water once the layer under it has filled in,
   * so pools fill from the bottom up, one layer at a time.
   */
  private processWaterCell(x: number, y: number, z: number, idx: number) {
    const lvl = this.waterLevel[idx];
    const isSource = lvl >= WATER_SOURCE;
    const flowLvl = isSource ? 7 : lvl;
    const below = this.getBlock(x, y - 1, z);
    const above = this.getBlock(x, y + 1, z);

    let falling: boolean;
    if (isSource) falling = false;
    else if (below === AIR) falling = true;
    else if (below === WATER) {
      if (this.falling[idx - 1]) falling = true;
      else if (this.falling[idx]) falling = !this.layerFilled(x, y - 1, z);
      else falling = false;
    } else falling = false;
    if (falling !== (this.falling[idx] === 1)) {
      this.falling[idx] = falling ? 1 : 0;
      if (!falling) this.scheduleWater(x, y + 1, z); // the column above may land on this now
    }
    // A resting cell under falling water: once this layer has filled in,
    // the falling cell above can land.
    if (!falling && above === WATER && this.inBounds(x, y + 1, z) && this.falling[idx + 1] && this.layerFilled(x, y, z))
      this.scheduleWater(x, y + 1, z);

    // Flow down: create falling water below. A cell that is fed neither from
    // above nor from resting water beside it MOVES down (removes itself), so
    // there are no floating puddles. A waterfall's lip, fed from the side,
    // stays and keeps pouring.
    if (below === AIR) {
      this.setBlock(x, y - 1, z, WATER, true, flowLvl);
      this.falling[idx - 1] = 1;
      if (!isSource && above !== WATER && !this.fedFromSide(x, y, z)) {
        this.setBlock(x, y, z, AIR);
      }
      return;
    }

    // Drying (non-source, supported): water survives while fed — water above,
    // or water beside it (resting water only, for falling water).
    if (!isSource) {
      let fed = above === WATER;
      if (!fed) {
        if (falling) fed = this.fedFromSide(x, y, z);
        else
          for (const [dx, dz] of H4) {
            if (this.getBlock(x + dx, y, z + dz) === WATER) {
              fed = true;
              break;
            }
          }
      }
      if (!fed) {
        this.setBlock(x, y, z, AIR); // reschedules neighbors automatically
        return;
      }
    }

    // Spread sideways into air — unbounded, same level ("infinitely level").
    // Falling water never spreads. Water on solid ground flows over edges
    // (the cell it makes there then falls); water resting on water spreads
    // only onto something that holds it, so a waterfall's lip doesn't spray
    // sideways across the gap it pours into.
    if (falling) return;
    const onSolid = isSolid(below);
    if (!onSolid && below !== WATER) return;
    for (const [dx, dz] of H4) {
      if (this.getBlock(x + dx, y, z + dz) === AIR && (onSolid || this.supportsWater(x + dx, y - 1, z + dz))) {
        this.setBlock(x + dx, y, z + dz, WATER, true, flowLvl);
      }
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
