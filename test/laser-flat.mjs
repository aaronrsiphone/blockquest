// Cheat menu: level field + laser.
import { chromium } from 'playwright';

const results = [];
const errors = [];
function check(name, cond, detail = '') {
  results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!cond) process.exitCode = 1;
}

// Uses the system Chrome when Playwright's own browser isn't installed (CHROME=1).
const browser = await chromium.launch({ headless: true, channel: process.env.CHROME ? 'chrome' : undefined });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('response', (r) => { if (r.status() >= 400) errors.push(`HTTP ${r.status()} ${r.url()}`); });
await page.goto('http://localhost:5173/');
await page.evaluate(() => localStorage.clear());
await page.click('#play-btn');
await page.waitForSelector('#pause-screen:not(.hidden)', { timeout: 20000 });
await page.click('#resume-btn');
await page.waitForTimeout(500);

// ---- 1. Level field via the cheat menu (Esc -> Cheats) ----
const openCheats = async () => {
  await page.evaluate(() => document.exitPointerLock());
  await page.waitForTimeout(250);
  await page.click('#cheats-btn');
  await page.waitForTimeout(100);
};
await openCheats();
await page.locator('#cheat-flatHeight').fill('20');
await page.selectOption('#cheat-flatBlock', '3'); // Stone
const settings = await page.evaluate(() => ({ h: window.game.cheats.flatHeight, b: window.game.cheats.flatBlock, txt: document.getElementById('cheat-flatHeight-val').textContent }));
check('flat height slider sets 20', settings.h === 20, JSON.stringify(settings));
check('surface material select sets Stone', settings.b === 3);
check('flat height readout', /20 blocks high/.test(settings.txt), settings.txt);

await page.click('#cheat-flatten-btn');
await page.waitForTimeout(300);
const flat = await page.evaluate(({ STONE, BEDROCK, AIR, WATER, GRASS, WOOD, LEAVES }) => {
  const g = window.game, w = g.world;
  let surface = 0, below = 0, above = 0, water = 0, trees = 0, bedrock = 0, total = 0;
  for (let x = 0; x < 128; x += 3) for (let z = 0; z < 128; z += 3) {
    if (w.getBlock(x, 20, z) === STONE) surface++;
    if (w.getBlock(x, 19, z) === STONE) below++;
    if (w.getBlock(x, 0, z) === BEDROCK) bedrock++;
    for (let y = 21; y < 64; y++) { if (w.getBlock(x, y, z) === AIR) above++; }
    for (let y = 0; y < 64; y++) {
      total++;
      const id = w.getBlock(x, y, z);
      if (id === WATER) water++;
      if (id === GRASS || id === WOOD || id === LEAVES) trees++;
    }
  }
  const cols = Math.ceil(128 / 3) ** 2;
  return {
    surface, below, bedrock, above, water, trees, total, cols,
    base: w.flat,
    playerY: g.player.pos.y, spawnY: g.player.spawnPoint.y,
    edits: w.edits.size,
    queued: w.queue.length,
  };
}, { STONE: 3, BEDROCK: 13, AIR: 0, WATER: 9, GRASS: 1, WOOD: 5, LEAVES: 6 });
check('surface everywhere is stone at y=20', flat.surface === flat.cols, `${flat.surface}/${flat.cols}`);
check('layer below surface is stone', flat.below === flat.cols);
check('bedrock floor kept', flat.bedrock === flat.cols);
check('nothing above the field', flat.above === flat.cols * 43, `${flat.above}`);
check('no water, grass or trees anywhere', flat.water === 0 && flat.trees === 0, `water=${flat.water} trees=${flat.trees}`);
check('flat base recorded', flat.base && flat.base.height === 20 && flat.base.block === 3, JSON.stringify(flat.base));
check('player set down on the field', Math.abs(flat.playerY - 21.01) < 0.01 && Math.abs(flat.spawnY - 21.01) < 0.01, `y=${flat.playerY}`);
check('no edits recorded for a fresh field (small save)', flat.edits === 0, `edits=${flat.edits}`);
check('all chunks rebuilt synchronously', flat.queued === 0);

// edits after flattening are stored relative to the field; restoring base block drops the edit
const rel = await page.evaluate(({ STONE, AIR }) => {
  const w = window.game.world;
  w.setBlock(10, 20, 10, AIR);
  const a = w.edits.size;
  w.setBlock(10, 20, 10, STONE);
  return { a, b: w.edits.size };
}, { STONE: 3, AIR: 0 });
check('digging the field records one edit', rel.a === 1, `edits=${rel.a}`);
check('refilling with base material drops the edit', rel.b === 0, `edits=${rel.b}`);

