// Water flow simulation test — infinite-level design:
// unbounded same-level spread, containment, column dynamics, permanence
// (floods stay), breach outflow. Ordered so quiet scenarios run before the
// breach flood saturates the update queue.
import { chromium } from 'playwright';

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });

await page.goto('http://localhost:8044/');
await page.click('#play-btn');
await page.waitForSelector('#pause-screen:not(.hidden)', { timeout: 30000 });
await page.click('#resume-btn');
await page.waitForTimeout(1000);

const results = [];
const check = (name, cond, extra = '') => {
  results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' (' + extra + ')' : ''}`);
  if (!cond) process.exitCode = 1;
};

// Build basin + source, fill it. (Manual ticks: headless runs the clock
// ~6x slow, so we drive the simulation synchronously.)
await page.evaluate(() => {
  const w = window.game.world;
  const STONE = 3, AIR = 0, WATER = 9;
  const bx = 60, by = 50, bz = 60;
  for (let x = 0; x < 7; x++)
    for (let z = 0; z < 7; z++) {
      w.setBlock(bx + x, by, bz + z, STONE);
      const wall = x === 0 || x === 6 || z === 0 || z === 6;
      w.setBlock(bx + x, by + 1, bz + z, wall ? STONE : AIR);
    }
  w.setBlock(bx + 3, by + 1, bz + 3, WATER, true, 8);
  for (let i = 0; i < 15; i++) w.tickWater();
});

// 1. Spread: interior (5x5 = 25 cells) fills, nothing escapes the walls
const spread = await page.evaluate(() => {
  const w = window.game.world;
  let inside = 0, outside = 0;
  for (let x = 58; x <= 68; x++)
    for (let z = 58; z <= 68; z++) {
      if (w.getBlock(x, 51, z) === 9) {
        if (x >= 61 && x <= 65 && z >= 61 && z <= 65) inside++;
        else outside++;
      }
    }
  return { inside, outside };
});
check('basin filled, contained', spread.inside === 25 && spread.outside === 0, JSON.stringify(spread));

// 2. Levels: source stays 8; spread water is full level 7 everywhere
// (infinite level — no distance decay)
const levels = await page.evaluate(() => {
  const w = window.game.world;
  return {
    center: w.getWaterLevel(63, 51, 63),
    adjacent: w.getWaterLevel(62, 51, 63),
    corner: w.getWaterLevel(61, 51, 61),
  };
});
check(
  'infinite level (no decay)',
  levels.center === 8 && levels.adjacent === 7 && levels.corner === 7,
  `center=${levels.center} adjacent=${levels.adjacent} corner=${levels.corner}`
);

// 3. Unfed water over air falls away (origin vacated, water moves downward)
const lone = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(70, 55, 70, 9, true, 7); // isolated mid-air cell
  for (let i = 0; i < 3; i++) w.tickWater();
  let fellTo = -1;
  for (let y = 40; y <= 54; y++) if (w.getBlock(70, y, 70) === 9) fellTo = y;
  return { origin: w.getBlock(70, 55, 70), fellTo };
});
check('unfed water falls, vacates origin', lone.origin === 0 && lone.fellTo > 0, JSON.stringify(lone));

// 4. Isolated column drains top-down (all original positions vacated)
const column = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(70, 56, 72, 9, true, 7);
  w.setBlock(70, 55, 72, 9, true, 7);
  w.setBlock(70, 54, 72, 9, true, 7);
  for (let i = 0; i < 8; i++) w.tickWater();
  let remaining = 0;
  for (let y = 54; y <= 56; y++) if (w.getBlock(70, y, 72) === 9) remaining++;
  return remaining;
});
check('isolated column drains', column === 0, `${column} of 3 positions still wet`);

// 5. Source pours continuously through a hole punched in the floor
const pour = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(63, 50, 63, 0); // punch hole in basin floor under the source
  for (let i = 0; i < 10; i++) w.tickWater();
  let columnCells = 0;
  for (let y = 40; y <= 49; y++) if (w.getBlock(63, y, 63) === 9) columnCells++;
  return columnCells;
});
check('source pours through floor hole', pour >= 8, `${pour} falling cells`);

// 6. Permanence: remove the source -> the pool STAYS and self-heals
// (infinite-level water refills the removed cell from its neighbors)
const permanence = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(63, 51, 63, 0); // remove source cell
  for (let i = 0; i < 20; i++) w.tickWater();
  let inside = 0;
  for (let x = 61; x <= 65; x++)
    for (let z = 61; z <= 65; z++) if (w.getBlock(x, 51, z) === 9) inside++;
  return inside;
});
check(
  'pool stays after source removal (drains through floor hole, never empties)',
  permanence >= 24,
  `${permanence}/25 remain`
);

// 7. Breach: break a wall block -> water flows out through the opening.
// (Runs last — the escaping flood saturates the update queue. Water pours
// down off the platform edge, so scan all heights below.)
const breach = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(60, 51, 63, 0);
  for (let i = 0; i < 15; i++) w.tickWater();
  let escaped = 0;
  for (let x = 50; x <= 59; x++)
    for (let y = 15; y <= 51; y++)
      for (let z = 58; z <= 68; z++) if (w.getBlock(x, y, z) === 9) escaped++;
  return escaped;
});
check('water flows through breach', breach > 0, `${breach} cells outside`);

console.log(results.join('\n'));
console.log(errors.length ? 'ERRORS: ' + errors.join(' | ') : 'No console errors.');
await browser.close();
