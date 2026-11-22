// Debug drying stall WITH breach: full water state dump.
import { chromium } from 'playwright';

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto('http://localhost:8044/');
await page.click('#play-btn');
await page.waitForSelector('#pause-screen:not(.hidden)', { timeout: 30000 });
await page.click('#resume-btn');
await page.waitForTimeout(1000);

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
});
await page.waitForTimeout(12000);
console.log('filled:', await page.evaluate(() => {
  let n = 0;
  for (let x = 61; x <= 65; x++)
    for (let z = 61; z <= 65; z++) if (window.game.world.getBlock(x, 51, z) === 9) n++;
  return n;
}));

// breach like the real test
await page.evaluate(() => window.game.world.setBlock(60, 51, 63, 0));
await page.waitForTimeout(6000);
// remove source like the real test
await page.evaluate(() => window.game.world.setBlock(63, 51, 63, 0));

for (let i = 0; i < 7; i++) {
  await page.waitForTimeout(3000);
  const state = await page.evaluate(() => {
    const w = window.game.world;
    const cells = [];
    // interior + surroundings + everything below the platform
    for (let x = 50; x <= 70; x++)
      for (let z = 55; z <= 72; z++)
        for (let y = 15; y <= 55; y++)
          if (w.getBlock(x, y, z) === 9)
            cells.push([x, y, z, w.getWaterLevel(x, y, z)]);
    const interior = cells.filter((c) => c[1] === 51 && c[0] >= 61 && c[0] <= 65 && c[2] >= 61 && c[2] <= 65);
    return { total: cells.length, interior: interior.length, queue: w.waterQueue.size, sample: cells.slice(0, 15) };
  });
  console.log(
    `t+${(i + 1) * 3}s: total=${state.total} interior=${state.interior} queue=${state.queue}`,
    JSON.stringify(state.sample)
  );
}
await browser.close();