// save + reload keeps the flat world
await page.evaluate(() => window.game.save());
const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('blockquest_save_v1')));
check('save stores the flat base', saved.flat && saved.flat.height === 20 && saved.flat.block === 3, JSON.stringify(saved.flat));
check('save stays small', JSON.stringify(saved).length < 2000, `${JSON.stringify(saved).length} bytes`);
await page.reload();
await page.click('#play-btn'); // loads the saved world
await page.waitForSelector('#pause-screen:not(.hidden)', { timeout: 20000 });
const reloaded = await page.evaluate(({ STONE }) => {
  const w = window.game.world;
  return { flat: w.flat, s: w.getBlock(40, 20, 40), top: w.getBlock(40, 50, 40), n: w.chunkMeshes.length };
}, { STONE: 3 });
check('reloaded world is still the stone field', reloaded.flat?.height === 20 && reloaded.s === 3 && reloaded.top === 0, JSON.stringify(reloaded));

// height bounds: 0 and max
const bounds = await page.evaluate(() => {
  const el = document.getElementById('cheat-flatHeight');
  return { min: el.min, max: el.max, step: el.step };
});
check('height slider spans 0..max', bounds.min === '0' && bounds.max === '63' && bounds.step === '1', JSON.stringify(bounds));

// ---- 2. Laser ----
await openCheats();
await page.check('#cheat-laser');
const laserOn = await page.evaluate(() => ({ on: window.game.cheats.laser, cls: document.getElementById('crosshair').className, line: getComputedStyle(document.getElementById('crosshair'), '::before').backgroundColor, saved: localStorage.getItem('blockquest-cheats') }));
check('laser checkbox enables laser', laserOn.on === true);
check('crosshair turns red', /\blaser\b/.test(laserOn.cls) && laserOn.line === 'rgba(255, 40, 40, 0.95)', `${laserOn.cls} ${laserOn.line}`);
check('laser setting saved', /"laser":true/.test(laserOn.saved), laserOn.saved);

// Build a wall 30 blocks away (far beyond the 6-block reach) and aim at it.
const setup = await page.evaluate(({ STONE, TNT, FOAM_CAN, AIR }) => {
  const g = window.game, w = g.world, p = g.player;
  const [x, y, z] = [64, 21, 64];
  p.pos.set(x + 0.5, y, z + 0.5); p.vel.set(0, 0, 0); p.flying = true;
  // Two-block-thick stone wall at z+30..z+31, TNT and a foam can set into its front.
  for (let dx = -20; dx <= 20; dx++) for (let dy = 0; dy <= 6; dy++) for (let dz = 30; dz <= 31; dz++) w.setBlock(x + dx, y + dy, z + dz, STONE);
  w.setBlock(x + 3, y + 1, z + 30, TNT);
  w.setBlock(x - 3, y + 1, z + 30, FOAM_CAN);
  for (let dx = -20; dx <= 20; dx++) for (let dz = 0; dz <= 29; dz++) for (let dy = 1; dy <= 5; dy++) w.setBlock(x + dx, y + dy, z + dz, AIR);
  g.camera.position.set(x + 0.5, y + 1.62, z + 0.5);
  g.camera.lookAt(x + 0.5, y + 1.5, z + 30); // center of block (64, 22, 94)'s front face
  return { wall: w.getBlock(x, y + 1, z + 30), beyond: w.raycast(g.camera.position, g.camera.getWorldDirection(new THREE.Vector3()), 6) };
}, { STONE: 3, TNT: 12, FOAM_CAN: 14, AIR: 0 });
check('wall is out of normal reach', setup.wall === 3 && setup.beyond === null, JSON.stringify(setup));

await page.click('#cheat-back-btn');
await page.click('#resume-btn');
await page.waitForTimeout(400);
const beam = await page.evaluate(() => ({
  locked: document.pointerLockElement !== null,
  visible: window.game.laserBeam.visible,
  len: window.game.laserBeam.scale.y,
}));
check('beam visible when locked', beam.locked && beam.visible);
check('beam spans camera to the wall (~29.5)', beam.len > 28 && beam.len < 31, `len=${beam.len.toFixed(1)}`);

// fire one shot
const shot = await page.evaluate(() => {
  const g = window.game;
  const before = g.world.getBlock(64, 22, 94);
  g.fireLaser();
  return {
    before,
    after: g.world.getBlock(64, 22, 94),
    next: g.world.getBlock(64, 22, 94) === 0 ? g.world.raycast(g.camera.position, g.camera.getWorldDirection(new THREE.Vector3()), 400) : null,
    below: g.world.getBlock(64, 21, 94),
    dot: document.getElementById('crosshair-dot').className,
  };
});
check('laser vaporizes the distant block', shot.before === 3 && shot.after === 0, `${shot.before}->${shot.after}`);
check('only the block under the crosshair', shot.below === 3, `block below id=${shot.below}`);
check('beam now reaches the next block in line', shot.next && shot.next.z === 95, JSON.stringify(shot.next));
check('red dot flashes in the crosshair center', /\bhit\b/.test(shot.dot), shot.dot);
await page.waitForTimeout(500);
check('dot fades after the shot', await page.evaluate(() => !/\bhit\b/.test(document.getElementById('crosshair-dot').className)));
check('no 3D impact object (HUD dot only)', await page.evaluate(() => window.game.laserGlow === undefined && window.game.laserLight === undefined));

