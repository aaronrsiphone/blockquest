# BLOCKQUEST

A Minecraft-inspired voxel sandbox built with Three.js + TypeScript + Vite.
All textures, sounds, and terrain are generated procedurally — zero external assets.

## Play

**Easiest (any machine):** after cloning the repo, run once:

```bash
./install.sh
```

That installs a **BLOCKQUEST** icon in your applications menu. Clicking it
starts a local server and opens the game in the browser. The repo ships a
pre-built `dist/`, so no Node.js is required to play — python3 is enough.

**Developers:**

```bash
npm install
npm run dev     # → http://localhost:5173
```

Production build: `npm run build` · Type check: `npx tsc --noEmit`

### Packaging (how the desktop icon works)

```bash
./install.sh                        # one-time setup on a new machine
./launch-blockquest.sh              # serves dist/ on :8044, opens browser
./launch-blockquest.sh --no-browser # just start the server
```

- `install.sh` — builds if needed, installs the applications-menu entry
- `serve.mjs` — zero-dependency Node static server for `dist/`
  (falls back to `python3 -m http.server` if Node is absent)
- `icons/blockquest-icon.png` — generated from the game's own hotbar art
  (regenerate with `node test/icon.mjs` while the game is served)

Note: saved worlds live in the browser's localStorage per address, so worlds
saved while playing on :8044 (the icon) are separate from :5173 (dev).

## Controls

| Input | Action |
|---|---|
| WASD | Move |
| Mouse | Look |
| Space / F | Jump (double-tap either: toggle flight) |
| Shift | Sprint (in flight: descend) |
| Left click | Break block (click TNT to ignite it!) |
| Right click | Place selected block |
| 1–9 / mouse wheel | Select hotbar block |
| Esc | Pause menu (Resume / Save World / Reset World) |
| C | Cheat menu (see below) |

## Dig Site mode

Pick **⛏️ Dig Site** on the start screen (or *Switch to Dig Site* on the pause
menu) to play as an archaeologist. The world is the same — the moai is still
somewhere under it, and finding it is up to you — but the hotbar becomes a
tool palette. Each slot shows its current setting.

| Key | Tool | Left click | Right click | Settings |
|---|---|---|---|---|
| 1 | Trowel | dig a block (reach 6) | | |
| 2 | Brush | clear soil or rock, never the statue | | |
| 3 | Survey brick | pick up a brick | place a brick | |
| 4 | Laser · Snipe | vaporize the first block in range | | Shift+wheel range |
| 5 | Laser · Bore | bore a square tunnel along the crosshair | | Shift+wheel range, Alt+wheel length, Q width 1/3/5 |
| 6 | TNT | light TNT (or dig) | place TNT | Shift+wheel blast radius |
| 7 | Spray foam | spray a can (or dig) | place a can | Shift+wheel volume |
| 8 | Tape measure | point A, then point B | clear | |

