// Dig Site mode: tool palette, lasers with range, bore along the crosshair,
// brush, bricks, tape, range finder, settings card, statue damage counter,
// indestructible-statue cheat. Needs `npm run dev`.
//   node test/digsite.mjs   (CHROMIUM_PATH=… for a preinstalled browser, SHOTS=1 for pictures)
import { chromium } from 'playwright';

const results = [];
const errors = [];
function check(name, cond, detail = '') {
  results.push(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`);
  if (!cond) process.exitCode = 1;
}
const B = { AIR: 0, STONE: 3, BRICK: 7, TNT: 12, BEDROCK: 13, TUFF: 16 };

const browser = await chromium.launch({
  headless: true,
  channel: process.env.CHROME ? 'chrome' : undefined,
  executablePath: process.env.CHROMIUM_PATH || undefined,
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
await page.goto('http://localhost:5173/');
await page.evaluate(() => localStorage.clear());
await page.reload();

// ---- mode choice on the start screen
await page.click('#mode-dig');
check('Dig Site button selected', await page.evaluate(() => document.getElementById('mode-dig').classList.contains('on') && window.game.mode === 'dig'));
await page.fill('#seed-input', 'dig');
await page.click('#play-btn');
await page.waitForSelector('#pause-screen:not(.hidden)', { timeout: 20000 });
const hud = await page.evaluate(() => ({
  bar: !document.getElementById('dig-bar').classList.contains('hidden'),
  hotbar: document.getElementById('hotbar').classList.contains('hidden'),
  slots: document.querySelectorAll('#dig-bar .dig-slot').length,
  vals: [...document.querySelectorAll('#dig-bar .val')].map((e) => e.textContent),
  card: document.getElementById('dig-card').classList.contains('hidden'),
  rf: !document.getElementById('dig-rf').classList.contains('hidden'),
  dmg: document.getElementById('dig-damage').textContent,
  mode: localStorage.getItem('blockquest-mode'),
}));
check('tool palette shown, block hotbar hidden', hud.bar && hud.hotbar);
check('8 tools', hud.slots === 8, hud.vals.join(' | '));
check('settings card hidden until you adjust something', hud.card);
check('range finder shown', hud.rf);
check('damage counter starts at 0', /Statue damage: 0 blocks/.test(hud.dmg), hud.dmg);
check('mode remembered', hud.mode === 'dig');

// ---- a flat stone field with a moai buried mid-map, facing +z
await page.click('#resume-btn').catch(() => {});
await page.evaluate(() => document.exitPointerLock());
await page.waitForTimeout(200);
await page.evaluate(() => {
  const g = window.game;
  g.world.applyFlat(40, 3);
  g.cheats.moaiSize = 30;
  g.player.pos.set(64.5, 41, 64.5);
  g.camera.position.set(64.5, 42.62, 64.5);
  g.camera.lookAt(64.5, 42.62, 80);
  g.buryMoaiHere();
});
const moai = await page.evaluate(() => window.game.world.buried.at(-1));
check('test moai buried', moai && moai.sy === 30, JSON.stringify(moai));

// helper: stand at (x,y,z) feet and look at a point
const aimFn = `(g, eye, at) => {
  g.player.pos.set(eye[0], eye[1] - 1.62, eye[2]);
  g.camera.position.set(...eye);
  g.camera.lookAt(...at);
  g.camera.updateMatrixWorld();
}`;

// ---- tool selection and dials
const dial = await page.evaluate(() => {
  const g = window.game;
  g.digHud.select(3); // snipe
  const r0 = g.dig.laserRange;
  g.digDial('shift', 1); g.digDial('shift', 1);
  const shown = !document.getElementById('dig-card').classList.contains('hidden');
  const card = document.getElementById('dig-card').textContent;
  g.digHud.select(4); // bore
  const l0 = g.dig.boreLength;
  g.digDial('alt', -1);
  return { r0, r1: g.dig.laserRange, shown, card, l0, l1: g.dig.boreLength, val: document.querySelectorAll('#dig-bar .val')[3].textContent, saved: JSON.parse(localStorage.getItem('blockquest-dig')) };
});
check('Shift+wheel turns the laser range up', dial.r1 === dial.r0 + 2, `${dial.r0} -> ${dial.r1}`);
check('adjusting shows the settings card', dial.shown && /LASER · SNIPE/.test(dial.card), dial.card.slice(0, 40));
check('Alt+wheel sets bore length', dial.l1 === dial.l0 - 1);
check('slot shows the dialed range', dial.val === `${dial.r1} m`, dial.val);
check('dig settings saved', dial.saved.laserRange === dial.r1);
await page.waitForTimeout(2800);
check('card hides again after a moment', await page.evaluate(() => document.getElementById('dig-card').classList.contains('hidden')));
const pinned = await page.evaluate(() => { const g = window.game; g.digHud.togglePin(); const a = !document.getElementById('dig-card').classList.contains('hidden'); g.digHud.togglePin(); return a; });
check('Tab pins the card', pinned);

// ---- snipe: range limits it; the statue is spared; bedrock stops it
const snipe = await page.evaluate(({ aim, B }) => {
  const g = window.game, w = g.world;
  const aimAt = eval(aim);
  g.digHud.select(3);
  g.dig.spareStatue = true;
  // a stone pillar 20 blocks away
  w.setBlock(64, 41, 100, B.STONE);
  aimAt(g, [64.5, 41.5, 80.5], [64.5, 41.5, 100.5]);
  g.dig.laserRange = 10; g.fireLaser();
  const outOfRange = w.getBlock(64, 41, 100);
  g.dig.laserRange = 25; g.fireLaser();
  const inRange = w.getBlock(64, 41, 100);
  return { outOfRange, inRange };
}, { aim: aimFn, B });
check('snipe does nothing beyond its range', snipe.outOfRange === B.STONE);
check('snipe vaporizes the first block in range', snipe.inRange === B.AIR);

// expose the moai's crown: dig a shaft over it and look down the shaft
const crown = await page.evaluate(({ aim, B }) => {
  const g = window.game, w = g.world, b = w.buried.at(-1);
  const aimAt = eval(aim);
  const cx = b.x + (b.sx >> 1), cz = b.z + (b.sz >> 1);
  let top = 0;
  for (let y = 63; y > 0; y--) if (w.getBlock(cx, y, cz) === B.TUFF) { top = y; break; }
  for (let y = top + 1; y <= 40; y++) w.setBlock(cx, y, cz, B.AIR);
  aimAt(g, [cx + 0.5, 46, cz + 0.5], [cx + 0.5, 0, cz + 0.5]);
  g.dig.laserRange = 40;
  g.dig.spareStatue = true;
  g.fireLaser();
  const spared = w.getBlock(cx, top, cz);
  g.updateRangeFinder();
  const rf = document.getElementById('dig-rf').textContent;
  g.dig.spareStatue = false;
  g.fireLaser();
  const cut = w.getBlock(cx, top, cz);
  return { top, spared, cut, rf, lost: w.statueLost, dmg: document.getElementById('dig-damage').textContent };
}, { aim: aimFn, B });
check('snipe spares the statue when "spare" is on', crown.spared === B.TUFF);
check('range finder names the statue and warns', /Tuff \(statue\)/.test(crown.rf) && /laser held/.test(crown.rf), crown.rf);
check('range finder shows grade', /vs grade/.test(crown.rf));
check('with spare off it cuts the statue', crown.cut === B.AIR);
check('damage counter counts it', crown.lost === 1 && /Statue damage: 1 block \(/.test(crown.dmg), crown.dmg);

// ---- bore: a tunnel along the crosshair (diagonal), floor untouched
const bore = await page.evaluate(({ aim, B }) => {
  const g = window.game, w = g.world;
  const aimAt = eval(aim);
  g.digHud.select(4);
  g.dig.boreWidth = 3; g.dig.boreLength = 12; g.dig.laserRange = 40; g.dig.spareStatue = true;
  // stand at x=20 above the field, look down at 45° toward +x
  aimAt(g, [20.5, 44.5, 20.5], [30.5, 34.5, 20.5]);
  const before = w.statueLost;
  g.fireLaser();
  let removed = 0, xs = [], ys = [];
  for (let x = 15; x < 45; x++) for (let z = 15; z < 26; z++) for (let y = 1; y <= 40; y++)
    if (w.getBlock(x, y, z) === B.AIR) { removed++; xs.push(x); ys.push(y); }
  return { removed, xMin: Math.min(...xs), xMax: Math.max(...xs), yMin: Math.min(...ys), yMax: Math.max(...ys), lost: w.statueLost - before };
}, { aim: aimFn, B });
check('bore cuts a 3-wide, 12-long tunnel', bore.removed >= 12 * 9 * 0.8 && bore.removed <= 12 * 9 * 2, `${bore.removed} blocks`);
check('bore follows the crosshair diagonally (not straight down)', bore.xMax - bore.xMin >= 8 && bore.yMax - bore.yMin >= 8, JSON.stringify(bore));

const floor = await page.evaluate(({ aim, B }) => {
  const g = window.game, w = g.world;
  const aimAt = eval(aim);
  g.digHud.select(4);
  g.dig.boreLength = 64; g.dig.boreWidth = 5;
  aimAt(g, [100.5, 44.5, 100.5], [100.5, 0, 100.5]);
  g.fireLaser();
  let floorOk = true, shaft = 0;
  for (let x = 97; x <= 104; x++) for (let z = 97; z <= 104; z++) {
    if (w.getBlock(x, 0, z) !== B.BEDROCK) floorOk = false;
    if (w.getBlock(x, 1, z) === B.AIR) shaft++;
  }
  return { floorOk, shaft };
}, { aim: aimFn, B });
check('bore straight down stops at the bedrock floor', floor.floorOk && floor.shaft >= 20, JSON.stringify(floor));

// ---- brush: soil and rock yes, statue no; brick tool; trowel
const hand = await page.evaluate(({ aim, B }) => {
  const g = window.game, w = g.world, b = w.buried.at(-1);
  const aimAt = eval(aim);
  const cx = b.x + (b.sx >> 1), cz = b.z + (b.sz >> 1);
  let top = 0;
  for (let y = 63; y > 0; y--) if (w.getBlock(cx, y, cz) === B.TUFF) { top = y; break; }
  // standing in the shaft, 3 above the statue, looking down
  aimAt(g, [cx + 0.5, top + 3.6, cz + 0.5], [cx + 0.5, 0, cz + 0.5]);
  g.digHud.select(1); // brush
  g.digPrimary();
  const brushStatue = w.getBlock(cx, top, cz);
  // brush on stone beside the field
  aimAt(g, [10.5, 42.5, 10.5], [10.5, 0, 10.5]);
  g.digPrimary();
  const brushStone = w.getBlock(10, 40, 10);
  // brick: place on the stone below, then pick it back up; can't pick up stone
  g.digHud.select(2);
  aimAt(g, [12.5, 44.6, 12.5], [12.5, 0, 12.5]);
  g.digSecondary();
  const placed = w.getBlock(12, 41, 12);
  g.digPrimary();
  const picked = w.getBlock(12, 41, 12);
  g.digPrimary();
  const stoneStays = w.getBlock(12, 40, 12);
  // trowel can break the statue (accidental damage)
  g.digHud.select(0);
  aimAt(g, [cx + 0.5, top + 3.6, cz + 0.5], [cx + 0.5, 0, cz + 0.5]);
  const lost0 = w.statueLost;
  g.digPrimary();
  return { brushStatue, brushStone, placed, picked, stoneStays, trowel: w.getBlock(cx, top, cz), lost: w.statueLost - lost0 };
}, { aim: aimFn, B });
check('brush never touches the statue', hand.brushStatue === B.TUFF);
check('brush clears rock and soil', hand.brushStone === B.AIR);
check('brick tool places a brick (right-click)', hand.placed === B.BRICK);
check('brick tool picks bricks back up', hand.picked === B.AIR);
check('brick tool leaves other blocks alone', hand.stoneStays === B.STONE);
check('trowel can damage the statue, and it is counted', hand.trowel !== B.TUFF && hand.lost === 1);

// ---- tape measure
const tape = await page.evaluate(({ aim }) => {
  const g = window.game;
  const aimAt = eval(aim);
  g.digHud.select(7);
  aimAt(g, [50.5, 45, 50.5], [50.5, 0, 50.5]); g.digPrimary();
  aimAt(g, [53.5, 45, 54.5], [53.5, 0, 54.5]); g.digPrimary();
  g.updateRangeFinder();
  return { rf: document.getElementById('dig-rf').textContent, line: g.tapeLine.visible };
}, { aim: aimFn });
check('tape measures A→B (3,0,4 → 5.0 m)', /A→B 5\.0 m · Δx 3 Δy 0 Δz 4/.test(tape.rf) && tape.line, tape.rf);

// ---- indestructible statue cheat (easy mode)
const locked = await page.evaluate(({ aim, B }) => {
  const g = window.game, w = g.world, b = w.buried.at(-1);
  const aimAt = eval(aim);
  document.getElementById('cheat-statueLocked').click();
  const on = g.cheats.statueLocked && w.statueLocked;
  const cx = b.x + (b.sx >> 1), cz = b.z + (b.sz >> 1);
  let top = 0;
  for (let y = 63; y > 0; y--) if (w.getBlock(cx, y, cz) === B.TUFF) { top = y; break; }
  const lost0 = w.statueLost;
  g.digHud.select(0);
  aimAt(g, [cx + 0.5, top + 3.6, cz + 0.5], [cx + 0.5, 0, cz + 0.5]);
  g.digPrimary();
  const trowel = w.getBlock(cx, top, cz);
  g.dig.spareStatue = false; g.digHud.select(4); g.dig.boreLength = 10;
  g.fireLaser();
  const bore = w.getBlock(cx, top, cz);
  g.dig.tntRadius = 4; g.explode(cx, top + 2, cz);
  let tuff = 0;
  for (let x = b.x; x < b.x + b.sx; x++) for (let z = b.z; z < b.z + b.sz; z++) for (let y = b.y; y < b.y + b.sy; y++) if (w.getBlock(x, y, z) === B.TUFF) tuff++;
  document.getElementById('cheat-statueLocked').click();
  return { on, trowel, bore, lost: w.statueLost - lost0, tuff, expected: b.blocks - lost0, off: !w.statueLocked };
}, { aim: aimFn, B });
check('cheat checkbox locks the statue', locked.on);
check('locked: trowel, bore and TNT leave it whole', locked.trowel === B.TUFF && locked.bore === B.TUFF && locked.lost === 0 && locked.tuff === locked.expected, JSON.stringify(locked));
check('unchecking unlocks it', locked.off);

// ---- save/reload keeps the damage count; sandbox mode still has the block hotbar
await page.evaluate(() => window.game.save());
const savedLost = await page.evaluate(() => window.game.world.statueLost);
await page.reload();
await page.click('#play-btn');
await page.waitForSelector('#pause-screen:not(.hidden)', { timeout: 20000 });
const re = await page.evaluate(() => ({ lost: window.game.world.statueLost, dmg: document.getElementById('dig-damage').textContent, mode: window.game.mode }));
check('damage count survives save + reload', re.lost === savedLost && re.mode === 'dig', `${re.lost} vs ${savedLost}`);
await page.click('#mode-switch-btn');
const sb = await page.evaluate(() => ({
  mode: window.game.mode,
  hotbar: !document.getElementById('hotbar').classList.contains('hidden'),
  bar: document.getElementById('dig-bar').classList.contains('hidden'),
  btn: document.getElementById('mode-switch-btn').textContent,
}));
check('pause menu switches to Sandbox: block hotbar back', sb.mode === 'sandbox' && sb.hotbar && sb.bar && /Dig Site/.test(sb.btn), JSON.stringify(sb));
await page.click('#mode-switch-btn');

if (process.env.SHOTS) {
  await page.click('#resume-btn').catch(() => {});
  await page.waitForTimeout(200);
  await page.evaluate(({ aim }) => {
    const g = window.game, aimAt = eval(aim);
    g.digHud.select(4);
    g.dig.boreLength = 14; g.dig.boreWidth = 3;
    g.digHud.poke();
    aimAt(g, [40.5, 44, 40.5], [52, 36, 44]);
    g.dayTime = 0.3;
  }, { aim: aimFn });
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'shots/digsite.png' });
}

check('no page errors', errors.length === 0, errors.join('; '));
console.log(results.join('\n'));
await browser.close();
