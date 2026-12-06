// Cheat menu: tweak TNT blast radius and spray-foam radius. Saved in localStorage.

const CHEATS_KEY = 'blockquest-cheats';

export const CHEAT_DEFAULTS = {
  tntRadius: 4.6,
  foamRadius: 2.48, // ≈ 64 blocks
};

export const CHEAT_LIMITS = {
  tntRadius: { min: 1, max: 15, step: 0.1 },
  foamRadius: { min: 0.6, max: 10, step: 0.1 },
};

type CheatKey = keyof typeof CHEAT_DEFAULTS;

/** Block units a foam canister fills for a given radius: the volume of that sphere. */
export function foamVolumeFor(radius: number): number {
  return Math.max(1, Math.round((4 / 3) * Math.PI * radius ** 3));
}

export class Cheats {
  tntRadius = CHEAT_DEFAULTS.tntRadius;
  foamRadius = CHEAT_DEFAULTS.foamRadius;

  private inputs = {} as Record<CheatKey, HTMLInputElement>;
  private readouts = {} as Record<CheatKey, HTMLElement>;

  constructor() {
    try {
      const saved = JSON.parse(localStorage.getItem(CHEATS_KEY) || '{}');
      for (const k of Object.keys(CHEAT_DEFAULTS) as CheatKey[]) {
        const v = Number(saved[k]);
        if (Number.isFinite(v)) this[k] = clamp(v, CHEAT_LIMITS[k].min, CHEAT_LIMITS[k].max);
      }
    } catch {
      /* ignore bad saved data */
    }
  }

  get foamVolume(): number {
    return foamVolumeFor(this.foamRadius);
  }

  /** Wire up the sliders and reset button in #cheat-panel. */
  bind(onClick: () => void) {
    for (const k of Object.keys(CHEAT_DEFAULTS) as CheatKey[]) {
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
    document.getElementById('cheat-reset-btn')!.addEventListener('click', () => {
      onClick();
      Object.assign(this, CHEAT_DEFAULTS);
      this.persist();
      this.refresh();
    });
    this.refresh();
  }

  private refresh() {
    for (const k of Object.keys(CHEAT_DEFAULTS) as CheatKey[]) {
      if (this.inputs[k]) this.inputs[k].value = String(this[k]);
    }
    if (this.readouts.tntRadius) this.readouts.tntRadius.textContent = `${this.tntRadius.toFixed(1)} blocks`;
    if (this.readouts.foamRadius)
      this.readouts.foamRadius.textContent = `${this.foamRadius.toFixed(1)} (${this.foamVolume} blocks)`;
  }

  private persist() {
    localStorage.setItem(CHEATS_KEY, JSON.stringify({ tntRadius: this.tntRadius, foamRadius: this.foamRadius }));
  }
}

function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v));
}
