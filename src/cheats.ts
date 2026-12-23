// Cheat menu settings: TNT blast radius, spray-foam radius, terrain
// flattening (height + surface material), buried figure size and the laser. Saved in localStorage.
import { BLOCKS, DIRT, GRASS, SAND, STONE } from './blocks';
import { WORLD_HEIGHT } from './worldgen';

const CHEATS_KEY = 'blockquest-cheats';

export const CHEAT_DEFAULTS = {
  tntRadius: 4.6,
  foamRadius: 2.48, // ≈ 64 blocks
  flatHeight: 32, // surface block y of a flattened world
  flatBlock: DIRT, // surface material of a flattened world
  moaiSize: 40, // longest side in blocks of a figure buried from the cheat menu
  statueLocked: false, // easy mode: the statue can't be damaged
  laser: false,
  laserPierce: false, // true: one shot vaporizes every block along the beam to the map edge
  rapidFire: true, // hold the button to keep firing
};

export const CHEAT_LIMITS = {
  tntRadius: { min: 1, max: 15, step: 0.1 },
  foamRadius: { min: 0.6, max: 10, step: 0.1 },
  flatHeight: { min: 0, max: WORLD_HEIGHT - 1, step: 1 },
  moaiSize: { min: 8, max: WORLD_HEIGHT - 5, step: 1 },
};

/** Blocks a flattened field can be made of. */
export const FLAT_BLOCKS = [DIRT, STONE, GRASS, SAND];

type NumericKey = keyof typeof CHEAT_LIMITS;

/** Block units a foam canister fills for a given radius: the volume of that sphere. */
export function foamVolumeFor(radius: number): number {
  return Math.max(1, Math.round((4 / 3) * Math.PI * radius ** 3));
}

export class Cheats {
  tntRadius = CHEAT_DEFAULTS.tntRadius;
  foamRadius = CHEAT_DEFAULTS.foamRadius;
  flatHeight = CHEAT_DEFAULTS.flatHeight;
  flatBlock: number = CHEAT_DEFAULTS.flatBlock;
  moaiSize = CHEAT_DEFAULTS.moaiSize;
  statueLocked = CHEAT_DEFAULTS.statueLocked;
  private lockBox!: HTMLInputElement;
  laser = CHEAT_DEFAULTS.laser;
  laserPierce = CHEAT_DEFAULTS.laserPierce;
  rapidFire = CHEAT_DEFAULTS.rapidFire;

  private inputs = {} as Record<NumericKey, HTMLInputElement>;
  private readouts = {} as Record<NumericKey, HTMLElement>;
  private laserBox!: HTMLInputElement;
  private pierceSelect!: HTMLSelectElement;
  private rapidBox!: HTMLInputElement;
  private blockSelect!: HTMLSelectElement;

  constructor() {
    try {
      const saved = JSON.parse(localStorage.getItem(CHEATS_KEY) || '{}');
      for (const k of Object.keys(CHEAT_LIMITS) as NumericKey[]) {
        const v = Number(saved[k]);
        if (Number.isFinite(v)) this[k] = clamp(v, CHEAT_LIMITS[k].min, CHEAT_LIMITS[k].max);
      }
      if (FLAT_BLOCKS.includes(saved.flatBlock)) this.flatBlock = saved.flatBlock;
      this.laser = saved.laser === true;
      this.laserPierce = saved.laserPierce === true;
      this.rapidFire = saved.rapidFire !== false;
      this.statueLocked = saved.statueLocked === true;
    } catch {
      /* ignore bad saved data */
    }
  }

  get foamVolume(): number {
    return foamVolumeFor(this.foamRadius);
  }

