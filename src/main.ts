// BLOCKQUEST — main game orchestration.
import * as THREE from 'three';
import { PointerLockControls } from 'three/addons/controls/PointerLockControls.js';
import './style.css';
import { buildTextures } from './textures';
import { World } from './world';
import { Player } from './player';
import type { PlayerInput } from './player';
import { Particles } from './particles';
import { SoundFX } from './audio';
import { UI } from './ui';
import { DebugMonitor } from './debug';
import { AIR, WATER, TNT, BEDROCK, FOAM_CAN, FOAM, BLOCKS, HOTBAR, TUFF, BRICK } from './blocks';
import { DigSettings, DigHud, TOOLS, BORE_WIDTHS } from './digsite';
import type { Mode, RangeReading } from './digsite';

import { Cheats } from './cheats';
import type { FlatBase } from './world';
import { turn, planBurial, facingAfter } from './figures';
import type { Burial } from './figures';

// Spray foam: how fast it expands. How much it fills comes from the cheat menu
// (default radius ≈ 2.5, i.e. 64 block units).
const FOAM_RATE = 48; // blocks per second while expanding (minimum)
const FOAM_MAX_TIME = 2.5; // big cheat-sized cans speed up to finish in about this long
const FOAM_DELAY = 0.6; // seconds of hissing before expansion starts
const FOAM_PUSH_INTERVAL = 0.08; // min seconds between shoves when the player blocks the only path
const LASER_RANGE = 400; // the laser reaches across the whole world
const LASER_REPEAT = 0.18; // seconds between shots while the button is held
const LASER_UP = new THREE.Vector3(0, 1, 0);
const MODE_KEY = 'blockquest-mode';
const FINDER_RANGE = 160; // range finder reach
const BORE_PARTICLE_BURSTS = 40; // cap on particle bursts per bore shot
import { WorldGenerator, WORLD_SIZE, WORLD_HEIGHT, figure } from './worldgen';
import { FIGURES } from './models';

const SAVE_KEY = 'blockquest_save_v1';
const DAY_LENGTH = 180; // seconds per full day

interface SaveData {
  seed: number;
  edits: number[][]; // [index, blockId, waterLevel] (legacy saves: [index, blockId])
  player: [number, number, number];
  time: number;
  flat?: FlatBase | null; // world was flattened by the cheat menu
  buried?: Burial[]; // where figures are buried (their blocks are in the seed or the edits)
  figure?: string; // which figure the seed buries (absent in older saves, which all buried the moai)
  statueLost?: number; // statue blocks destroyed so far
}

class Game {
  renderer: THREE.WebGLRenderer;
  scene = new THREE.Scene();
  camera: THREE.PerspectiveCamera;
  controls: PointerLockControls;
  ui: UI;
  sfx = new SoundFX();
  particles!: Particles;

