# Proxy Climb

[Play Proxy Climb](https://jonatino.github.io/shootinggame/) or start the native Rust game with `cargo run --locked`. The desktop and WebAssembly builds share the same Volta stage, simulation, shaders, level, character models, sound effects and controls.

## Run locally

To play the packaged web build, serve the project root over HTTP.

```sh
python3 -m http.server 8080 --bind 127.0.0.1
```

Open [localhost:8080](http://127.0.0.1:8080/). The checked-in browser build runs without a Rust toolchain or access to the engine repository.

To build from source, use Rust 2024, CMake, a C/C++ toolchain and Git access to [Volta Engine](https://github.com/VoltaSoftware/volta-engine). The Cargo manifest and lockfile pin Volta and its wgpu patches. See the engine's [native prerequisites](https://github.com/VoltaSoftware/volta-engine/blob/29ff099d074722033b83fb898f81cb548f062f91/docs/platforms.md) for platform packages. With a sibling engine checkout and Bun you can also run `../volta-engine/volta run`.

## Controls

### Touchscreens

Tap **Play** in portrait or landscape. The controls stay clear of the screen cutout and home indicator.

| Action | Touch input |
| --- | --- |
| Move, sprint and climb | Drag on the lower left. Push the stick farther to sprint and run up walls. |
| Aim, shoot and zoom | Swipe on open space. Hold **Fire** and drag to keep aiming while shooting. Pinch on open space to zoom. |
| Jump, grab, vault and pull up | Tap **Jump**. Release the stick to hang, move sideways to traverse, or pull back to drop. |
| Hang from a ledge or descend | Face out and tap **Down** at the edge. Hold **Down** to climb down. |
| Switch weapons and use charges | Tap the arrows around the weapon name. Select **Charges**, tap **Plant** near a surface, then tap **Blast**. |
| Pick up items or enter a vehicle | Tap **Use**. Steer with the stick and tap **Exit** when stopped. |
| Brake or change altitude | Hold **Brake** in a car. In an aircraft, hold **Rise** to climb or **Down** to descend. |
| Pause, toggle sound and adjust settings | Tap the pause button at the top right. |

### Keyboard and mouse

Click Play or press Enter. Hold the right mouse button to look around when pointer lock is unavailable.

| Action | Input |
| --- | --- |
| Walk, sprint, jump | WASD, Shift, Space |
| Run up walls, vault low cover and pull onto ledges | Hold Shift+W toward the surface |
| Grab, vault or jump to a marked high edge | Space |
| Move up, sideways or diagonally while attached | W, A/D or both |
| Hang in place | Release movement |
| Boost up or pull over a lip | Space while climbing |
| Hang from an edge, descend, drop immediately | Face out and tap C, hold C, press S |
| Aim, fire, adjust camera distance | Mouse, left button, scroll wheel or − and = |
| Pistol, rifle, shotgun, machine RPG, A-10 cannon | 1–5 |
| Select charges, plant, detonate in order | 6, left button, F |
| Pick up health or a weapon, enter or exit a vehicle | E |
| Accelerate or reverse, steer, brake | W/S, A/D, Space |
| Fly forward or back, yaw, rise or descend | W/S, A/D, Space/Ctrl |
| Toggle sound, pause and change settings | M, Esc |

### Controller

Press Start or the bottom face button to play. Press Start to pause or resume. The HUD follows the last device you used.

| Action | Input |
| --- | --- |
| Move, sprint, look | Left stick, press left stick, right stick |
| Jump, climb up, brake or rise | Bottom face button |
| Grab a ledge or climb down | Right face button |
| Pick up an item, enter or exit a vehicle | Left face button |
| Fire or plant a charge, detonate | Right trigger, top face button |
| Switch weapons, adjust camera distance | D-pad left or right, D-pad up or down |
| Descend in an aircraft | Right shoulder |
| Toggle sound | Back |

### Climbing through damage

Aim toward the surface you want to climb. The gold marker and prompt show the available action. Keep holding Shift+W to chain a run, climb and pull-up. Release movement to hang, then use A/D to move around a corner. On a wall, W continues upward even after you release Shift. Firing suppresses automatic grabs when running into cover.

Blow an opening in the brick house and try climbing the exposed edges of the floors. For a slab above head height, press Space at the jump prompt and hold W to pull through. A normal sprint takes you underneath. Large pieces of rubble become usable as they settle. If your grip breaks or the piece falls away, look for a new surface.

## Build the web version

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.129 --locked
../volta-engine/volta run --web --port 8080
```

The Volta CLI builds into `web/pkg` and serves `web/index.html`. Run `tools/package-web.sh` with Bun installed to produce the release build. Commit the generated root `index.html`, `dist/game.js` and `dist/game_bg.wasm` together with runtime changes. The Pages workflow stages these files and the attribution notices without needing credentials for the private engine.

## Code and assets

- `src/lib.rs` connects the simulation to Volta input, rendering, audio and storage. Browser preferences use `proxy-climb.settings` and import the original `proxy-climb.settings.v1` key on first use.
- `src/touch.rs` tracks each finger and defines the control positions shared with `src/ui/mobile.rs`. Touchscreens start on Balanced graphics unless you already saved a preference.
- `src/game.rs`, `combat.rs` and `vehicle.rs` advance gameplay at 120 Hz. `voxel.rs`, `integrity.rs` and `physics.rs` handle edits, load transfer, collisions and fracture at 60 Hz. `effects.rs` controls particle emission and fire spread.
- `src/meshing.rs`, `render.rs` and `city.wgsl` turn dirty voxel chunks and instanced models into Volta mesh draws. `composite.wgsl` converts the blended scene to linear color for Volta. `animation.rs` solves both arms from the same weapon pose used to locate the muzzle. `ui.rs` draws the HUD and menus.
- `build.rs` compiles [the city sources](assets/city/) into a compressed level that Cargo embeds in both builds. The native build and all gameplay checks run without Node.js.
- The browser runs the Rust game as WebAssembly. The HTML loader starts the generated bindings in `dist/game.js`. Browser checks use Playwright.

### Editing the city and sounds

Change placements, body transforms, actor routes, pickups and vehicle specifications in `assets/city/layout.json`. Each grid has a byte offset into `voxels.bin`. The cell at `(x, y, z)` is at `offset + x + width * (z + depth * y)`. Zero is empty. Other bytes index `palette.json`, where each row holds the material ID and RGB values. Repeated props can share a range on disk. To give one prop its own shape, append a copy of its cells and change its offset.

`src/climbing.rs` probes the live voxel geometry, so changing the map requires no extra traversal data. `models.json.gz` contains gzip-compressed JSON with geometry, model templates and animation poses. Cargo validates the grid ranges, palette indices and climbing rigs and rebuilds on asset changes.

The game embeds 14 sound effects in `assets/sfx`, with additional Vorbis clips for quieter crashes, crumbling and glass breakage. To regenerate them with FFmpeg installed, run `cargo run --locked --example sounds -- assets/sfx`. Pass a different output directory to compare new effects before replacing the originals.

The Rust animation code blends clips from the original character rig and adjusts each grounded leg to the current surface. See the [comparison with the original game](PARITY.md) for reference measurements, differences and native performance data.

## Focused checks

```sh
cargo test --locked --lib regression::parity
cargo test --locked --lib regression::movement_and_fire
cargo test --locked --lib touch::tests::
cargo test --locked --lib regression::traversal
cargo test --locked --lib regression::tower_footing
cargo run --locked -- --smoke
npm run test:volta
```

The last command uses the [guarded browser harness](tests/README.md) and requires the Node dependencies and a supported browser. It checks the packaged WASM, saved settings, simulated pointer lock, pausing, fallback look and touch input. Keep browser checks serial. The CPU probes require no display or input device.
