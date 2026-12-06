// Spray foam + cheat menu tests: a canister fills a fixed number of block units
// (64 by default, set by the cheat-menu foam radius), never replacing solid blocks.
import { chromium } from 'playwright';

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto('http://localhost:8044/');
await page.click('#play-btn');
await page.waitForSelector('#pause-screen:not(.hidden)', { timeout: 30000 });
await page.click('#resume-btn');
await page.waitForTimeout(500);

const results = [];
const check = (name, cond, extra = '') => {
  results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' (' + extra + ')' : ''}`);
  if (!cond) process.exitCode = 1;
};
const FOAM = 15, FOAM_CAN = 14, STONE = 3, AIR = 0;

// 1. Open air: canister high in the sky expands to exactly 64 foam blocks.
const open = await page.evaluate(({ FOAM, FOAM_CAN, AIR }) => {
  const g = window.game, w = g.world;
  const [x, y, z] = [40, 55, 40];
  for (let dx = -6; dx <= 6; dx++) for (let dy = -6; dy <= 6; dy++) for (let dz = -6; dz <= 6; dz++) w.setBlock(x + dx, y + dy, z + dz, AIR);
  w.setBlock(x, y, z, FOAM_CAN);
  g.triggerFoam(x, y, z);
  for (let i = 0; i < 200; i++) g.updateFoams(0.05);
  let n = 0;
  for (let dx = -6; dx <= 6; dx++) for (let dy = -6; dy <= 6; dy++) for (let dz = -6; dz <= 6; dz++) if (w.getBlock(x + dx, y + dy, z + dz) === FOAM) n++;
  return { n, active: g.foams.length };
}, { FOAM, FOAM_CAN, AIR });
check('open air fills exactly 64 units', open.n === 64, `foam=${open.n}`);
check('expansion finishes', open.active === 0);

// 2. Small sealed box (3x3x3 = 27 interior): fills it completely, stone untouched.
const box = await page.evaluate(({ FOAM, FOAM_CAN, STONE, AIR }) => {
  const g = window.game, w = g.world;
  const [bx, by, bz] = [80, 52, 80];
  for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) for (let z = 0; z < 5; z++) {
    const wall = x === 0 || x === 4 || y === 0 || y === 4 || z === 0 || z === 4;
    w.setBlock(bx + x, by + y, bz + z, wall ? STONE : AIR);
  }
  w.setBlock(bx + 2, by + 1, bz + 2, FOAM_CAN);
  g.triggerFoam(bx + 2, by + 1, bz + 2);
  for (let i = 0; i < 200; i++) g.updateFoams(0.05);
  let foam = 0, stone = 0;
  for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) for (let z = 0; z < 5; z++) {
    const id = w.getBlock(bx + x, by + y, bz + z);
    if (id === FOAM) foam++; if (id === STONE) stone++;
  }
  return { foam, stone };
}, { FOAM, FOAM_CAN, STONE, AIR });
check('sealed cavity filled completely', box.foam === 27, `foam=${box.foam}`);
check('walls untouched', box.stone === 125 - 27, `stone=${box.stone}`);

// 3. TNT blast: touching canister (diagonal) is deleted; canister 2 blocks away is triggered.
const blast = await page.evaluate(({ FOAM, FOAM_CAN, AIR }) => {
  const g = window.game, w = g.world;
  const [x, y, z] = [20, 55, 100];
  for (let dx = -8; dx <= 8; dx++) for (let dy = -8; dy <= 8; dy++) for (let dz = -8; dz <= 8; dz++) w.setBlock(x + dx, y + dy, z + dz, AIR);
  w.setBlock(x + 1, y, z + 1, FOAM_CAN); // touching (diagonal)
  w.setBlock(x - 2, y, z, FOAM_CAN); // one space between
  g.foams = [];
  g.explode(x, y, z);
  const touching = w.getBlock(x + 1, y, z + 1);
  const triggered = g.foams.length;
  for (let i = 0; i < 200; i++) g.updateFoams(0.05);
  let n = 0;
  for (let dx = -8; dx <= 8; dx++) for (let dy = -8; dy <= 8; dy++) for (let dz = -8; dz <= 8; dz++) if (w.getBlock(x + dx, y + dy, z + dz) === FOAM) n++;
  return { touching, triggered, n };
}, { FOAM, FOAM_CAN, AIR });
check('touching canister deleted', blast.touching === AIR, `id=${blast.touching}`);
check('spaced canister triggered (only one)', blast.triggered === 1, `active=${blast.triggered}`);
check('triggered canister fills 64', blast.n === 64, `foam=${blast.n}`);

// 4. Player digs a 1x1 hole 3 deep, stands on the canister: the player is the
//    only way out, so the foam lifts them up and out, then spreads at the surface.
const hole = await page.evaluate(({ FOAM, FOAM_CAN, STONE, AIR }) => {
  const g = window.game, w = g.world, p = g.player;
  const [x, top, z] = [100, 40, 30]; // surface at y=top (stone below, air above)
  for (let dx = -8; dx <= 8; dx++) for (let dz = -8; dz <= 8; dz++)
    for (let y = top - 6; y < top + 12; y++) w.setBlock(x + dx, y, z + dz, y < top ? STONE : AIR);
  for (let y = top - 3; y < top; y++) w.setBlock(x, y, z, AIR);
  w.setBlock(x, top - 4, z, FOAM_CAN);
  p.pos.set(x + 0.5, top - 3, z + 0.5); p.vel.set(0, 0, 0); p.flying = false;
  g.foams = [];
  g.triggerFoam(x, top - 4, z);
  for (let i = 0; i < 400; i++) { g.updateFoams(1 / 60); }
  let n = 0;
  for (let dx = -8; dx <= 8; dx++) for (let dz = -8; dz <= 8; dz++)
    for (let y = top - 6; y < top + 12; y++) if (w.getBlock(x + dx, y, z + dz) === FOAM) n++;
  return { feet: p.pos.y, top, n, stuck: p.collides(p.pos.x, p.pos.y, p.pos.z) };
}, { FOAM, FOAM_CAN, STONE, AIR });
check('player lifted out of hole', hole.feet >= hole.top, `feetY=${hole.feet} surface=${hole.top}`);
check('player not inside blocks', !hole.stuck);
check('hole foam still uses all 64', hole.n === 64, `foam=${hole.n}`);

// 5. Player standing beside a canister in the open: foam goes around, no shove.
const around = await page.evaluate(({ FOAM, FOAM_CAN, STONE, AIR }) => {
  const g = window.game, w = g.world, p = g.player;
  const [x, y, z] = [100, 40, 100];
  for (let dx = -8; dx <= 8; dx++) for (let dz = -8; dz <= 8; dz++)
    for (let yy = y - 2; yy < y + 10; yy++) w.setBlock(x + dx, yy, z + dz, yy < y ? STONE : AIR);
  w.setBlock(x, y, z, FOAM_CAN);
  p.pos.set(x + 1.5, y, z + 0.5); p.vel.set(0, 0, 0);
  const before = p.pos.clone();
  g.foams = [];
  g.triggerFoam(x, y, z);
  for (let i = 0; i < 400; i++) g.updateFoams(1 / 60);
  let n = 0;
  for (let dx = -8; dx <= 8; dx++) for (let dz = -8; dz <= 8; dz++)
    for (let yy = y - 2; yy < y + 10; yy++) if (w.getBlock(x + dx, yy, z + dz) === FOAM) n++;
  return { moved: p.pos.distanceTo(before), n };
}, { FOAM, FOAM_CAN, STONE, AIR });
check('player with open paths is not shoved', around.moved === 0, `moved=${around.moved}`);
check('foam went around player (64)', around.n === 64, `foam=${around.n}`);

// 6. Cheats: bigger foam radius fills its sphere volume; bigger TNT radius digs further.
const cheat = await page.evaluate(({ FOAM, FOAM_CAN, STONE, AIR }) => {
  const g = window.game, w = g.world;
  g.foams = [];
  g.cheats.foamRadius = 4; // 4/3·π·4³ ≈ 268 blocks
  const [x, y, z] = [64, 50, 64];
  for (let dx = -10; dx <= 10; dx++) for (let dy = -10; dy <= 10; dy++) for (let dz = -10; dz <= 10; dz++) w.setBlock(x + dx, y + dy, z + dz, AIR);
  w.setBlock(x, y, z, FOAM_CAN);
  g.triggerFoam(x, y, z);
  for (let i = 0; i < 400; i++) g.updateFoams(1 / 60);
  let n = 0;
  for (let dx = -10; dx <= 10; dx++) for (let dy = -10; dy <= 10; dy++) for (let dz = -10; dz <= 10; dz++) if (w.getBlock(x + dx, y + dy, z + dz) === FOAM) n++;
  // TNT radius 8 inside solid stone: a block 7 away gets cleared
  g.cheats.tntRadius = 8;
  const [tx, ty, tz] = [30, 30, 30];
  for (let dx = -9; dx <= 9; dx++) for (let dy = -9; dy <= 9; dy++) for (let dz = -9; dz <= 9; dz++) w.setBlock(tx + dx, ty + dy, tz + dz, STONE);
  g.explode(tx, ty, tz);
  const far = w.getBlock(tx + 5, ty, tz), beyond = w.getBlock(tx + 9, ty, tz);
  g.cheats.foamRadius = 2.48; g.cheats.tntRadius = 4.6;
  return { n, expected: g.cheats.constructor.name && Math.round(4 / 3 * Math.PI * 64), far, beyond };
}, { FOAM, FOAM_CAN, STONE, AIR });
check('foam radius 4 fills sphere volume', cheat.n === cheat.expected, `foam=${cheat.n} expected=${cheat.expected}`);
check('TNT radius 8 clears 5 blocks out', cheat.far === AIR, `id=${cheat.far}`);
check('TNT radius 8 leaves 9 blocks out', cheat.beyond === STONE, `id=${cheat.beyond}`);

// 7. Cheat menu UI: C opens it; slider updates value.
await page.evaluate(() => { const g = window.game; g.showPause(true); g.showCheats(true); });
await page.locator('#cheat-tntRadius').fill('10');
const ui = await page.evaluate(() => ({ r: window.game.cheats.tntRadius, txt: document.getElementById('cheat-tntRadius-val').textContent, saved: localStorage.getItem('blockquest-cheats') }));
check('slider sets TNT radius', ui.r === 10, `r=${ui.r} label=${ui.txt}`);
check('cheats saved', /"tntRadius":10/.test(ui.saved || ''), ui.saved);
await page.locator('#cheat-foamRadius').fill('5');
await page.screenshot({ path: process.env.SHOT || '/dev/null' }).catch(() => {});

check('no page errors', errors.length === 0, errors.join('; '));
console.log(results.join('\n'));
await browser.close();