// TNT and foam cans go off from a distance
const chain = await page.evaluate(() => {
  const g = window.game, w = g.world, cam = g.camera, THREE = window.THREE;
  const aim = (x, y) => { cam.lookAt(x + 0.5, y + 0.5, 94); }; // block centers
  const dir = () => cam.getWorldDirection(new THREE.Vector3());
  aim(67, 22);
  const tntHit = w.raycast(cam.position, dir(), 400);
  g.fireLaser();
  const tntLit = g.tnts.length === 1 && w.getBlock(67, 22, 94) === 0;
  aim(61, 22);
  const foamHit = w.raycast(cam.position, dir(), 400);
  g.fireLaser();
  const foamOn = g.foams.length === 1 && w.getBlock(61, 22, 94) === 15;
  return { tntHit, tntLit, foamHit, foamOn };
});
check('laser ignites TNT 30 blocks away', chain.tntLit && chain.tntHit.x === 67, JSON.stringify(chain.tntHit));
check('laser sets off spray foam 30 blocks away', chain.foamOn && chain.foamHit.x === 61, JSON.stringify(chain.foamHit));

// no target: beam still draws, nothing crashes
const sky = await page.evaluate(() => {
  const g = window.game;
  g.camera.lookAt(g.camera.position.x, g.camera.position.y + 100, g.camera.position.z);
  g.fireLaser();
  return null;
});
await page.waitForTimeout(120); // let a frame draw the beam
const skyBeam = await page.evaluate(() => ({ len: window.game.laserBeam.scale.y }));
check('beam draws into the sky when nothing is hit', skyBeam.len > 200, `len=${skyBeam.len.toFixed(0)}`);

// real mouse click fires the laser (not the 6-block break)
await page.evaluate(() => {
  const g = window.game;
  g.camera.lookAt(64.5, 22.5, 94); // block (64, 22, 94) center
  for (let dz = 30; dz <= 31; dz++) for (let dy = 1; dy <= 5; dy++) g.world.setBlock(64, 21 + dy, 64 + dz, 3);
});
await page.mouse.down();
await page.waitForTimeout(60);
const held = await page.evaluate(() => ({ held: window.game.laserHeld, after: window.game.world.getBlock(64, 22, 94) }));
await page.waitForTimeout(400); // auto-fire while held drills into the wall
await page.mouse.up();
const drilled = await page.evaluate(() => ({ held: window.game.laserHeld, depth: [94, 95, 96].map((z) => window.game.world.getBlock(64, 22, z)) }));
check('mouse click fires the laser', held.held && held.after === 0, JSON.stringify(held));
check('holding the button keeps firing', drilled.depth[0] === 0 && drilled.depth[1] === 0, JSON.stringify(drilled.depth));
check('release stops firing', drilled.held === false);

// bedrock floor is laser-proof: straight down, first-block and pierce modes
const floor = await page.evaluate(({ AIR, BEDROCK }) => {
  const g = window.game, w = g.world;
  const at = (x, z) => {
    g.camera.position.set(x + 0.5, 30, z + 0.5);
    g.camera.lookAt(x + 0.5, 0, z + 0.5);
    g.camera.updateMatrixWorld();
  };
  const x = 40, z = 90;
  // dig a shaft down to y=1 so the next shot of a first-block laser would hit the floor
  for (let y = 1; y <= 20; y++) w.setBlock(x, y, z, AIR);
  at(x, z);
  g.cheats.laserPierce = false;
  g.fireLaser();
  const single = w.getBlock(x, 0, z);
  // pierce: everything down to the floor goes, the floor stays
  g.cheats.laserPierce = true;
  at(x + 3, z);
  g.fireLaser();
  let left = 0;
  for (let y = 1; y <= 20; y++) if (w.getBlock(x + 3, y, z) !== AIR) left++;
  const pierce = w.getBlock(x + 3, 0, z);
  g.cheats.laserPierce = false;
  return { single, pierce, left };
}, { AIR: 0, BEDROCK: 13 });
check('laser cannot cut the bedrock floor (first block)', floor.single === 13, JSON.stringify(floor));
check('pierce laser stops at the bedrock floor', floor.pierce === 13 && floor.left === 0, JSON.stringify(floor));

// laser off: crosshair white, beam hidden, left click breaks normally
await openCheats();
await page.uncheck('#cheat-laser');
const off = await page.evaluate(() => ({ on: window.game.cheats.laser, cls: document.getElementById('crosshair').className }));
check('unchecking hides the laser', off.on === false && !/\blaser\b/.test(off.cls), off.cls);

check('no page errors', errors.length === 0, errors.join('; '));
console.log(results.join('\n'));
await page.screenshot({ path: process.env.SHOT || '/dev/null' }).catch(() => {});
await browser.close();
