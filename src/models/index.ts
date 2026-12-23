// Every figure that can be buried under a world. Baked by tools/stl-to-figure.mjs
// (glTF sources go through tools/gltf-to-stl.mjs first); see CREDITS.md.
import type { BakedFigure } from '../figures';
import MOAI from './moai';
import CAR from './car';
import TRUCK from './truck';
import MOTORCYCLE from './motorcycle';
import RUBBER_DUCK from './rubber-duck';
import RABBIT from './rabbit-sitting';
import RESTING_RABBIT from './rabbit-lying';
import HORSE from './horse';
import CHESS_KNIGHT from './chess-knight';
import HOUSE from './house';
import WIDE_HOUSE from './house-wide';
import SPACE_SHUTTLE from './space-shuttle';
import SHUTTLE_ORBITER from './shuttle-orbiter';
import LUNAR_MODULE from './lunar-module';
import FOX from './fox';
import FISH from './fish';
import SUNFLOWER from './sunflower';

export const FIGURES: BakedFigure[] = [
  MOAI, CAR, TRUCK, MOTORCYCLE, RUBBER_DUCK, RABBIT, RESTING_RABBIT, HORSE, CHESS_KNIGHT,
  HOUSE, WIDE_HOUSE, SPACE_SHUTTLE, SHUTTLE_ORBITER, LUNAR_MODULE, FOX, FISH, SUNFLOWER,
];

export { MOAI };
