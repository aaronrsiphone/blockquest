// Dig Site mode: the hotbar becomes an archaeologist's tool palette.
//
// This module owns the tools, their settings (saved in localStorage), the
// palette, the settings card (bottom-right, shown only while you adjust a
// setting; Tab pins it), the range finder (bottom-left) and the statue damage
// counter. main.ts routes input here and performs the actions.
import { BLOCKS, BRICK, TNT, FOAM_CAN } from './blocks';
import { drawBlockIcon } from './textures';

export type Mode = 'sandbox' | 'dig';
export type ToolId = 'trowel' | 'brush' | 'brick' | 'snipe' | 'bore' | 'tnt' | 'foam' | 'tape';

export const TOOLS: { id: ToolId; name: string; hint: string }[] = [
  { id: 'trowel', name: 'Trowel', hint: 'Left-click: dig a block (reach 6)' },
  { id: 'brush', name: 'Brush', hint: 'Left-click: clear soil or rock (reach 6) · never touches the statue' },
  { id: 'brick', name: 'Survey brick', hint: 'Right-click: place brick · Left-click: pick up a brick' },
  { id: 'snipe', name: 'Laser · Snipe', hint: 'Left-click: vaporize the first block in range · Shift+wheel: range' },
  { id: 'bore', name: 'Laser · Bore', hint: 'Left-click: bore a tunnel along the crosshair · Shift+wheel: range · Alt+wheel: length · Q: width' },
  { id: 'tnt', name: 'TNT', hint: 'Right-click: place TNT · Left-click TNT: light it · Shift+wheel: blast radius' },
  { id: 'foam', name: 'Spray foam', hint: 'Right-click: place can · Left-click can: spray · Shift+wheel: volume' },
  { id: 'tape', name: 'Tape measure', hint: 'Left-click: point A, then point B · Right-click: clear' },
];

export const BORE_WIDTHS = [1, 3, 5];

const SETTINGS_KEY = 'blockquest-dig';
const LIMITS = {
  laserRange: { min: 4, max: 128, step: 1 },
  boreLength: { min: 1, max: 64, step: 1 },
  tntRadius: { min: 1, max: 15, step: 0.2 },
  foamRadius: { min: 0.6, max: 10, step: 0.1 },
};
type DialKey = keyof typeof LIMITS;

export class DigSettings {
  laserRange = 40;
  boreLength = 12;
  boreWidth = 3;
  rapidFire = false;
  spareStatue = true;
  tntRadius = 4.6;
  foamRadius = 2.48;

  constructor() {
    try {
      const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      for (const k of Object.keys(LIMITS) as DialKey[]) if (Number.isFinite(s[k])) this[k] = clamp(s[k], LIMITS[k].min, LIMITS[k].max);
      if (BORE_WIDTHS.includes(s.boreWidth)) this.boreWidth = s.boreWidth;
      if (typeof s.rapidFire === 'boolean') this.rapidFire = s.rapidFire;
      if (typeof s.spareStatue === 'boolean') this.spareStatue = s.spareStatue;
    } catch {
      /* ignore bad saved data */
    }
  }

  /** Step a dial up (+1) or down (-1); returns true if it changed. */
  nudge(k: DialKey, dir: number): boolean {
    const { min, max, step } = LIMITS[k];
    const v = clamp(Math.round((this[k] + dir * step) / step) * step, min, max);
    if (v === this[k]) return false;
    this[k] = +v.toFixed(2);
    this.persist();
    return true;
  }

  persist() {
    const { laserRange, boreLength, boreWidth, rapidFire, spareStatue, tntRadius, foamRadius } = this;
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ laserRange, boreLength, boreWidth, rapidFire, spareStatue, tntRadius, foamRadius }));
  }

  get foamVolume(): number {
    return Math.max(1, Math.round((4 / 3) * Math.PI * this.foamRadius ** 3));
  }
}

// ------------------------------------------------------------ icons ----

// 16×16 pixel art, drawn at 3×
const ART: Record<string, string[]> = {
  trowel: ['................', '..........6666..', '.........666666.', '........6666666.', '.......6666666..', '......666666....', '.....56666......', '....55..........', '...55...........', '..115...........', '.111............', '111.............', '11..............', '................', '................', '................'],
  brush: ['................', '..........88....', '.........8888...', '........888888..', '.......888888...', '......99999.....', '.....99999......', '....555.........', '...555..........', '..555...........', '.555............', '555.............', '55..............', '................', '................', '................'],
  snipe: ['................', '.......3........', '.......3........', '................', '...333.3.333....', '................', '.......3........', '.......3........', '................', '................', '........44444444', '...444444444....', '..4444444.......', '..44............', '................', '................'],
  bore: ['................', '33333333333333..', '33333333333333..', '33333333333333..', '................', '........44444444', '...444444444....', '..4444444.......', '..44............', '................', '................', '................', '................', '................', '................', '................'],
  // a ruler laid on the diagonal with tick marks, like a CAD "measure" icon
  tape: ['................', '...........22...', '..........2222..', '.........2022222', '........222022..', '.......2022222..', '......222022....', '.....2022222....', '....222022......', '...2022222......', '..222022........', '.2022222........', '.22022..........', '.2222...........', '..22............', '................'],
};
const COLORS: Record<string, string> = { '0': '#3a2a10', '1': '#7a5230', '2': '#e8c33a', '3': '#ff3030', '4': '#9aa3b5', '5': '#8b5a2b', '6': '#c8ccd4', '8': '#d9c27a', '9': '#555' };