  /** Wire up the sliders, checkboxes and buttons in #cheat-panel. */
  bind(handlers: { onClick: () => void; onFlatten: () => void; onChange: () => void; onBuryMoai: () => void; onGotoMoai: () => void }) {
    for (const k of Object.keys(CHEAT_LIMITS) as NumericKey[]) {
      const input = document.getElementById(`cheat-${k}`) as HTMLInputElement;
      const lim = CHEAT_LIMITS[k];
      input.min = String(lim.min);
      input.max = String(lim.max);
      input.step = String(lim.step);
      input.addEventListener('input', () => {
        this[k] = Number(input.value);
        this.refresh();
        this.persist();
      });
      this.inputs[k] = input;
      this.readouts[k] = document.getElementById(`cheat-${k}-val`)!;
    }

    this.blockSelect = document.getElementById('cheat-flatBlock') as HTMLSelectElement;
    for (const id of FLAT_BLOCKS) {
      const opt = document.createElement('option');
      opt.value = String(id);
      opt.textContent = BLOCKS[id].name;
      this.blockSelect.appendChild(opt);
    }
    this.blockSelect.addEventListener('change', () => {
      this.flatBlock = Number(this.blockSelect.value);
      this.persist();
    });

    this.laserBox = document.getElementById('cheat-laser') as HTMLInputElement;
    this.laserBox.addEventListener('change', () => {
      this.laser = this.laserBox.checked;
      this.persist();
      handlers.onChange();
    });

    this.pierceSelect = document.getElementById('cheat-laserMode') as HTMLSelectElement;
    this.pierceSelect.addEventListener('change', () => {
      this.laserPierce = this.pierceSelect.value === 'pierce';
      this.persist();
    });
    this.rapidBox = document.getElementById('cheat-rapid') as HTMLInputElement;
    this.rapidBox.addEventListener('change', () => {
      this.rapidFire = this.rapidBox.checked;
      this.persist();
    });

    document.getElementById('cheat-flatten-btn')!.addEventListener('click', () => {
      handlers.onClick();
      handlers.onFlatten();
    });
    this.lockBox = document.getElementById('cheat-statueLocked') as HTMLInputElement;
    this.lockBox.addEventListener('change', () => {
      this.statueLocked = this.lockBox.checked;
      this.persist();
      handlers.onChange();
    });
    document.getElementById('cheat-moai-bury-btn')!.addEventListener('click', () => {
      handlers.onClick();
      handlers.onBuryMoai();
    });
    document.getElementById('cheat-moai-goto-btn')!.addEventListener('click', () => {
      handlers.onClick();
      handlers.onGotoMoai();
    });
    document.getElementById('cheat-reset-btn')!.addEventListener('click', () => {
      handlers.onClick();
      Object.assign(this, CHEAT_DEFAULTS);
      this.persist();
      this.refresh();
      handlers.onChange();
    });
    this.refresh();
  }

  private refresh() {
    for (const k of Object.keys(CHEAT_LIMITS) as NumericKey[]) {
      if (this.inputs[k]) this.inputs[k].value = String(this[k]);
    }
    if (this.readouts.tntRadius) this.readouts.tntRadius.textContent = `${this.tntRadius.toFixed(1)} blocks`;
    if (this.readouts.foamRadius)
      this.readouts.foamRadius.textContent = `${this.foamRadius.toFixed(1)} (${this.foamVolume} blocks)`;
    if (this.readouts.flatHeight) this.readouts.flatHeight.textContent = `${this.flatHeight} blocks high`;
    if (this.readouts.moaiSize) this.readouts.moaiSize.textContent = `${this.moaiSize} blocks`;
    if (this.blockSelect) this.blockSelect.value = String(this.flatBlock);
    if (this.laserBox) this.laserBox.checked = this.laser;
    if (this.lockBox) this.lockBox.checked = this.statueLocked;
    if (this.pierceSelect) this.pierceSelect.value = this.laserPierce ? 'pierce' : 'first';
    if (this.rapidBox) this.rapidBox.checked = this.rapidFire;
  }

  private persist() {
    localStorage.setItem(
      CHEATS_KEY,
      JSON.stringify({
        tntRadius: this.tntRadius,
        foamRadius: this.foamRadius,
        flatHeight: this.flatHeight,
        flatBlock: this.flatBlock,
        moaiSize: this.moaiSize,
        statueLocked: this.statueLocked,
        laser: this.laser,
        laserPierce: this.laserPierce,
        rapidFire: this.rapidFire,
      })
    );
  }
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}
