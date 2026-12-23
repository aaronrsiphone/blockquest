// A lake drains through a 5x5 opening into a deep 5x5 shaft (Aaron's laser
// test). Water should pour down the shaft wall as a waterfall, land, and
// fill the shaft from the bottom up until it is level with the lake, not
// bulge out sideways at the opening's height.
//   node test/water-channel.mjs [url] [sliceDir]
import { chromium } from 'playwright';
import fs from 'fs';

const url = process.argv[2] ?? 'http://localhost:8044/';
const sliceDir = process.argv[3];
const browser = await chromium.launch({ headless: true, executablePath: process.env.PW_CHROMIUM || undefined });
const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(url);
await page.fill('#seed-input', '42');
await page.click('#play-btn');
await page.waitForSelector('#pause-screen:not(.hidden)', { timeout: 60000 });
await page.evaluate(() => { window.requestAnimationFrame = () => 0; window.game.running = false; });

const results = [];
const check = (name, cond, extra = '') => {
  results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? ' (' + extra + ')' : ''}`);
  if (!cond) process.exitCode = 1;
};

// Solid stone block, then: lake x22-30 z24-32 y40-44 (sources), wall x31,
// shaft x32-36 z26-30 from y5 up to the sky, opening x31 z26-30 y40-44.
await page.evaluate(() => {
  const w = window.game.world;
  for (let x = 18; x <= 40; x++) for (let z = 20; z <= 36; z++) for (let y = 4; y < 64; y++)
    w.setBlock(x, y, z, y <= 50 ? 3 : 0);
  for (let x = 22; x <= 30; x++) for (let z = 24; z <= 32; z++) for (let y = 40; y <= 50; y++)
    w.setBlock(x, y, z, y <= 44 ? 9 : 0, true, y <= 44 ? 8 : 0);
  for (let x = 32; x <= 36; x++) for (let z = 26; z <= 30; z++) for (let y = 5; y <= 50; y++) w.setBlock(x, y, z, 0);
  for (let i = 0; i < 200 && w.waterQueue.size; i++) w.tickWater();
  window.measure = () => {
    let fallen = 0, floor = 0, bulge = 0, curtain = 0;
    for (let x = 32; x <= 36; x++) for (let z = 26; z <= 30; z++) for (let y = 5; y <= 50; y++) {
      if (w.getBlock(x, y, z) !== 9) continue;
      if (y < 40) fallen++;
      if (y === 5) floor++;
      if (y >= 40 && x >= 33) bulge++;
      if (x === 32 && y < 40) curtain++;
    }
    return { fallen, floor, bulge, curtain };
  };
  window.slice = () => {
    const S = 8, c = document.createElement('canvas');
    c.width = 23 * S; c.height = 50 * S;
    const g = c.getContext('2d');
    for (let x = 18; x <= 40; x++) for (let y = 4; y <= 53; y++) {
      const id = w.getBlock(x, y, 28), lv = w.getWaterLevel(x, y, 28);
      g.fillStyle = id === 0 ? '#e8eef2' : id === 9 ? (lv === 8 ? '#1f4fd1' : '#4fa3ff') : '#8a8478';
      g.fillRect((x - 18) * S, (53 - y) * S, S, S);
    }
    return c.toDataURL('image/png');
  };
});

const open = await page.evaluate(() => {
  const w = window.game.world;
  for (let z = 26; z <= 30; z++) for (let y = 40; y <= 44; y++) w.setBlock(31, y, z, 0); // cut the opening
  return true;
});
let t = 0;
const snaps = {};
for (const target of [10, 30, 60, 120]) {
  await page.evaluate((k) => { for (let i = 0; i < k; i++) window.game.world.tickWater(); }, target - t);
  t = target;
  snaps[t] = await page.evaluate(() => window.measure());
  if (sliceDir) {
    const d = await page.evaluate(() => window.slice());
    fs.writeFileSync(`${sliceDir}/t${String(t).padStart(3, '0')}.png`, Buffer.from(d.split(',')[1], 'base64'));
  }
}
console.log(open && JSON.stringify(snaps));
check('waterfall pours straight down, no bulge at the opening (3 s)', snaps[30].bulge === 0 && snaps[30].curtain >= 100, JSON.stringify(snaps[30]));
check('shaft fills from the bottom up (12 s)', snaps[60].floor === 25 && snaps[60].bulge === 0, JSON.stringify(snaps[60]));
check('shaft ends level with the lake (24 s)', snaps[120].fallen === 25 * 35 && snaps[120].bulge === 100, JSON.stringify(snaps[120]));
console.log(results.join('\n'));
console.log(errors.length ? 'ERRORS: ' + errors.join(' | ') : 'No console errors.');
await browser.close();
