// Water study: make a lake at a random spot, delete a random half of the
// solid blocks in the whole world, then step the water simulation and take
// screenshots of what the water does.
//
//   npx vite --port 5199 &           (or any server for the game)
//   node test/water-study.mjs [seed] [url]
//
// Screenshots + stats go to shots/water-study/. The game clock is stopped:
// the script steps the water itself, one tick = 0.2 s of game time (the
// game's WATER_TICK), and renders only the frames it saves.
import { chromium } from 'playwright';
import fs from 'fs';

const seed = Number(process.argv[2] ?? 7);
const url = process.argv[3] ?? 'http://localhost:5199/';
// CONTROL=1: after the deletion, empty the update queue and queue only the
// water cells, to see how water would move without the backlog of ~500k dry
// cells that the deletion queues (each one costs a slot of the 160 per tick).
const control = process.env.CONTROL === '1';
const outDir = new URL(`../shots/water-study${control ? '-control' : ''}/`, import.meta.url).pathname;
fs.mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PW_CHROMIUM || '/opt/pw-browsers/chromium',
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto(url);
await page.fill('#seed-input', String(seed)); // same world every run
await page.click('#play-btn');
await page.waitForSelector('#pause-screen:not(.hidden)', { timeout: 60000 });

// Stop the game loop and hide the menus; from here on we drive everything.
await page.evaluate(() => {
  window.requestAnimationFrame = () => 0;
  const g = window.game;
  g.running = false;
  const app = document.getElementById('app');
  for (const el of document.body.children) if (el !== app && el.tagName !== 'SCRIPT') el.style.display = 'none';
  for (const el of app.children) if (el.tagName !== 'CANVAS') el.style.display = 'none';
});

// Helpers installed in the page.
await page.evaluate((seed) => {
  let s = seed >>> 0;
  window.rng = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const w = window.game.world;
  w.statueLocked = false;
  window.flushChunks = () => {
    for (let n = 0; n < 1000 && w.queue.length; n++) w.update(0);
  };
  window.stats = () => {
    let water = 0, sources = 0, solid = 0, overAir = 0;
    const d = w.data, lv = w.waterLevel;
    for (let i = 0; i < d.length; i++) {
      if (d[i] === 9) { water++; if (lv[i] === 8) sources++; if (i % 64 > 0 && d[i - 1] === 0) overAir++; }
      else if (d[i] !== 0) solid++;
    }
    let lake = 0, under = 0;
    const L = window.lakeInfo;
    if (L) for (let x = L.cx - L.r; x <= L.cx + L.r; x++) for (let z = L.cz - L.r; z <= L.cz + L.r; z++) {
      if (Math.hypot(x - L.cx, z - L.cz) > L.r) continue;
      for (let y = 1; y <= L.top; y++) if (w.getBlock(x, y, z) === 9) (y >= L.top - 5 ? lake++ : under++);
    }
    return { water, sources, flowing: water - sources, solid, queued: w.waterQueue.size, draining: w.draining.size, waterOverAir: overAir, lakeCells: lake, waterUnderLake: under };
  };
  // Cross-section through the lake centre (x across, y up): what the 3D
  // views can't show is whether water falls into the holes underground.
  window.slice = () => {
    const L = window.lakeInfo, S = 6;
    const c = document.createElement('canvas');
    c.width = 128 * S; c.height = 64 * S;
    const g = c.getContext('2d');
    for (let x = 0; x < 128; x++)
      for (let y = 0; y < 64; y++) {
        const id = w.getBlock(x, y, L.cz), lv = w.getWaterLevel(x, y, L.cz);
        g.fillStyle = id === 0 ? '#e8eef2' : id === 9 ? (lv === 8 ? '#1f4fd1' : w.draining.has(w.idx(x, y, L.cz)) ? '#f08c2a' : '#4fa3ff') : id === 13 ? '#222' : '#8a8478';
        g.fillRect(x * S, (63 - y) * S, S, S);
      }
    g.strokeStyle = '#d33'; g.lineWidth = 2;
    g.strokeRect((L.cx - L.r) * S, (63 - L.top) * S, (2 * L.r + 1) * S, 6 * S);
    return c.toDataURL('image/png');
  };
  window.shot = (cams) =>
    cams.map(([px, py, pz, lx, ly, lz]) => {
      const g = window.game;
      g.camera.position.set(px, py, pz);
      g.camera.lookAt(lx, ly, lz);
      g.camera.updateMatrixWorld();
      g.renderer.render(g.scene, g.camera);
      return g.renderer.domElement.toDataURL('image/jpeg', 0.9);
    });
}, seed);

