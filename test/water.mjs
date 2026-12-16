// Water flow simulation test — finite flow design:
// sources are permanent; flowing water loses a level per block and only
// exists while fed, so cut-off flows recede and a hole under a lake makes a
// waterfall with bounded spread instead of an endless flood.
import { chromium } from 'playwright';

const SRC = 255; // WATER_SOURCE
const RANGE = 10; // FLOW_RANGE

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

// Helpers live in the page. (Manual ticks: headless runs the clock slowly,
// so we drive the simulation synchronously.)
await page.evaluate(({ SRC }) => {
  const w = window.game.world;
  window.T = {
    STONE: 3, AIR: 0, WATER: 9, SRC,
    tick(n) { for (let i = 0; i < n; i++) w.tickWater(); },
    settle(max = 400) {
      for (let i = 0; i < max; i++) { w.tickWater(); if (w.waterQueue.size === 0) return i; }
      return -1;
    },
    count(x0, x1, y0, y1, z0, z1) {
      let c = 0;
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++)
        if (w.getBlock(x, y, z) === 9) c++;
      return c;
    },
    // flowing (non-source) water only — natural lakes and the sea are sources
    countFlowing(x0, x1, y0, y1, z0, z1) {
      let c = 0;
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (let z = z0; z <= z1; z++)
        if (w.getBlock(x, y, z) === 9 && w.getWaterLevel(x, y, z) !== SRC) c++;
      return c;
    },
    // Clear a box to air, then lay a stone floor at y0.
    room(x0, x1, y0, y1, z0, z1) {
      for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++)
        for (let y = y0; y <= y1; y++) w.setBlock(x, y, z, y === y0 ? 3 : 0);
    },
  };
}, { SRC });

// 1. Spread on flat ground decays one level per block and stops at the range.
const flat = await page.evaluate(({ RANGE }) => {
  const w = window.game.world;
  T.room(30, 60, 40, 44, 30, 60);
  w.setBlock(45, 41, 45, 9, true, T.SRC);
  const settled = T.settle();
  const levels = [];
  for (let d = 0; d <= RANGE + 1; d++) levels.push(w.getWaterLevel(45 + d, 41, 45));
  return { settled, levels };
}, { RANGE });
const expect = [SRC, ...Array.from({ length: RANGE }, (_, i) => RANGE - i), 0];
check('flat spread decays and stops at range', JSON.stringify(flat.levels) === JSON.stringify(expect),
  `levels=${flat.levels.join(',')} settled=${flat.settled}`);

// 2. Plug the source -> the whole spill drains away.
const plug = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(45, 41, 45, 3);
  const settled = T.settle();
  return { settled, left: T.count(30, 60, 41, 44, 30, 60) };
});
check('plugging the source drains the spill', plug.left === 0, JSON.stringify(plug));

// 3. Basin with a source: fills, contained by walls.
const basin = await page.evaluate(() => {
  const w = window.game.world;
  const bx = 60, by = 50, bz = 60;
  for (let x = 0; x < 7; x++)
    for (let z = 0; z < 7; z++) {
      w.setBlock(bx + x, by, bz + z, 3);
      const wall = x === 0 || x === 6 || z === 0 || z === 6;
      w.setBlock(bx + x, by + 1, bz + z, wall ? 3 : 0);
    }
  w.setBlock(bx + 3, by + 1, bz + 3, 9, true, T.SRC);
  T.settle();
  return { inside: T.count(61, 65, 51, 51, 61, 65), outside: T.count(58, 68, 51, 51, 58, 68) - T.count(61, 65, 51, 51, 61, 65) };
});
check('basin filled, contained', basin.inside === 25 && basin.outside === 0, JSON.stringify(basin));

// 4. Punch a hole in the basin floor away from the source: water pours down
// the hole, but cells beyond the hole (fed only across it) dry up.
const hole = await page.evaluate(() => {
  const w = window.game.world;
  // narrow the basin to a 1-wide channel along x so the hole cuts it
  for (let x = 61; x <= 65; x++) for (let z = 61; z <= 65; z++) if (z !== 63) w.setBlock(x, 51, z, 3);
  w.setBlock(63, 51, 63, 0); // move source to channel end
  w.setBlock(61, 51, 63, 9, true, T.SRC);
  T.settle();
  const before = T.count(64, 65, 51, 51, 63, 63);
  w.setBlock(63, 50, 63, 0); // hole under channel cell 63
  T.settle();
  return { before, beyond: T.count(64, 65, 51, 51, 63, 63), pouring: w.getBlock(63, 49, 63) === 9 };
});
check('hole in floor drains water beyond it', hole.before === 2 && hole.beyond === 0 && hole.pouring, JSON.stringify(hole));

// 4b. Plug that channel's source -> the waterfall down the hillside drains.
const hill = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(61, 51, 63, 3);
  const settled = T.settle(800);
  return { settled, left: T.countFlowing(40, 86, 1, 62, 40, 86) };
});
check('plugging the channel drains the hillside waterfall', hill.left === 0, JSON.stringify(hill));

// 5. Lake bored from below: a waterfall into a cave, with bounded spread.
const lake = await page.evaluate(({ RANGE }) => {
  const w = window.game.world;
  // cave: stone-floored room at y=36 (well above sea level, so no ocean
  // leaks in); lake: 11x11 sources at y=44 in a walled basin on a slab at y=43
  T.room(4, 54, 36, 48, 4, 54);
  for (let x = 23; x <= 35; x++) for (let z = 23; z <= 35; z++) {
    w.setBlock(x, 43, z, 3);
    const wall = x === 23 || x === 35 || z === 23 || z === 35;
    w.setBlock(x, 44, z, wall ? 3 : 9, true, wall ? 0 : T.SRC);
  }
  T.settle();
  w.setBlock(29, 43, 29, 0); // laser through the lake bottom
  const settled = T.settle(800);
  const cave = T.count(4, 54, 37, 37, 4, 54);
  let far = 0;
  for (let x = 4; x <= 54; x++) for (let z = 4; z <= 54; z++)
    if (w.getBlock(x, 37, z) === 9 && Math.abs(x - 29) + Math.abs(z - 29) > RANGE) far++;
  const lakeLeft = T.count(24, 34, 44, 44, 24, 34);
  return { settled, cave, far, lakeLeft };
}, { RANGE });
check('bored lake floods cave only within range', lake.cave > 0 && lake.far === 0 && lake.settled >= 0, JSON.stringify(lake));
check('lake itself stays full', lake.lakeLeft === 121, `${lake.lakeLeft}/121`);

// 6. Plug the bore -> waterfall and cave puddle drain completely.
const unbore = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(29, 43, 29, 3);
  const settled = T.settle(800);
  return { settled, cave: T.count(4, 54, 37, 42, 4, 54) };
});
check('plugging the bore drains the cave', unbore.cave === 0, JSON.stringify(unbore));

// 7. Unfed mid-air water disappears.
const lone = await page.evaluate(() => {
  const w = window.game.world;
  w.setBlock(70, 55, 70, 9, true, 7);
  w.setBlock(70, 54, 70, 9, true, 7);
  T.settle();
  return T.count(70, 70, 20, 56, 70, 70);
});
check('unfed water dries up', lone === 0, `${lone} cells left`);

console.log(results.join('\n'));
console.log(errors.length ? 'ERRORS: ' + errors.join(' | ') : 'No console errors.');
await browser.close();
