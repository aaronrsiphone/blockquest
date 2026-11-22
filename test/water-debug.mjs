// Debug the drying stall: dump remaining water state after source removal.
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
// wait for fill
await page.waitForTimeout(12000);
const filled = await page.evaluate(() => {
  const w = window.game.world;
  let n = 0;
  for (let x = 61; x <= 65; x++)
    for (let z = 61; z <= 65; z++) if (w.getBlock(x, 51, z) === 9) n++;
  return n;
});
console.log('basin water after fill:', filled);

// remove source, then poll state every 3s
await page.evaluate(() => window.game.world.setBlock(63, 51, 63, 0));
for (let i = 0; i < 6; i++) {
  await page.waitForTimeout(3000);
  const state = await page.evaluate(() => {
    const w = window.game.world;
    const cells = [];
    for (let x = 58; x <= 68; x++)
      for (let z = 58; z <= 68; z++)
        for (let y = 45; y <= 55; y++)
          if (w.getBlock(x, y, z) === 9)
            cells.push(`${x},${y},${z}:L${w.getWaterLevel(x, y, z)}`);
    return { count: cells.length, sample: cells.slice(0, 12), queue: w.waterQueue.size };
  });
  console.log(`t+${(i + 1) * 3}s: water=${state.count} queue=${state.queue}`, state.sample);
}
await browser.close();