function iconCanvas(tool: ToolId, atlas: HTMLCanvasElement): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = 48;
  c.height = 48;
  const blockFor: Partial<Record<ToolId, number>> = { brick: BRICK, tnt: TNT, foam: FOAM_CAN };
  const b = blockFor[tool];
  if (b !== undefined) {
    drawBlockIcon(c, BLOCKS[b].tiles, atlas);
    return c;
  }
  const ctx = c.getContext('2d')!;
  ART[tool].forEach((row, j) =>
    [...row].forEach((ch, i) => {
      if (COLORS[ch]) {
        ctx.fillStyle = COLORS[ch];
        ctx.fillRect(i * 3, j * 3, 3, 3);
      }
    }),
  );
  return c;
}

// -------------------------------------------------------------- HUD ----

export interface RangeReading {
  dist: number;
  x: number;
  y: number;
  z: number;
  name: string;
  /** y relative to the natural ground level of that column before any digging */
  vsGrade: number;
  grade: number;
  statue: boolean;
}

export class DigHud {
  selected = 0;
  private bar: HTMLElement;
  private slots: HTMLElement[] = [];
  private vals: HTMLElement[] = [];
  private nameEl: HTMLElement;
  private card: HTMLElement;
  private rf: HTMLElement;
  private dmg: HTMLElement;
  private hint: HTMLElement;
  private cardUntil = 0; // performance.now() time the card hides at
  pinned = false;
  private shown = false;

  private s: DigSettings;
  private onSelect: () => void;

  constructor(atlas: HTMLCanvasElement, s: DigSettings, onSelect: () => void) {
    this.s = s;
    this.onSelect = onSelect;
    const el = (id: string, cls = '') => {
      const d = document.createElement('div');
      d.id = id;
      d.className = cls + ' hidden';
      document.body.appendChild(d);
      return d;
    };
    this.bar = el('dig-bar');
    this.nameEl = el('dig-name');
    this.card = el('dig-card');
    this.rf = el('dig-rf');
    this.dmg = el('dig-damage');
    this.hint = document.getElementById('hud-hint')!;
    TOOLS.forEach((t, i) => {
      const slot = document.createElement('div');
      slot.className = 'dig-slot';
      slot.innerHTML = `<span class="num">${i + 1}</span><span class="val"></span>`;
      slot.prepend(iconCanvas(t.id, atlas));
      slot.addEventListener('click', () => this.select(i));
      this.bar.appendChild(slot);
      this.slots.push(slot);
      this.vals.push(slot.querySelector('.val')!);
    });
    this.select(0);
  }

  get tool(): ToolId {
    return TOOLS[this.selected].id;
  }

  show(on: boolean) {
    this.shown = on;
    for (const e of [this.bar, this.nameEl, this.rf, this.dmg]) e.classList.toggle('hidden', !on);
    this.card.classList.toggle('hidden', !on || !(this.pinned || this.cardOpen()));
    if (on) this.refresh();
  }

  select(i: number) {
    const n = TOOLS.length;
    this.selected = ((i % n) + n) % n;
    this.slots.forEach((s, j) => s.classList.toggle('selected', j === this.selected));
    this.nameEl.textContent = TOOLS[this.selected].name.toUpperCase();
    this.refresh();
    this.onSelect();
  }

  private cardOpen(): boolean {
    return performance.now() < this.cardUntil;
  }

  /** Something was adjusted: show the card for a few seconds. */
  poke() {
    this.cardUntil = performance.now() + 2500;
    this.refresh();
  }

  togglePin() {
    this.pinned = !this.pinned;
    this.cardUntil = 0;
    this.refresh();
  }

  /** Call every frame: hides the card once its time is up. */
  update() {
    if (this.cardUntil && !this.cardOpen()) {
      this.cardUntil = 0;
      this.refresh();
    }
  }

