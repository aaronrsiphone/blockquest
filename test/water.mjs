// Water flow simulation test — infinite-level design:
// unbounded same-level spread, containment, column dynamics, floods stay
// while connected to a source and drain once cut off, breach outflow. Ordered so quiet scenarios run before the
// breach flood saturates the update queue.
import { chromium } from 'playwright';

const browser = await chromium.launch({ headless: true, executablePath: process.env.PW_CHROMIUM || undefined });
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

// 6. Second source keeps the pool alive; filling one of two sources changes nothing.
const twoSources = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(63, 50, 63, 3); // close the floor hole again
  w.setBlock(61, 51, 61, 9, true, 8); // a second source in a corner
  for (let i = 0; i < 20; i++) w.tickWater();
  w.setBlock(63, 51, 63, 3); // fill the first source
  for (let i = 0; i < 40; i++) w.tickWater();
  let inside = 0;
  for (let x = 61; x <= 65; x++)
    for (let z = 61; z <= 65; z++) if (w.getBlock(x, 51, z) === 9) inside++;
  return inside;
});
check('pool stays while any source is connected', twoSources === 24, `${twoSources}/24 remain`);

// 6b. Fill the last source -> the cut-off pool drains completely.
const drained = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(61, 51, 61, 3);
  for (let i = 0; i < 40; i++) w.tickWater();
  let inside = 0;
  for (let x = 61; x <= 65; x++)
    for (let z = 61; z <= 65; z++) if (w.getBlock(x, 51, z) === 9) inside++;
  return inside;
});
check('pool drains once its last source is filled', drained === 0, `${drained} cells left`);

// 6c. Lake bored from below floods a cave level; plugging the bore drains the
// cave, top layer first, while the lake stays.
const cave = await page.evaluate(() => {
  const w = window.game.world;
  // cave: 21x21 room with a stone floor at y=36, 3 high (well above sea level)
  for (let x = 20; x <= 40; x++) for (let z = 20; z <= 40; z++)
    for (let y = 36; y <= 48; y++) {
      const wall = x === 20 || x === 40 || z === 20 || z === 40;
      w.setBlock(x, y, z, y === 36 || y >= 40 || (wall && y <= 39) ? 3 : 0);
    }
  // lake on top of the cave roof: 5x5 sources walled in at y=41
  for (let x = 27; x <= 33; x++) for (let z = 27; z <= 33; z++) {
    const wall = x === 27 || x === 33 || z === 27 || z === 33;
    w.setBlock(x, 41, z, wall ? 3 : 9, true, wall ? 0 : 8);
  }
  w.setBlock(30, 40, 30, 0); // laser through the lake bottom and cave roof
  let t = 0;
  for (; t < 400; t++) { w.tickWater(); if (w.waterQueue.size === 0) break; }
  const count = (y) => { let c = 0; for (let x = 21; x <= 39; x++) for (let z = 21; z <= 39; z++) if (w.getBlock(x, y, z) === 9) c++; return c; };
  const flooded = count(37);
  w.setBlock(30, 40, 30, 3); // plug the bore
  w.tickWater();
  const sinking = [];
  for (let i = 0; i < 60; i++) {
    w.tickWater();
    if (i < 6) sinking.push(`${count(37)}:L${w.getWaterLevel(25, 37, 25)}`);
  }
  let lake = 0;
  for (let x = 28; x <= 32; x++) for (let z = 28; z <= 32; z++) if (w.getWaterLevel(x, 41, z) === 8) lake++;
  return { flooded, after: count(37) + count(38) + count(39), lake, sinking: sinking.join(' ') };
});
check('bored lake floods the whole cave floor', cave.flooded === 19 * 19, `${cave.flooded}/${19 * 19}`);
check('plugging the bore drains the cave', cave.after === 0, `${cave.after} left; per tick cells:level ${cave.sinking}`);
check('lake stays full', cave.lake === 25, `${cave.lake}/25`);

// 7. Breach: break a wall block -> water flows out through the opening.
// (Runs last — the escaping flood saturates the update queue. Water pours
// down off the platform edge, so scan all heights below.)
const breach = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(63, 51, 63, 9, true, 8); // restore a source
  for (let i = 0; i < 20; i++) w.tickWater();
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