- Both lasers: **R** single shot / rapid fire, **X** spare the statue (on by
  default: the beam won't cut tuff). The beam stops at its range, and no laser
  can cut the bedrock floor.
- The **settings card** (bottom-right) appears while you change a setting and
  fades after a moment; **Tab** pins it open.
- The **range finder** (bottom-left) shows distance to whatever is under the
  crosshair, what it is, its coordinates, its height compared with the natural
  ground level there ("vs grade"), whether it is in laser range, and the tape
  measurement.
- The **statue damage** counter (top-right) counts statue blocks destroyed by
  any means and is saved with the world.
- Tool settings are remembered. Sandbox keeps its own cheat-menu settings.

## Cheat menu

Open with **C** (or *Cheats* on the pause menu). Settings are remembered.

- **TNT blast radius** and **spray foam radius** sliders
- **Level field:** pick a height from 0 to the world top and a surface
  material (Dirt, Stone, Grass, Sand), then press *Flatten terrain*. Every
  hill, tree, cave and lake is replaced by a flat field; you are set down on
  top of it. Like any other world change it is kept when you *Save World*.
- **Buried moai:** shows where this world's moai is, *Stand over the moai*
  teleports you onto the ground above its crown, and *Bury a moai under me*
  buries another one (height slider, 8–59 blocks) facing the way you look. If
  the ground isn't deep enough it is made as big as still fits.
- **Indestructible statue (easy mode):** while ticked, nothing can damage
  the statue — trowel, lasers, TNT, foam — handy for young archaeologists.
- **Red laser:** the crosshair turns red and a red beam runs from you to
  whatever is under the crosshair, at any distance. Click (or hold) to
  vaporize that block — anything but the bedrock floor, which stops the beam — or to set off TNT and spray foam
  cans from far away. A red dot flashes in the center of the crosshair on
  every shot.

## Features

- 128×128×64 seeded voxel world: hills, mountains, beaches, lakes, caves,
  coal & diamond ore, bedrock floor, and procedurally placed trees
- Chunked world storage (16×16 columns) with exposed-face-only BufferGeometry
  meshing, per-vertex ambient occlusion, and incremental chunk rebuilds
- First-person controller: AABB collision, gravity, sprinting, swimming,
  creative flight, camera bob, safe spawn, void respawn
- Block interaction via voxel DDA raycast (6-block range), wireframe target
  outline, break particles, placement blocked inside the player
- Explosive TNT: flashing fuse, ragged crater, chain reactions, camera shake
- Day/night cycle with sun, moon, stars, sunset tinting, and drifting
  pixel-art clouds
- Animated translucent water with lowered surface
- All 16×16 textures painted on Canvas into a nearest-filtered atlas
- Web Audio synthesized SFX: break, place, step, jump, fuse, explosion
- World persistence: seed + block edits + player position in localStorage
- Custom seeds from the start screen; Reset World for a fresh start
- **Flowing water (infinite-level):** dig into a lake or dam a stream and
  water flows into openings — it pours down holes, spreads across connected
  ground at its own level without limit, pools permanently, and drains
  slowly through holes in the bottom. Plug a waterfall's source and the
  falling column recedes top-down
- **Buried moai:** every world hides one big stone moai (Easter Island
  statue), standing upright with its crown 3 blocks under the most level dry
  ground that can cover it — usually 32–44 blocks tall. It is solid tuff, no
  cavities, so dig, blast or laser it out to uncover it. Its shape comes from
  Wikimedia Commons' `Moai.stl`, voxelized (see *Buried figures* below)
- "Update Game" button on the start screen runs `git pull` on the local
  repo (via the :8044 server) and reloads — pull new versions with one click

## Structure

```
src/
  main.ts      — game orchestration, sky/day-night, TNT, interaction, loop
  world.ts     — chunk storage, meshing + AO, DDA raycast
  worldgen.ts  — seeded terrain, caves, ores, trees, spawn finder
  player.ts    — physics, AABB collision, movement states
  textures.ts  — canvas texture atlas, water/cloud textures, hotbar icons
  blocks.ts    — block definitions
  noise.ts     — seeded value noise / fbm
  particles.ts — break & explosion particles
  audio.ts     — synthesized sound effects
  cheats.ts    — cheat menu settings (TNT/foam size, level field, moai, laser)
  digsite.ts   — Dig Site mode: tools, their settings, palette, card, range finder
  figures.ts   — buried figures: load/resample, turn, plan burial, bury
  models/      — baked voxel figures (generated by tools/stl-to-figure.mjs)
  debug.ts     — input/pointer-lock diagnostics
test/          — Playwright smoke tests + PNG pixel analysis
tools/         — stl-to-figure.mjs: bake an STL into a buried figure
```

## Buried figures

Any closed 3D mesh can become a buried figure. Bake it once, offline:

```bash
node tools/stl-to-figure.mjs Moai.stl src/models/moai.ts --name Moai \
     --height 64 --up z --front -y --source 'Wikimedia Commons "File:Moai.stl"'
```

The tool casts rays through the mesh to voxelize it (pass `--up`/`--front`
so it ends up upright and facing +z), fills any enclosed pockets so the figure
is solid, and writes a ~11 KB bitmask module. At runtime `loadFigure()`
resamples it to any height (a block is solid when at least half of the source
voxels under it are), `planBurial()` finds a spot where the ground covers
every column by at least 3 blocks, and the blocks are written as tuff.
Worldgen figures come from the seed (no save cost); cheat-buried ones are
saved as ordinary edits. `node test/moai.mjs` checks it all
(`CHROMIUM_PATH=…` to use a preinstalled browser, `SHOTS=1` to excavate it
and write `shots/moai-*.png`).

## Known limitations

- Finite 128×128 world (edges are walled; falling out respawns you)
- No block-drop/inventory economy — creative mode only
- No mobs, crafting, or survival mechanics
- Escape-to-pause relies on the browser's pointer-lock exit (standard behavior;
  headless test harnesss simulate it via `document.exitPointerLock()`)