  refresh() {
    const s = this.s;
    const v: Record<ToolId, string> = {
      trowel: 'reach 6',
      brush: 'safe 🗿',
      brick: '∞',
      snipe: `${s.laserRange} m`,
      bore: `${s.boreLength}×${s.boreWidth}`,
      tnt: `r ${s.tntRadius.toFixed(1)}`,
      foam: `${s.foamVolume}`,
      tape: 'A→B',
    };
    TOOLS.forEach((t, i) => (this.vals[i].textContent = v[t.id]));
    if (this.shown) this.hint.textContent = TOOLS[this.selected].hint;
    this.card.innerHTML = this.cardHtml();
    this.card.classList.toggle('hidden', !this.shown || !this.cardHtml() || !(this.pinned || this.cardOpen()));
  }

  private cardHtml(): string {
    const s = this.s;
    const track = (v: number, k: DialKey) => {
      const f = ((v - LIMITS[k].min) / (LIMITS[k].max - LIMITS[k].min)) * 100;
      return `<div class="track"><div class="fill" style="width:${f}%"></div><div class="knob" style="left:calc(${f}% - 3px)"></div></div>`;
    };
    const row = (a: string, b: string) => `<div class="row"><span>${a}</span><b>${b}</b></div>`;
    const pin = this.pinned ? ' · 📌' : '';
    switch (this.tool) {
      case 'snipe':
        return `<h3>LASER · SNIPE${pin}</h3>${row('Range', `${s.laserRange} m`)}${track(s.laserRange, 'laserRange')}` +
          row('Hits', 'first block only') + row('Fire', s.rapidFire ? 'rapid (hold)' : 'single shot') +
          row('Spare statue', s.spareStatue ? 'ON' : 'OFF') + `<div class="keys">Shift+wheel range · R fire · X spare · Tab pin</div>`;
      case 'bore':
        return `<h3>LASER · BORE${pin}</h3>${row('Range', `${s.laserRange} m`)}${track(s.laserRange, 'laserRange')}` +
          row('Length', `${s.boreLength} blocks`) + track(s.boreLength, 'boreLength') +
          `<div class="row"><span>Width</span></div><div class="seg">${BORE_WIDTHS.map((w) => `<span class="${w === s.boreWidth ? 'on' : ''}">${w}×${w}</span>`).join('')}</div>` +
          row('Fire', s.rapidFire ? 'rapid (hold)' : 'single shot') + row('Spare statue', s.spareStatue ? 'ON' : 'OFF') +
          `<div class="keys">Shift+wheel range · Alt+wheel length · Q width · R fire · X spare · Tab pin</div>`;
      case 'tnt':
        return `<h3>TNT${pin}</h3>${row('Blast radius', `${s.tntRadius.toFixed(1)} blocks`)}${track(s.tntRadius, 'tntRadius')}<div class="keys">Shift+wheel radius · Tab pin</div>`;
      case 'foam':
        return `<h3>SPRAY FOAM${pin}</h3>${row('Volume', `${s.foamVolume} blocks`)}${track(s.foamRadius, 'foamRadius')}<div class="keys">Shift+wheel volume · Tab pin</div>`;
      default:
        return '';
    }
  }

  setRange(r: RangeReading | null, laserRange: number | null, tape: string | null) {
    if (!r) {
      this.rf.innerHTML = `<div><span class="big">—</span><span class="unit"> m</span> &nbsp;<b>sky</b></div>` + (tape ? `<div class="tape">${tape}</div>` : '');
      return;
    }
    const inR = laserRange !== null && r.dist <= laserRange;
    const laser = laserRange === null ? '' :
      `<div><span class="lbl">laser</span><span class="${inR ? 'ok' : 'no'}">${inR ? '● in range' : '○ out of range'}</span> (${laserRange} m)</div>`;
    const warn = r.statue && laserRange !== null && this.s.spareStatue ? `<div class="warn">⚠ STATUE · laser held (spare on)</div>` : '';
    this.rf.innerHTML =
      `<div><span class="big">${r.dist.toFixed(1)}</span><span class="unit"> m</span> &nbsp;<b>${r.name}</b></div>` +
      `<div><span class="lbl">target</span>x ${r.x} &nbsp;y ${r.y} &nbsp;z ${r.z}</div>` +
      `<div><span class="lbl">vs grade</span>${r.vsGrade >= 0 ? '+' : ''}${r.vsGrade} (grade y ${r.grade})</div>` +
      laser + warn + (tape ? `<div class="tape">${tape}</div>` : '');
  }

  setDamage(lost: number, total: number) {
    const pct = total ? ` (${((lost / total) * 100).toFixed(lost && lost / total < 0.001 ? 2 : 1)}%)` : '';
    this.dmg.innerHTML = `🗿 Statue damage: <b>${lost}</b> block${lost === 1 ? '' : 's'}${pct}`;
    this.dmg.classList.toggle('hurt', lost > 0);
  }

  flashDamage() {
    this.dmg.classList.remove('flash');
    void this.dmg.offsetWidth;
    this.dmg.classList.add('flash');
  }
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}
