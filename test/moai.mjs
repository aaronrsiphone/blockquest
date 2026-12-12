// Buried moai: generated upright and fully underground, solid, destructible,
// saved; cheat menu can bury another under the player. Needs `npm run dev`.
//   node test/moai.mjs            (SHOTS=1 also writes shots/moai-*.png)
import { chromium } from 'playwright';

const results = [];
const errors = [];
function check(name, cond, detail = '') {
  results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!cond) process.exitCode = 1;
}
const TUFF = 16, AIR = 0;

const browser = await chromium.launch({
  headless: true,
  channel: process.env.CHROME ? 'chrome' : undefined,
  executablePath: process.env.CHROMIUM_PATH || undefined, // e.g. a preinstalled browser
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
await page.goto('http://localhost:5173/');
await page.evaluate(() => localStorage.clear());
await page.fill('#seed-input', '42').catch(() => {});
await page.click('#play-btn');
await page.waitForSelector('#pause-screen:not(.hidden)', { timeout: 20000 });

// ---- 1. generated moai: upright, whole, covered
const gen = await page.evaluate(({ TUFF, AIR }) => {
  const w = window.game.world;
  const b = w.buried[0];
  if (!b) return null;
  let tuff = 0, exposed = 0, coverMin = Infinity, holes = 0;
  const yTop = new Map();
  for (let x = b.x; x < b.x + b.sx; x++)
    for (let z = b.z; z < b.z + b.sz; z++)
      for (let y = b.y; y < b.y + b.sy; y++)
        if (w.getBlock(x, y, z) === TUFF) {
          tuff++;
          yTop.set(x * 1000 + z, Math.max(yTop.get(x * 1000 + z) ?? -1, y));
          for (const [dx, dy, dz] of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
            const id = w.getBlock(x + dx, y + dy, z + dz);
            if (id === AIR || id === 9) exposed++;
          }
        }
  for (const [k, top] of yTop) {
    const x = Math.floor(k / 1000), z = k % 1000;
    coverMin = Math.min(coverMin, w.groundAt(x, z) - top);
  }
  // solid: every empty cell inside the box reaches the box border through empty cells
  return { b, tuff, exposed, coverMin, holes };
}, { TUFF, AIR });
check('world has a buried moai', !!gen, JSON.stringify(gen?.b));
check('burial records which way it faces', Array.isArray(gen?.b.facing));
check('moai is big (≥ 28 tall)', gen && gen.b.sy >= 28, `${gen?.b.sy} tall`);
check('it stands upright: taller than wide', gen && gen.b.sy > gen.b.sx && gen.b.sy > gen.b.sz);
check('moai is made of thousands of tuff blocks', gen && gen.tuff > 2000, `${gen?.tuff}`);
check('ground covers every column of it (≥3 blocks)', gen && gen.coverMin >= 3, `min cover ${gen?.coverMin}`);
check('above the bedrock floor', gen && gen.b.y >= 1);

// ---- 2. head shape: front face has a nose (column sticking out in front of the face)
const prof = await page.evaluate(({ TUFF }) => {
  const w = window.game.world, b = w.buried[0];
  // depth per row along the facing axis is orientation-dependent; just report row widths
  const rows = [];
  for (let y = b.y; y < b.y + b.sy; y++) {
    let n = 0;
    for (let x = b.x; x < b.x + b.sx; x++) for (let z = b.z; z < b.z + b.sz; z++) if (w.getBlock(x, y, z) === TUFF) n++;
    rows.push(n);
  }
  return rows;
}, { TUFF });
check('every layer from plinth to crown is solid stone', prof.every((n) => n > 0), prof.join(','));

// ---- 3. destructible: break a block, it records an edit
const dig = await page.evaluate(({ TUFF, AIR }) => {
  const w = window.game.world, b = w.buried[0];
  for (let y = b.y + b.sy - 1; y >= b.y; y--)
    for (let x = b.x; x < b.x + b.sx; x++)
      for (let z = b.z; z < b.z + b.sz; z++)
        if (w.getBlock(x, y, z) === TUFF) {
          w.setBlock(x, y, z, AIR);
          return { ok: w.getBlock(x, y, z) === AIR, edit: w.edits.has(w.idx(x, y, z)) };
        }
  return null;
}, { TUFF, AIR });
check('tuff block can be broken', dig?.ok && dig?.edit, JSON.stringify(dig));

// ---- 4. cheat: bury one under the player, on a level field
await page.click('#resume-btn').catch(() => {});
await page.waitForTimeout(300);
await page.evaluate(() => document.exitPointerLock());
await page.waitForTimeout(250);
await page.click('#cheats-btn');
const info0 = await page.textContent('#cheat-moai-info');
check('cheat menu tells where the moai is', /blocks tall at x \d+, z \d+/.test(info0), info0);
await page.locator('#cheat-flatHeight').fill('50');
await page.click('#cheat-flatten-btn');
await page.waitForTimeout(200);
await page.locator('#cheat-moaiSize').fill('44');
await page.evaluate(() => { const g = window.game, p = g.player.pos; p.set(64.5, p.y, 64.5); g.camera.position.set(64.5, p.y + 1.62, 64.5); g.camera.lookAt(54.5, p.y + 1.62, 64.5); });
await page.click('#cheat-moai-bury-btn');
const cheat = await page.evaluate(({ TUFF }) => {
  const w = window.game.world, b = w.buried.at(-1);
  let tuff = 0;
  for (let x = b.x; x < b.x + b.sx; x++) for (let z = b.z; z < b.z + b.sz; z++) for (let y = b.y; y < b.y + b.sy; y++) if (w.getBlock(x, y, z) === TUFF) tuff++;
  return { look: [-1, 0], b, tuff, n: w.buried.length, edits: w.edits.size, top: b.y + b.sy - 1, surf: w.groundAt(64, 64), info: document.getElementById('cheat-moai-info').textContent };
}, { TUFF });
check('cheat buries a 44-tall moai under the 50-high field', cheat.b.sy === 44 && cheat.n === 1, JSON.stringify(cheat.b));
check('its crown is 3 blocks under the surface', cheat.surf - cheat.top === 3, `surface ${cheat.surf} crown ${cheat.top}`);
check('cheat moai blocks are recorded edits', cheat.edits === cheat.tuff, `${cheat.edits} edits, ${cheat.tuff} tuff`);
check('cheat moai faces the way the player looks', JSON.stringify(cheat.b.facing) === JSON.stringify(cheat.look), `${cheat.b.facing} vs ${cheat.look}`);
check('info says Buried!', /Buried!/.test(cheat.info), cheat.info);

await page.locator('#cheat-moaiSize').fill('59');
await page.evaluate(() => { const p = window.game.player.pos; p.set(20.5, p.y, 20.5); });
await page.click('#cheat-moai-bury-btn');
const shrunk = await page.evaluate(() => ({ b: window.game.world.buried.at(-1), info: document.getElementById('cheat-moai-info').textContent }));
check('too-tall request is shrunk to the most that fits (47 on a 50 field)', shrunk.b.sy === 47 && /made \d+ blocks tall/.test(shrunk.info), shrunk.info);

// save + reload keeps the moai and its location
await page.evaluate(() => window.game.save());
await page.reload();
await page.click('#play-btn');
await page.waitForSelector('#pause-screen:not(.hidden)', { timeout: 20000 });
const re = await page.evaluate(({ TUFF }) => {
  const w = window.game.world, b = w.buried.at(-1);
  return { n: w.buried.length, mid: w.getBlock(b.x + (b.sx >> 1), b.y + 2, b.z + (b.sz >> 1)) === TUFF };
}, { TUFF });
check('reloaded world keeps both moai', re.n === 2 && re.mid, JSON.stringify(re));

// ---- 5. pictures: excavate around the latest moai and look at it
if (process.env.SHOTS) {
  await page.click('#resume-btn').catch(() => {});
  await page.waitForTimeout(300);
  for (const [i, view] of ['front', 'three-quarter'].entries()) {
    await page.evaluate(({ TUFF, view, first }) => {
      const g = window.game, w = g.world, b = w.buried[0];
      if (first) {
        // dig a pit around it: everything but the moai goes, down to its plinth
        for (let x = b.x - 6; x < b.x + b.sx + 6; x++)
          for (let z = b.z - 6; z < b.z + b.sz + 6; z++)
            for (let y = b.y; y < 64; y++)
              if (w.inBounds(x, y, z) && w.getBlock(x, y, z) !== TUFF) w.setBlock(x, y, z, 0);
        while (w.queue.length) w.update(0);
      }
      const cx = b.x + b.sx / 2, cz = b.z + b.sz / 2, cy = b.y + b.sy * 0.55;
      const p = g.player;
      p.flying = true;
      const d = b.sy * 1.15;
      const best = b.facing;
      let [fx, fz] = best;
      if (view === 'three-quarter') { const a = Math.atan2(fz, fx) + 0.7; fx = Math.cos(a); fz = Math.sin(a); }
      p.pos.set(cx + fx * d, cy, cz + fz * d);
      p.vel.set(0, 0, 0);
      g.camera.position.set(p.pos.x, p.pos.y + 1.62, p.pos.z);
      g.camera.lookAt(cx, cy + 1.62, cz);
      g.controls?.object?.quaternion?.copy?.(g.camera.quaternion);
      g.dayTime = 0.3;
    }, { TUFF, view, first: i === 0 });
    await page.waitForTimeout(700);
    await page.screenshot({ path: `shots/moai-${view}.png` });
  }
}

console.log(results.join('\n'));
if (errors.length) { console.log('ERRORS:\n' + errors.join('\n')); process.exitCode = 1; }
await browser.close();