// 1. A lake at a random spot: a round basin dug into the terrain, filled
// with source water (the same kind worldgen lakes use), surface at ground level.
const lake = await page.evaluate(() => {
  const w = window.game.world;
  // Random spot on high ground (well above the sea at y = 24), so the lake
  // has somewhere to fall to once the ground under it is gone.
  let cx, cz, top, r, tries = 0;
  do {
    r = 9 + Math.floor(window.rng() * 4);
    cx = r + 4 + Math.floor(window.rng() * (128 - 2 * r - 8));
    cz = r + 4 + Math.floor(window.rng() * (128 - 2 * r - 8));
    top = w.groundAt(cx, cz);
  } while (top < 32 && ++tries < 500);
  const depth = 5;
  let cells = 0;
  for (let x = cx - r - 1; x <= cx + r + 1; x++)
    for (let z = cz - r - 1; z <= cz + r + 1; z++) {
      const d = Math.hypot(x - cx, z - cz);
      if (d > r + 1) continue;
      for (let y = top + 1; y < 64; y++) w.setBlock(x, y, z, 0); // clear above the surface
      if (d > r) { // a one-block stone rim so the lake holds before the deletion
        for (let y = top - 2; y <= top; y++) if (w.getBlock(x, y, z) === 0) w.setBlock(x, y, z, 3);
        continue;
      }
      const bottom = top - Math.round(depth * Math.sqrt(1 - (d / r) ** 2));
      for (let y = bottom; y <= top; y++) { w.setBlock(x, y, z, 9, true, 8); cells++; }
      if (w.getBlock(x, bottom - 1, z) === 0) w.setBlock(x, bottom - 1, z, 3);
    }
  let t = 0;
  for (; t < 300 && w.waterQueue.size; t++) w.tickWater(); // let any spill settle
  window.flushChunks();
  window.lakeInfo = { cx, cz, top, r };
  return { cx, cz, top, r, cells, settleTicks: t, queuedAfterSettle: w.waterQueue.size };
});
console.log('lake', JSON.stringify(lake));

const { cx, cz, top } = lake;
// Cameras stand on the world-centre side of the lake, looking at it.
const away = Math.atan2(cz - 64, cx - 64) + Math.PI; // direction from lake toward the centre
const ox = Math.cos(away), oz = Math.sin(away);
const cams = {
  high: [cx + ox * 30, top + 26, cz + oz * 30, cx, top - 6, cz],
  top: [cx + 0.5, top + 45, cz + 6, cx, top - 10, cz],
};
const camList = Object.entries(cams);
const log = [];
const save = async (label, tick) => {
  const st = await page.evaluate(() => window.stats());
  const imgs = await page.evaluate((c) => window.shot(c), camList.map(([, v]) => v));
  imgs.forEach((data, k) => {
    fs.writeFileSync(`${outDir}${label}-${camList[k][0]}.jpg`, Buffer.from(data.split(',')[1], 'base64'));
  });
  const sl = await page.evaluate(() => window.slice());
  fs.writeFileSync(`${outDir}${label}-slice.png`, Buffer.from(sl.split(',')[1], 'base64'));
  const row = { label, tick, seconds: +(tick * 0.2).toFixed(1), ...st };
  log.push(row);
  console.log(JSON.stringify(row));
};

await save('00-before', 0);

// 2. Delete a random half of the solid blocks across the whole world.
// The bedrock floor (y = 0) stays, so water has a floor to land on.
const removed = await page.evaluate(() => {
  const w = window.game.world;
  let removed = 0, kept = 0;
  for (let x = 0; x < 128; x++)
    for (let z = 0; z < 128; z++)
      for (let y = 1; y < 64; y++) {
        const id = w.getBlock(x, y, z);
        if (id === 0 || id === 9) continue;
        if (window.rng() < 0.5) { w.setBlock(x, y, z, 0); removed++; } else kept++;
      }
  window.flushChunks();
  return { removed, kept };
});
if (control)
  await page.evaluate(() => {
    const w = window.game.world;
    w.waterQueue.clear();
    for (let i = 0; i < w.data.length; i++) if (w.data[i] === 9) w.waterQueue.add(i);
  });
console.log('deleted', JSON.stringify(removed));

// 3. Step the water and photograph it at these game times.
const ticks = [0, 5, 25, 50, 150, 300, 600, 1500, 3000];
let tick = 0;
for (const [n, target] of ticks.entries()) {
  await page.evaluate((k) => { for (let i = 0; i < k; i++) window.game.world.tickWater(); }, target - tick);
  tick = target;
  await page.evaluate(() => window.flushChunks());
  await save(`${String(n + 1).padStart(2, '0')}-t${(tick * 0.2).toFixed(0)}s`, tick);
}

fs.writeFileSync(`${outDir}stats.json`, JSON.stringify({ seed, lake, removed, frames: log }, null, 2));
console.log(errors.length ? 'ERRORS: ' + errors.join(' | ') : 'No console errors.');
await browser.close();