  world!: World;
  player!: Player;
  input: PlayerInput = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, descend: false };
  running = false;
  paused = true;

  sun!: THREE.DirectionalLight;
  hemi!: THREE.HemisphereLight;
  sunMesh!: THREE.Mesh;
  moonMesh!: THREE.Mesh;
  stars!: THREE.Points;
  clouds: THREE.Mesh[] = [];
  outline!: THREE.LineSegments;
  laserBeam!: THREE.Mesh;
  laserHeld = false; // mouse button down while the laser is on
  laserCd = 0; // seconds until the next shot while held

  dayTime = 0.32; // 0..1
  clock = new THREE.Clock();
  debug: DebugMonitor;
  stepDist = 0;
  shake = 0;
  tnts: { mesh: THREE.Mesh; x: number; y: number; z: number; t: number }[] = [];
  cheats = new Cheats();
  private openCheatsOnUnlock = false;
  foams: {
    x: number; y: number; z: number; t: number;
    rate: number; // blocks per second
    left: number; // block units still to fill
    acc: number; // fractional blocks owed this frame
    frontier: [number, number, number][];
    blocked: [number, number, number][]; // cells skipped because the player was in them
    pushCd: number; // seconds until the foam may shove the player again
    seen: Set<string>;
  }[] = [];
  fovTarget = 75;
  /** Sandbox (block hotbar) or Dig Site (tool palette). A play style, not part of the world. */
  mode: Mode = localStorage.getItem(MODE_KEY) === 'dig' ? 'dig' : 'sandbox';
  dig = new DigSettings();
  digHud!: DigHud;
  gen!: WorldGenerator; // natural terrain, for the range finder's "vs grade"
  tapeA: THREE.Vector3 | null = null;
  tapeB: THREE.Vector3 | null = null;
  tapeLine!: THREE.Line;
  private sandboxHint = '';
  private hudOn = false;

  constructor() {
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    document.getElementById('app')!.appendChild(renderer.domElement);
    this.renderer = renderer;

    this.camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 600);
    this.camera.position.set(64, 40, 64);

    this.controls = new PointerLockControls(this.camera, renderer.domElement);
    // Keep pitch a hair off ±90°: at exactly straight up/down the YXZ euler
    // round-trip PointerLockControls does each mouse move is gimbal-locked and
    // corrupts yaw with float noise.
    this.controls.minPolarAngle = 1e-3;
    this.controls.maxPolarAngle = Math.PI - 1e-3;
    this.scene.fog = new THREE.Fog(0x87c5eb, 60, 210);
    this.scene.background = new THREE.Color(0x87c5eb);

    this.setupLighting();
    this.setupSky();
    this.setupOutline();
    this.setupLaser();

    const tex = buildTextures();
    this.ui = new UI(tex.tileCanvasImage);
    this.particles = new Particles(this.scene);
    (window as unknown as { game: Game }).game = this;
    (window as unknown as { THREE: typeof THREE }).THREE = THREE;

    this.ui.setSlotChangeListener(() => this.sfx.click());
    this.digHud = new DigHud(tex.tileCanvasImage, this.dig, () => this.sfx.click());
    this.sandboxHint = this.ui.hudHint.innerHTML;
    this.setupTape();

    this.wireInput();
    this.wireScreens();
    this.debug = new DebugMonitor(this);

    window.addEventListener('resize', () => {
      this.camera.aspect = window.innerWidth / window.innerHeight;
      this.camera.updateProjectionMatrix();
      renderer.setSize(window.innerWidth, window.innerHeight);
    });

    // auto-load saved world
    const saved = this.loadSave();
    const seedInput = document.getElementById('seed-input') as HTMLInputElement;
    if (saved) seedInput.placeholder = `saved: ${saved.seed}`;

    this.animate();
  }

  private setupLighting() {
    this.sun = new THREE.DirectionalLight(0xfff2cc, 1.6);
    this.sun.position.set(80, 120, 40);
    this.scene.add(this.sun);
    this.hemi = new THREE.HemisphereLight(0xbfd9ff, 0x8a7a5a, 0.7);
    this.scene.add(this.hemi);
    const amb = new THREE.AmbientLight(0xffffff, 0.25);
    this.scene.add(amb);
  }

  private setupSky() {
    const sunMat = new THREE.MeshBasicMaterial({ color: 0xffe9a0, fog: false });
    this.sunMesh = new THREE.Mesh(new THREE.PlaneGeometry(34, 34), sunMat);
    this.scene.add(this.sunMesh);
    const moonMat = new THREE.MeshBasicMaterial({ color: 0xdfe8ff, fog: false });
    this.moonMesh = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), moonMat);
    this.scene.add(this.moonMesh);

    // stars
    const starGeo = new THREE.BufferGeometry();
    const pts: number[] = [];
    for (let i = 0; i < 450; i++) {
      const v = new THREE.Vector3().randomDirection().multiplyScalar(420);
      if (v.y < 10) v.y = Math.abs(v.y) + 10;
      pts.push(v.x, v.y, v.z);
    }
    starGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    this.stars = new THREE.Points(
      starGeo,
      new THREE.PointsMaterial({ color: 0xffffff, size: 1.6, sizeAttenuation: false, transparent: true, opacity: 0, fog: false })
    );
    this.scene.add(this.stars);
  }

  setupClouds(cloudTex: THREE.Texture) {
    for (let i = 0; i < 2; i++) {
      const mat = new THREE.MeshBasicMaterial({
        map: cloudTex.clone(),
        transparent: true,
        opacity: 0.5 + i * 0.15,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      (mat.map as THREE.Texture).wrapS = THREE.RepeatWrapping;
      (mat.map as THREE.Texture).wrapT = THREE.RepeatWrapping;
      (mat.map as THREE.Texture).repeat.set(3, 3);
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(700, 700), mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(WORLD_SIZE / 2, 92 + i * 9, WORLD_SIZE / 2);
      mesh.renderOrder = 1;
      this.scene.add(mesh);
      this.clouds.push(mesh);
    }
  }

  private setupOutline() {
    const geo = new THREE.EdgesGeometry(new THREE.BoxGeometry(1.002, 1.002, 1.002));
    const mat = new THREE.LineBasicMaterial({ color: 0x111111, transparent: true, opacity: 0.65 });
    this.outline = new THREE.LineSegments(geo, mat);
    this.outline.visible = false;
    this.scene.add(this.outline);
  }

  private setupTape() {
    // yellow line between the two tape points, drawn over everything
    const g = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]);
    this.tapeLine = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0xffd83d, depthTest: false, transparent: true, fog: false }));
    this.tapeLine.renderOrder = 999;
    this.tapeLine.frustumCulled = false;
    this.tapeLine.visible = false;
    this.scene.add(this.tapeLine);
  }

  private tapeText(): string | null {
    if (!this.tapeA) return null;
    if (!this.tapeB) return `📏 tape: A at ${this.tapeA.x - 0.5}, ${this.tapeA.y - 0.5}, ${this.tapeA.z - 0.5} · click B`;
    const d = this.tapeB.clone().sub(this.tapeA);
    return `📏 A→B ${d.length().toFixed(1)} m · Δx ${d.x} Δy ${d.y} Δz ${d.z}`;
  }

  private tapeClick() {
    const dir = new THREE.Vector3();
    this.camera.getWorldDirection(dir);
    const hit = this.world.raycastAll(this.camera.position, dir, FINDER_RANGE, 1)[0];
    if (!hit) return;
    const p = new THREE.Vector3(hit.x + 0.5, hit.y + 0.5, hit.z + 0.5);
    if (!this.tapeA || this.tapeB) {
      this.tapeA = p;
      this.tapeB = null;
      this.tapeLine.visible = false;
    } else {
      this.tapeB = p;
      (this.tapeLine.geometry as THREE.BufferGeometry).setFromPoints([this.tapeA, this.tapeB]);
      this.tapeLine.visible = true;
    }
    this.sfx.click();
  }

  private tapeClear() {
    this.tapeA = this.tapeB = null;
    this.tapeLine.visible = false;
  }

  private setupLaser() {
    // A thin red rod from just beside the camera to the block under the crosshair.
    this.laserBeam = new THREE.Mesh(
      new THREE.CylinderGeometry(0.008, 0.008, 1, 6, 1, true),
      new THREE.MeshBasicMaterial({ color: 0xff1a1a, transparent: true, opacity: 0.9, fog: false, depthWrite: false })
    );
    this.laserBeam.visible = false;
    this.laserBeam.frustumCulled = false;
    this.scene.add(this.laserBeam);
  }

  // ---------------- world lifecycle ----------------

  newWorld(seed: number, saved?: SaveData) {
    // clear old
    if (this.world) {
      this.scene.remove(this.world.group);
      this.world.group.traverse((o) => {
        if ((o as THREE.Mesh).geometry) (o as THREE.Mesh).geometry.dispose();
      });
    }
    for (const t of this.tnts) this.scene.remove(t.mesh);
    this.tnts = [];
    this.foams = [];

    const tex = buildTextures();
    // A saved world keeps the figure it was made with; saves from before the
    // figure was picked at random always buried the moai.
    this.world = new World(seed, tex, saved?.edits, saved?.flat ?? null, saved ? (saved.figure ?? 'Moai') : undefined);
    if (saved?.buried) this.world.buried = saved.buried;
    this.scene.add(this.world.group);
    this.setupClouds(tex.clouds);

    this.world.statueLost = saved?.statueLost ?? 0;
    this.world.statueLocked = this.cheats.statueLocked;
    this.world.onStatueLost = () => {
      this.updateDamage();
      this.digHud.flashDamage();
    };
    this.updateDamage();
    this.tapeClear();

    this.player = new Player(this.world);
    const gen = new WorldGenerator(seed, this.world.figureName);
    this.gen = gen;
    if (saved) {
      this.player.setSpawn(saved.player[0], saved.player[1], saved.player[2]);
      this.dayTime = saved.time ?? 0.32;
    } else {
      const sp = gen.findSpawn();
      // raise until free of tree collisions
      let y = sp.y;
      while (
        this.world.getBlock(Math.floor(sp.x), Math.floor(y), Math.floor(sp.z)) !== AIR ||
        this.world.getBlock(Math.floor(sp.x), Math.floor(y + 1), Math.floor(sp.z)) !== AIR
      ) y++;
      this.player.setSpawn(sp.x, y + 0.01, sp.z);
    }
    this.camera.position.copy(this.player.pos);
    this.running = true;
  }

  private loadSave(): SaveData | null {
    try {
      const raw = localStorage.getItem(SAVE_KEY);
      if (!raw) return null;
      return JSON.parse(raw) as SaveData;
    } catch {
      return null;
    }
  }

  save() {
    if (!this.world || !this.player) return;
    const data: SaveData = {
      seed: this.world.seed,
      edits: this.world.serializeEdits(),
      player: [this.player.pos.x, this.player.pos.y, this.player.pos.z],
      time: this.dayTime,
      flat: this.world.flat,
      buried: this.world.buried,
      figure: this.world.figureName,
      statueLost: this.world.statueLost,
    };
    try {
      localStorage.setItem(SAVE_KEY, JSON.stringify(data));
      const msg = document.getElementById('save-msg')!;
      msg.textContent = `Saved (${data.edits.length} changes)`;
      setTimeout(() => (msg.textContent = ''), 2500);
    } catch {
      /* storage full — ignore */
    }
  }

  // ---------------- input ----------------

  private wireInput() {
    document.addEventListener('keydown', (e) => {
      if (!this.running) return;
      switch (e.code) {
        case 'KeyW': this.input.forward = true; break;
        case 'KeyS': this.input.back = true; break;
        case 'KeyA': this.input.left = true; break;
        case 'KeyD': this.input.right = true; break;
        case 'Space':
        case 'KeyF':
          e.preventDefault();
          if (!this.input.jump) this.player.tryToggleFly(this.clock.elapsedTime);
          this.input.jump = true;
          break;
        case 'ShiftLeft':
        case 'ShiftRight':
          this.input.sprint = true;
          this.input.descend = true;
          break;
      }
      if (e.code === 'KeyC' && this.controls.isLocked) {
        this.openCheatsOnUnlock = true;
        this.controls.unlock();
      }
      if (e.code.startsWith('Digit')) {
        const n = parseInt(e.code.slice(5), 10);
        if (this.mode === 'dig') {
          if (n >= 1 && n <= TOOLS.length) this.digHud.select(n - 1);
        } else if (n >= 1 && n <= 9) this.ui.selectSlot(n - 1);
        else if (n === 0 && HOTBAR.length >= 10) this.ui.selectSlot(9);
      }
      if (this.mode === 'dig' && this.controls.isLocked) this.digKey(e);
    });
    document.addEventListener('keyup', (e) => {
      switch (e.code) {
        case 'KeyW': this.input.forward = false; break;
        case 'KeyS': this.input.back = false; break;
        case 'KeyA': this.input.left = false; break;
        case 'KeyD': this.input.right = false; break;
        case 'Space':
        case 'KeyF':
          this.input.jump = false;
          break;
        case 'ShiftLeft':
        case 'ShiftRight':
          this.input.sprint = false;
          this.input.descend = false;
          break;
      }
    });

    window.addEventListener(
      'wheel',
      (e) => {
        if (!this.controls.isLocked) return;
        const dir = e.deltaY > 0 ? -1 : 1; // wheel up = more
        if (this.mode !== 'dig') {
          this.ui.selectSlot(this.ui.selected - dir);
          return;
        }
        e.preventDefault();
        if (e.shiftKey || e.altKey) this.digDial(e.altKey ? 'alt' : 'shift', dir);
        else this.digHud.select(this.digHud.selected - dir);
      },
      { passive: false },
    );

    document.addEventListener('contextmenu', (e) => e.preventDefault());

    document.addEventListener('mousedown', (e) => {
      if (!this.controls.isLocked) return;
      if (this.mode === 'dig') {
        if (e.button === 0) this.digPrimary();
        else if (e.button === 2) this.digSecondary();
        return;
      }
      if (e.button === 0) {
        if (this.cheats.laser) {
          this.laserHeld = this.cheats.rapidFire;
          this.fireLaser();
          this.laserCd = LASER_REPEAT;
        } else {
          this.breakBlock();
        }
      } else if (e.button === 2) this.placeBlock();
    });
    document.addEventListener('mouseup', (e) => {
      if (e.button === 0) this.laserHeld = false;
    });
  }

  private wireScreens() {
    const playBtn = document.getElementById('play-btn')!;
    const resumeBtn = document.getElementById('resume-btn')!;
    const saveBtn = document.getElementById('save-btn')!;
    const resetBtn = document.getElementById('reset-btn')!;
    const updateBtn = document.getElementById('update-btn')!;
    const updateMsg = document.getElementById('update-msg')!;

    updateBtn.addEventListener('click', async () => {
      updateBtn.textContent = '⟳ Updating…';
      updateMsg.textContent = '';
      try {
        const r = await fetch('/__update', {
          method: 'POST',
          headers: { 'X-Requested-With': 'blockquest' },
        });
        const ct = r.headers.get('content-type') || '';
        if (!ct.includes('application/json')) throw new Error('no-endpoint');
        const data = (await r.json()) as { ok: boolean; output: string };
        if (data.ok) {
          updateBtn.textContent = '✓ Updated';
          updateMsg.textContent = data.output || 'Already up to date.';
          setTimeout(() => {
            // cache-busted reload to pick up the new build
            location.href = location.pathname + '?v=' + Date.now();
          }, 1200);
        } else {
          updateBtn.textContent = '⟳ Update Game (git pull)';
          updateMsg.textContent = 'Update failed: ' + (data.output || 'unknown error');
        }
      } catch {
        updateBtn.textContent = '⟳ Update Game (git pull)';
        updateMsg.textContent =
          'Updates are only available when playing via the desktop icon (localhost:8044).';
      }
    });

    playBtn.addEventListener('click', () => {
      this.sfx.click();
      const seedStr = (document.getElementById('seed-input') as HTMLInputElement).value.trim();
      this.ui.startScreen.classList.add('hidden');
      this.ui.loadingScreen.classList.remove('hidden');

      let seed: number;
      let saved: SaveData | null = null;
      if (seedStr) {
        seed = hashSeed(seedStr);
        localStorage.removeItem(SAVE_KEY);
      } else {
        saved = this.loadSave();
        seed = saved?.seed ?? Math.floor(Math.random() * 2 ** 31);
      }

      // let the loading screen paint before heavy generation
      setTimeout(() => {
        this.newWorld(seed, saved ?? undefined);
        this.ui.loadingScreen.classList.add('hidden');
        this.showHud(true);
        this.showPause(true, 'Enter World');
      }, 50);
    });

    resumeBtn.addEventListener('click', () => {
      this.sfx.click();
      this.showPause(false);
      this.controls.lock();
    });
    saveBtn.addEventListener('click', () => {
      this.sfx.click();
      this.save();
    });
    resetBtn.addEventListener('click', () => {
      this.sfx.click();
      localStorage.removeItem(SAVE_KEY);
      this.showPause(false);
      this.showHud(false);
      this.running = false;
      this.ui.startScreen.classList.remove('hidden');
      (document.getElementById('seed-input') as HTMLInputElement).value = '';
      (document.getElementById('seed-input') as HTMLInputElement).placeholder = 'random';
    });

    this.controls.addEventListener('unlock', () => {
      if (this.running) {
        this.paused = true;
        this.showPause(true);
        if (this.openCheatsOnUnlock) this.showCheats(true);
      }
      this.openCheatsOnUnlock = false;
    });

    document.getElementById('mode-sandbox')!.addEventListener('click', () => { this.sfx.click(); this.setMode('sandbox'); });
    document.getElementById('mode-dig')!.addEventListener('click', () => { this.sfx.click(); this.setMode('dig'); });
    document.getElementById('mode-switch-btn')!.addEventListener('click', () => {
      this.sfx.click();
      this.setMode(this.mode === 'dig' ? 'sandbox' : 'dig');
    });
    this.updateModeButtons();

    this.cheats.bind({
      onClick: () => this.sfx.click(),
      onFlatten: () => this.flattenTerrain(),
      onChange: () => {
        this.ui.setLaser(this.laserActive());
        if (this.world) this.world.statueLocked = this.cheats.statueLocked;
      },
      onBuryMoai: () => this.buryMoaiHere(),
      onGotoMoai: () => this.gotoMoai(),
    });
    this.ui.setLaser(this.cheats.laser);
    document.getElementById('cheats-btn')!.addEventListener('click', () => {
      this.sfx.click();
      this.showCheats(true);
    });
    document.getElementById('cheat-back-btn')!.addEventListener('click', () => {
      this.sfx.click();
      this.showCheats(false);
    });
    this.controls.addEventListener('lock', () => {
      this.paused = false;
    });
  }

  /** Show or hide the in-game HUD for the current mode. */
  private showHud(on: boolean) {
    this.hudOn = on;
    this.ui.showGameHud(on);
    const dig = this.mode === 'dig';
    this.ui.hotbarEl.classList.toggle('hidden', !on || dig);
    this.digHud.show(on && dig);
    if (!dig) this.ui.hudHint.innerHTML = this.sandboxHint;
    this.tapeLine.visible = dig && !!this.tapeB;
    this.updateModeButtons();
  }

  setMode(m: Mode) {
    this.mode = m;
    localStorage.setItem(MODE_KEY, m);
    this.laserHeld = false;
    if (this.hudOn) this.showHud(true);
    else this.updateModeButtons();
  }

  private updateModeButtons() {
    document.getElementById('mode-sandbox')?.classList.toggle('on', this.mode === 'sandbox');
    document.getElementById('mode-dig')?.classList.toggle('on', this.mode === 'dig');
    const b = document.getElementById('mode-switch-btn');
    if (b) b.textContent = this.mode === 'dig' ? '🧱 Switch to Sandbox' : '⛏️ Switch to Dig Site';
  }

  /** Is a laser in hand right now? */
  private laserActive(): boolean {
    if (this.mode === 'dig') return this.digHud.tool === 'snipe' || this.digHud.tool === 'bore';
    return this.cheats.laser;
  }

  private showCheats(show: boolean) {
    document.getElementById('pause-panel')!.classList.toggle('hidden', show);
    document.getElementById('cheat-panel')!.classList.toggle('hidden', !show);
    if (show) this.showMoaiInfo();
  }

  private showPause(show: boolean, resumeLabel?: string) {
    this.ui.pauseScreen.classList.toggle('hidden', !show);
    this.showCheats(false);
    const btn = document.getElementById('resume-btn') as HTMLButtonElement;
    if (resumeLabel) btn.textContent = resumeLabel;
    else btn.textContent = 'Resume Game';
  }

  // ---------------- level field (cheat) ----------------

  /** Replace the terrain with a flat field at the cheat height; the player is set down on it. */
  flattenTerrain() {
    if (!this.world || !this.player) return;
    const h = this.cheats.flatHeight;
    for (const t of this.tnts) {
      this.scene.remove(t.mesh);
      t.mesh.geometry.dispose();
    }
    this.tnts = [];
    this.foams = [];
    this.world.applyFlat(h, this.cheats.flatBlock);

    const p = this.player.pos;
    const x = THREE.MathUtils.clamp(p.x, 1, WORLD_SIZE - 1);
    const z = THREE.MathUtils.clamp(p.z, 1, WORLD_SIZE - 1);
    const y = h + 1.01;
    p.set(x, y, z);
    this.player.vel.set(0, 0, 0);
    this.player.spawnPoint.set(x, y, z);
    this.camera.position.set(x, y + 1.62, z);
    this.outline.visible = false;
    this.sfx.flatten();
  }

  // ---------------- buried figures (cheat) ----------------

  private showMoaiInfo(msg?: string) {
    const el = document.getElementById('cheat-moai-info')!;
    const b = this.world?.buried.at(-1);
    const where = b
      ? `${this.world.buried.length > 1 ? `${this.world.buried.length} buried, latest` : 'One buried'}: ` +
        `${b.name.toLowerCase()}, ${b.sy} blocks tall at x ${b.x + (b.sx >> 1)}, z ${b.z + (b.sz >> 1)}, top at y ${b.y + b.sy - 1}.`
      : 'Nothing is buried in this world.';
    el.textContent = msg ? `${msg} ${where}` : where;
    (document.getElementById('cheat-moai-goto-btn') as HTMLButtonElement).disabled = !b;
  }

  /** Bury a random figure centered under the player, as big as the slider allows and the ground covers. */
  buryMoaiHere() {
    if (!this.world || !this.player) return;
    const w = this.world;
    const px = Math.floor(this.player.pos.x), pz = Math.floor(this.player.pos.z);
    // face the way the player is looking (quarter turns of a +z-facing figure)
    const dir = new THREE.Vector3();
    this.camera.getWorldDirection(dir);
    const ang = Math.atan2(dir.x, dir.z); // 0 = +z
    const turns = (4 - Math.round(ang / (Math.PI / 2))) % 4; // facingAfter(turns) ≈ look direction
    const baked = FIGURES[Math.floor(Math.random() * FIGURES.length)];
    for (let size = this.cheats.moaiSize; size >= 8; size--) {
      const fig = turn(figure(baked, size), turns);
      const b = planBurial(fig, (x, z) => w.groundAt(x, z), WORLD_SIZE, {
        cover: 3,
        margin: 1,
        candidates: [[px - (fig.sx >> 1), pz - (fig.sz >> 1)]],
      });
      if (!b) continue;
      b.facing = facingAfter(turns);
      w.buryFigure(fig, b);
      this.sfx.flatten();
      this.showMoaiInfo(size < this.cheats.moaiSize ? `Ground too shallow here, so it was made ${size} blocks long.` : 'Buried!');
      return;
    }
    this.showMoaiInfo(`The ground here is too thin to hide even a small ${baked.name.toLowerCase()}.`);
  }

  /** Teleport onto the ground right above the most recently buried figure. */
  gotoMoai() {
    const b = this.world?.buried.at(-1);
    if (!b || !this.player) return;
    const x = b.x + (b.sx >> 1), z = b.z + (b.sz >> 1);
    let y = this.world.groundAt(x, z) + 1;
    while (y < WORLD_HEIGHT - 2 && (this.world.getBlock(x, y, z) !== AIR || this.world.getBlock(x, y + 1, z) !== AIR)) y++;
    const p = this.player.pos;
    p.set(x + 0.5, y + 0.01, z + 0.5);
    this.player.vel.set(0, 0, 0);
    this.camera.position.set(p.x, p.y + 1.62, p.z);
    this.showMoaiInfo('You are standing over it — dig straight down.');
  }

  // ---------------- laser (cheat) ----------------

  private fireLaser() {
    this.ui.flashCrosshair();
    this.sfx.laser();
    const dir = new THREE.Vector3();
    this.camera.getWorldDirection(dir);
    if (this.mode === 'dig') {
      if (this.digHud.tool === 'bore') this.bore(dir);
      else this.snipe(dir);
      return;
    }
    const limit = this.cheats.laserPierce ? Infinity : 1;
    const hits = this.world.raycastAll(this.camera.position, dir, LASER_RANGE, limit);
    for (const hit of hits) {
      // the bedrock floor is laser-proof (like it is TNT-proof): it stops the beam
      if (hit.y === 0 || this.world.getBlock(hit.x, hit.y, hit.z) === BEDROCK) break;
      this.vaporize(hit.x, hit.y, hit.z);
    }
  }

  /** Laser bedrock check: the floor stops every beam. */
  private laserProof(x: number, y: number, z: number): boolean {
    return y <= 0 || this.world.getBlock(x, y, z) === BEDROCK;
  }

  /** Dig Site snipe: the first block within range, unless it is the floor or a spared statue block. */
  private snipe(dir: THREE.Vector3) {
    const hit = this.world.raycastAll(this.camera.position, dir, this.dig.laserRange, 1)[0];
    if (!hit || this.laserProof(hit.x, hit.y, hit.z)) return;
    if (this.dig.spareStatue && this.world.getBlock(hit.x, hit.y, hit.z) === TUFF) return;
    this.vaporize(hit.x, hit.y, hit.z);
  }

  /**
   * Dig Site bore: a square tunnel along the crosshair, `boreWidth` blocks
   * across, starting at the first block within range and running
   * `boreLength` blocks on. Spares the statue (if set) and the floor.
   */
  private bore(dir: THREE.Vector3) {
    const s = this.dig;
    const o = this.camera.position;
    const hit = this.world.raycastAll(o, dir, s.laserRange, 1)[0];
    if (!hit) return;
    const t0 = hit.t ?? 0;
    const d = dir.clone().normalize();
    const up = Math.abs(d.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
    const u = new THREE.Vector3().crossVectors(d, up).normalize();
    const v = new THREE.Vector3().crossVectors(u, d).normalize();
    const half = (s.boreWidth - 1) / 2;
    const cells = new Map<string, [number, number, number]>();
    const p = new THREE.Vector3();
    for (let t = t0 + 0.01; t <= t0 + s.boreLength; t += 0.25)
      for (let a = -half; a <= half + 1e-6; a += 0.5)
        for (let b = -half; b <= half + 1e-6; b += 0.5) {
          p.copy(o).addScaledVector(d, t).addScaledVector(u, a).addScaledVector(v, b);
          const c: [number, number, number] = [Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)];
          cells.set(c.join(), c);
        }
    let bursts = 0;
    const every = Math.max(1, Math.ceil(cells.size / BORE_PARTICLE_BURSTS));
    let i = 0;
    for (const [x, y, z] of cells.values()) {
      if (!this.world.inBounds(x, y, z) || this.laserProof(x, y, z)) continue;
      const id = this.world.getBlock(x, y, z);
      if (id === AIR || id === WATER) continue;
      if (s.spareStatue && id === TUFF) continue;
      const fx = i++ % every === 0 && bursts++ < BORE_PARTICLE_BURSTS;
      this.vaporize(x, y, z, fx);
    }
  }

  private vaporize(x: number, y: number, z: number, fx = true) {
    const id = this.world.getBlock(x, y, z);
    if (id === AIR) return;
    if (id === TNT) {
      this.igniteTnt(x, y, z);
      return;
    }
    if (id === FOAM_CAN) {
      this.triggerFoam(x, y, z);
      return;
    }
    // Vaporize (callers keep the bedrock floor out of reach).
    this.world.setBlock(x, y, z, AIR);
    if (!fx) return;
    const color = this.world.textures.tileColors[BLOCKS[id].tiles[1]];
    this.particles.burst(x + 0.5, y + 0.5, z + 0.5, color, 12, 4);
    this.particles.burst(x + 0.5, y + 0.5, z + 0.5, '#ff2222', 8, 3);
  }

  /** Keep the beam drawn from the camera to the block under the crosshair; auto-fire while held. */
  private updateLaser(dt: number) {
    const active = this.laserActive();
    this.ui.setLaser(active);
    const on = active && this.controls.isLocked && !this.paused;
    this.laserBeam.visible = on;
    if (!on) {
      this.laserHeld = false;
      return;
    }
    const dir = new THREE.Vector3();
    this.camera.getWorldDirection(dir);
    // Start beside the eye so the beam reads as a line converging on the crosshair.
    const origin = this.camera.position.clone().add(new THREE.Vector3(0.24, -0.22, -0.3).applyQuaternion(this.camera.quaternion));
    // Fixed aim: always a set distance down the crosshair line, independent of what it hits.
    const end = this.camera.position.clone().addScaledVector(dir, this.mode === 'dig' ? this.dig.laserRange : 240);
    const seg = end.clone().sub(origin);
    this.laserBeam.position.copy(origin).addScaledVector(seg, 0.5);
    this.laserBeam.scale.set(1, Math.max(0.01, seg.length()), 1);
    this.laserBeam.quaternion.setFromUnitVectors(LASER_UP, seg.normalize());

    this.laserCd -= dt;
    if (this.laserHeld && this.laserCd <= 0) {
      this.fireLaser();
      this.laserCd = LASER_REPEAT;
    }
  }

  // ---------------- Dig Site tools ----------------

  private digKey(e: KeyboardEvent) {
    const s = this.dig;
    const t = this.digHud.tool;
    switch (e.code) {
      case 'Tab':
        e.preventDefault();
        this.digHud.togglePin();
        return;
      case 'KeyQ':
        if (t === 'bore') {
          s.boreWidth = BORE_WIDTHS[(BORE_WIDTHS.indexOf(s.boreWidth) + 1) % BORE_WIDTHS.length];
          s.persist();
          this.digHud.poke();
          this.sfx.click();
        }
        return;
      case 'KeyR':
        if (t === 'snipe' || t === 'bore') {
          s.rapidFire = !s.rapidFire;
          s.persist();
          this.digHud.poke();
          this.sfx.click();
        }
        return;
      case 'KeyX':
        if (t === 'snipe' || t === 'bore') {
          s.spareStatue = !s.spareStatue;
          s.persist();
          this.digHud.poke();
          this.sfx.click();
        }
        return;
    }
  }

  /** Shift+wheel: the tool's main dial. Alt+wheel: bore length. */
  private digDial(which: 'shift' | 'alt', dir: number) {
    const t = this.digHud.tool;
    const key =
      which === 'alt' ? (t === 'bore' ? 'boreLength' : null)
      : t === 'snipe' || t === 'bore' ? 'laserRange'
      : t === 'tnt' ? 'tntRadius'
      : t === 'foam' ? 'foamRadius'
      : null;
    if (!key) return;
    this.dig.nudge(key, dir);
    this.digHud.poke();
  }

  private digPrimary() {
    switch (this.digHud.tool) {
      case 'trowel':
      case 'tnt':
      case 'foam':
      case 'brick':
        this.breakBlock();
        return;
      case 'brush':
        this.breakBlock((id) => id !== TUFF);
        return;
      case 'snipe':
      case 'bore':
        this.laserHeld = this.dig.rapidFire;
        this.fireLaser();
        this.laserCd = LASER_REPEAT;
        return;
      case 'tape':
        this.tapeClick();
        return;
    }
  }

  private digSecondary() {
    switch (this.digHud.tool) {
      case 'brick':
        this.placeBlock(BRICK);
        return;
      case 'tnt':
        this.placeBlock(TNT);
        return;
      case 'foam':
        this.placeBlock(FOAM_CAN);
        return;
      case 'tape':
        this.tapeClear();
        return;
    }
  }

  private updateDamage() {
    const total = this.world.buried.reduce((n, b) => n + (b.blocks ?? 0), 0);
    this.digHud.setDamage(this.world.statueLost, total);
  }

  /** Range finder: whatever is under the crosshair, at any distance. */
  private updateRangeFinder() {
    const dir = new THREE.Vector3();
    this.camera.getWorldDirection(dir);
    const hit = this.world.raycastAll(this.camera.position, dir, FINDER_RANGE, 1)[0];
    const t = this.digHud.tool;
    const laserRange = t === 'snipe' || t === 'bore' ? this.dig.laserRange : null;
    let r: RangeReading | null = null;
    if (hit) {
      const id = this.world.getBlock(hit.x, hit.y, hit.z);
      const grade = this.world.flat ? this.world.flat.height : this.gen.heightAt(hit.x, hit.z);
      r = {
        dist: hit.t ?? 0,
        x: hit.x, y: hit.y, z: hit.z,
        name: id === TUFF ? 'Tuff (statue)' : (BLOCKS[id]?.name ?? 'Block'),
        vsGrade: hit.y - grade,
        grade,
        statue: id === TUFF,
      };
    }
    this.digHud.setRange(r, laserRange, this.tapeText());
  }

  // ---------------- block interaction ----------------

  private targetHit() {
    const dir = new THREE.Vector3();
    this.camera.getWorldDirection(dir);
    return this.world.raycast(this.camera.position, dir, 6);
  }

  /** Break the block in reach under the crosshair; `allow` can refuse some blocks (brush). */
  private breakBlock(allow?: (id: number) => boolean) {
    const hit = this.targetHit();
    if (!hit) return;
    const id = this.world.getBlock(hit.x, hit.y, hit.z);
    if (id === AIR || id === BEDROCK) return;
    if (allow && !allow(id)) return;
    if (id === TNT) {
      this.igniteTnt(hit.x, hit.y, hit.z);
      return;
    }
    if (id === FOAM_CAN) {
      this.triggerFoam(hit.x, hit.y, hit.z);
      return;
    }
    this.world.setBlock(hit.x, hit.y, hit.z, AIR);
    const def = BLOCKS[id];
    const color = this.world.textures.tileColors[def.tiles[1]];
    this.particles.burst(hit.x + 0.5, hit.y + 0.5, hit.z + 0.5, color, 16, 3.4);
    this.sfx.break_();
  }

  private placeBlock(block?: number) {
    const hit = this.targetHit();
    if (!hit) return;
    const x = hit.x + hit.nx, y = hit.y + hit.ny, z = hit.z + hit.nz;
    if (!this.world.inBounds(x, y, z)) return;
    const existing = this.world.getBlock(x, y, z);
    if (existing !== AIR && existing !== WATER) return;
    // don't place inside player
    const p = this.player.pos;
    const px0 = p.x - 0.31, px1 = p.x + 0.31;
    const py0 = p.y, py1 = p.y + 1.8;
    const pz0 = p.z - 0.31, pz1 = p.z + 0.31;
    if (x + 1 > px0 && x < px1 && y + 1 > py0 && y < py1 && z + 1 > pz0 && z < pz1) return;
    const id = block ?? this.ui.selectedBlock();
    this.world.setBlock(x, y, z, id);
    this.sfx.place();
  }

  // ---------------- TNT ----------------

  private igniteTnt(x: number, y: number, z: number) {
    this.world.setBlock(x, y, z, AIR);
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshLambertMaterial({ color: 0xdd3322 })
    );
    mesh.position.set(x + 0.5, y + 0.5, z + 0.5);
    this.scene.add(mesh);
    this.tnts.push({ mesh, x, y, z, t: 0 });
    this.sfx.fuse();
  }

  private explode(x: number, y: number, z: number) {
    const R = this.mode === 'dig' ? this.dig.tntRadius : this.cheats.tntRadius;
    const r = Math.ceil(R);
    this.sfx.explode();
    this.shake = Math.min(2.5, R / 4.6);
    for (let dx = -r; dx <= r; dx++)
      for (let dy = -r; dy <= r; dy++)
        for (let dz = -r; dz <= r; dz++) {
          const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
          if (d > R) continue;
          const bx = x + dx, by = y + dy, bz = z + dz;
          if (!this.world.inBounds(bx, by, bz)) continue;
          const id = this.world.getBlock(bx, by, bz);
          if (id === AIR || id === BEDROCK) continue;
          if (id === TNT) {
            this.world.setBlock(bx, by, bz, AIR);
            this.igniteTnt(bx, by, bz);
            continue;
          }
          if (id === FOAM_CAN) {
            // Touching the TNT (faces, edges or corners): the canister is
            // destroyed. With at least one block of space between them, the
            // blast sets it off instead. Always one or the other, never skipped
            // by the ragged edge, so chain setups behave predictably.
            const touching = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) <= 1;
            if (touching) this.world.setBlock(bx, by, bz, AIR);
            else this.triggerFoam(bx, by, bz);
            continue;
          }
          if (d > R - 1.6 && Math.random() < 0.4) continue; // ragged edge
          this.world.setBlock(bx, by, bz, AIR);
        }
    for (let i = 0; i < 5; i++)
      this.particles.burst(x + 0.5, y + 0.5, z + 0.5, i % 2 ? '#555555' : '#dd8833', 16, 8);
  }

  // ---------------- Spray foam ----------------
  // The opposite of TNT: instead of clearing every block within a radius, a
  // canister expands into a fixed number of empty (air/water) block units,
  // growing outward from the canister, nearest cells first. In open air it
  // forms a rough blob; inside a cave or hole it fills the cavity.

  private triggerFoam(x: number, y: number, z: number) {
    // canister becomes the first foam block
    this.world.setBlock(x, y, z, FOAM);
    const seen = new Set<string>([`${x},${y},${z}`]);
    const volume = this.mode === 'dig' ? this.dig.foamVolume : this.cheats.foamVolume;
    const rate = Math.max(FOAM_RATE, volume / FOAM_MAX_TIME);
    const f = { x, y, z, t: 0, rate, left: volume - 1, acc: 0, frontier: [] as [number, number, number][], blocked: [] as [number, number, number][], pushCd: 0, seen };
    this.pushFoamNeighbors(f, x, y, z);
    this.foams.push(f);
    this.sfx.hiss();
    const color = this.world.textures.tileColors[BLOCKS[FOAM].tiles[1]];
    this.particles.burst(x + 0.5, y + 0.5, z + 0.5, color, 10, 2);
  }

  private pushFoamNeighbors(f: (typeof this.foams)[number], x: number, y: number, z: number) {
    const dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    for (const [dx, dy, dz] of dirs) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      const k = `${nx},${ny},${nz}`;
      if (f.seen.has(k)) continue;
      f.seen.add(k);
      f.frontier.push([nx, ny, nz]);
    }
  }

  private playerOverlaps(x: number, y: number, z: number): boolean {
    const p = this.player.pos;
    return x + 1 > p.x - 0.31 && x < p.x + 0.31 && y + 1 > p.y && y < p.y + 1.8 && z + 1 > p.z - 0.31 && z < p.z + 0.31;
  }

  /** Remove and return the cell nearest the canister (slight bias to fill downward first). */
  private popNearestCell(f: (typeof this.foams)[number], list: [number, number, number][]) {
    let best = 0, bestD = Infinity;
    for (let j = 0; j < list.length; j++) {
      const [cx, cy, cz] = list[j];
      const dx = cx - f.x, dy = cy - f.y, dz = cz - f.z;
      const d = dx * dx + dz * dz + dy * dy * (dy > 0 ? 1.6 : 0.8);
      if (d < bestD) { bestD = d; best = j; }
    }
    const cell = list[best];
    list[best] = list[list.length - 1];
    list.pop();
    return cell;
  }

  /**
   * Shove the player just far enough that they no longer overlap the given
   * cell: straight up onto it, or sideways out of it, whichever is the
   * shortest move into free space. Returns false if they're wedged in.
   */
  private pushPlayerOutOf(cx: number, cy: number, cz: number): boolean {
    const p = this.player.pos;
    const W = 0.31;
    const options: [number, number, number][] = [
      [p.x, cy + 1, p.z], // up, standing on the new foam
      [cx + 1 + W, p.y, p.z],
      [cx - W, p.y, p.z],
      [p.x, p.y, cz + 1 + W],
      [p.x, p.y, cz - W],
    ];
    let best: [number, number, number] | null = null, bestD = Infinity;
    for (const o of options) {
      const d = Math.abs(o[0] - p.x) + Math.abs(o[1] - p.y) + Math.abs(o[2] - p.z);
      if (d < bestD - 1e-6 && !this.player.collides(o[0], o[1], o[2])) { best = o; bestD = d; }
    }
    if (!best) return false;
    const up = best[1] > p.y;
    p.set(best[0], best[1], best[2]);
    if (up) this.player.vel.y = Math.max(this.player.vel.y, 2); // little pop upward
    return true;
  }

  private updateFoams(dt: number) {
    for (let i = this.foams.length - 1; i >= 0; i--) {
      const f = this.foams[i];
      f.t += dt;
      if (f.t < FOAM_DELAY) continue;
      f.pushCd = Math.max(0, f.pushCd - dt);
      f.acc = Math.min(f.acc + f.rate * dt, Math.max(4, f.rate * 0.1));
      let placed = 0;
      while (f.acc >= 1 && f.left > 0) {
        let cell: [number, number, number];
        let fromBlocked = false;
        if (f.frontier.length) {
          cell = this.popNearestCell(f, f.frontier);
        } else if (f.blocked.length && f.pushCd <= 0) {
          // No other way to go: the player is the only path left.
          cell = this.popNearestCell(f, f.blocked);
          fromBlocked = true;
        } else break;
        const [cx, cy, cz] = cell;
        if (!this.world.inBounds(cx, cy, cz)) continue;
        const id = this.world.getBlock(cx, cy, cz);
        if (id !== AIR && id !== WATER) continue; // solid: foam can't go here
        if (this.playerOverlaps(cx, cy, cz)) {
          if (!fromBlocked) {
            f.blocked.push(cell); // go around the player while there's another path
            continue;
          }
          if (!this.pushPlayerOutOf(cx, cy, cz)) continue; // wedged: never crush the player
          f.pushCd = FOAM_PUSH_INTERVAL;
        }
        this.world.setBlock(cx, cy, cz, FOAM);
        this.pushFoamNeighbors(f, cx, cy, cz);
        f.left--;
        f.acc--;
        placed++;
        if (placed % 4 === 1) this.particles.burst(cx + 0.5, cy + 0.5, cz + 0.5, '#f6e7a6', 3, 1.5);
      }
      if (placed) this.sfx.foamPop();
      if (f.left <= 0 || (!f.frontier.length && !f.blocked.length)) this.foams.splice(i, 1);
    }
  }

  private updateTnts(dt: number) {
    for (let i = this.tnts.length - 1; i >= 0; i--) {
      const t = this.tnts[i];
      t.t += dt;
      // flashing
      const flash = Math.sin(t.t * (8 + t.t * 14));
      const mat = t.mesh.material as THREE.MeshLambertMaterial;
      mat.color.setHex(flash > 0 ? 0xffffff : 0xdd3322);
      const s = 1 + Math.max(0, (t.t - 1)) * 0.8;
      t.mesh.scale.setScalar(s);
      if (t.t >= 1.4) {
        this.scene.remove(t.mesh);
        t.mesh.geometry.dispose();
        mat.dispose();
        this.tnts.splice(i, 1);
        this.explode(t.x, t.y, t.z);
      }
    }
  }

  // ---------------- day/night ----------------

  private updateSky(dt: number) {
    this.dayTime = (this.dayTime + dt / DAY_LENGTH) % 1;
    const ang = this.dayTime * Math.PI * 2 - Math.PI / 2; // noon at dayTime 0.25... adjust
    // sun elevation: dayTime 0.25 = noon, 0.75 = midnight
    const sunH = Math.sin(this.dayTime * Math.PI * 2 - Math.PI / 2); // -1..1
    const sunDir = new THREE.Vector3(Math.cos(ang) * 0.6, sunH, Math.sin(ang) * 0.35).normalize();
    void sunDir;

    const center = this.camera.position;
    const sd = new THREE.Vector3(Math.cos(ang) * 0.8, sunH, 0.4).normalize();
    this.sun.position.copy(center).addScaledVector(sd, 120);
    this.sun.target.position.copy(center);
    this.sun.target.updateMatrixWorld();

    this.sunMesh.position.copy(center).addScaledVector(sd, 380);
    this.sunMesh.lookAt(center);
    this.moonMesh.position.copy(center).addScaledVector(sd, -380);
    this.moonMesh.lookAt(center);
    this.stars.position.copy(center);

    const day = THREE.MathUtils.clamp(sunH * 2.4 + 0.25, 0, 1);
    const sunset = THREE.MathUtils.clamp(1 - Math.abs(sunH) * 4.5, 0, 1) * (sunH > -0.35 ? 1 : 0);

    const sky = new THREE.Color(0x6db3f2).multiplyScalar(day); // day blue
    sky.lerp(new THREE.Color(0x070b1e), 1 - day);
    sky.lerp(new THREE.Color(0xff8c4a), sunset * 0.55);
    (this.scene.background as THREE.Color).copy(sky);
    (this.scene.fog as THREE.Fog).color.copy(sky);

    this.sun.intensity = 0.15 + day * 1.5;
    this.sun.color.setHex(sunset > 0.4 ? 0xffb070 : 0xfff2cc);
    this.hemi.intensity = 0.15 + day * 0.55;
    (this.stars.material as THREE.PointsMaterial).opacity = 1 - day;

    // clouds drift
    for (let i = 0; i < this.clouds.length; i++) {
      const mat = this.clouds[i].material as THREE.MeshBasicMaterial;
      if (mat.map) {
        mat.map.offset.x += dt * (0.004 + i * 0.003);
        mat.map.offset.y += dt * 0.0015;
      }
      mat.color.setScalar(0.35 + day * 0.65);
    }

    // water shimmer
    const wmap = (this.world.materials.water as THREE.MeshLambertMaterial).map;
    if (wmap) {
      wmap.offset.x += dt * 0.025;
      wmap.offset.y += dt * 0.017;
    }

    // HUD clock
    const hours = Math.floor(((this.dayTime + 0.25) % 1) * 24);
    const mins = Math.floor((((this.dayTime + 0.25) % 1) * 24 - hours) * 60);
    this.ui.setTimeText(`☀ ${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`);
  }

  // ---------------- main loop ----------------

  private animate() {
    requestAnimationFrame(() => this.animate());
    const dt = Math.min(this.clock.getDelta(), 0.05);
    if (this.running && this.player) this.debug.update(dt);
    if (!this.running) {
      this.renderer.render(this.scene, this.camera);
      return;
    }

    if (!this.paused) {
      this.player.update(this.input, dt, this.camera, this.clock.elapsedTime);

      // step sounds
      const hv = Math.hypot(this.player.vel.x, this.player.vel.z);
      if (this.player.onGround && hv > 1) {
        this.stepDist += hv * dt;
        if (this.stepDist > 2.1) {
          this.stepDist = 0;
          this.sfx.step();
        }
      }

      if (this.player.pos.y < -12) {
        this.player.respawn();
        this.sfx.jump();
      }
    }

    this.world.update(dt);
    this.particles.update(dt);
    this.updateTnts(dt);
    this.updateFoams(dt);
    this.updateSky(this.paused ? 0 : dt);

    // camera follows player + bob
    const eye = new THREE.Vector3();
    this.player.eyePosition(eye);
    const bob = Math.sin(this.player.bobPhase * 2 * Math.PI) * 0.06 * this.player.bobAmount;
    const bobX = Math.cos(this.player.bobPhase * Math.PI) * 0.04 * this.player.bobAmount;
    // apply bob in camera-right direction
    const right = new THREE.Vector3();
    this.camera.getWorldDirection(right);
    right.cross(this.camera.up).normalize();
    eye.addScaledVector(right, bobX);
    if (this.shake > 0) {
      this.shake = Math.max(0, this.shake - dt * 1.6);
      eye.x += (Math.random() - 0.5) * this.shake * 0.5;
      eye.y += (Math.random() - 0.5) * this.shake * 0.5;
      eye.z += (Math.random() - 0.5) * this.shake * 0.5;
    }
    this.camera.position.set(eye.x, eye.y + bob, eye.z);

    // FOV: sprint / fly
    const wantFov = this.input.sprint && Math.hypot(this.player.vel.x, this.player.vel.z) > 5 ? 82 : 75;
    this.fovTarget += (wantFov - this.fovTarget) * Math.min(1, dt * 8);
    if (Math.abs(this.camera.fov - this.fovTarget) > 0.05) {
      this.camera.fov = this.fovTarget;
      this.camera.updateProjectionMatrix();
    }

    // targeting outline
    if (this.controls.isLocked) {
      const hit = this.targetHit();
      if (hit) {
        this.outline.visible = true;
        this.outline.position.set(hit.x + 0.5, hit.y + 0.5, hit.z + 0.5);
      } else {
        this.outline.visible = false;
      }
    } else {
      this.outline.visible = false;
    }
    this.updateLaser(dt);
    if (this.mode === 'dig' && this.hudOn) {
      this.digHud.update();
      this.updateRangeFinder();
    }

    this.renderer.render(this.scene, this.camera);
  }
}

function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 1;
}

// silence unused-import lint noise for constants used only in types
void HOTBAR;
void WORLD_SIZE;
void WORLD_HEIGHT;

new Game();
