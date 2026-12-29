# Proxy Climb

[Play Proxy Climb](https://jonatino.github.io/shootinggame/) or start the native Rust game with `cargo run --locked`. The desktop and WebAssembly builds share the same Volta stage, simulation, shaders, level, character models, sound effects and controls.

## Run locally

To play the packaged web build, serve the project root over HTTP.

```sh
python3 -m http.server 8080 --bind 127.0.0.1
```

Open [localhost:8080](http://127.0.0.1:8080/). The checked-in browser build runs without a Rust toolchain or access to the engine repository.

To build from source, use Rust 2024, CMake, a C/C++ toolchain and Git access to [Volta Engine](https://github.com/VoltaSoftware/volta-engine). The Cargo manifest and lockfile pin Volta and its wgpu patches. See the engine's [native prerequisites](https://github.com/VoltaSoftware/volta-engine/blob/bbfbf9392a49b4c5e7da3e34fffc38c678b5b8d0/docs/platforms.md) for platform packages. With a sibling engine checkout and Bun you can also run `../volta-engine/volta run`.

## Controls

Click Play or press Enter. Hold the right mouse button to look around when pointer lock is unavailable.

| Action | Input |
| --- | --- |
| Move, sprint, jump or vault | WASD, Shift, Space |
| Grab and climb, traverse, climb down | Shift+W, A/D, C |
| Climb on top, descend or drop | Space, S |
| Aim, fire, adjust camera distance | Mouse, left button, scroll wheel |
| Pistol, rifle, shotgun, machine RPG, A-10 cannon | 1–5 |
| Select charges, plant, detonate in order | 6, left button, F |
| Collect health, enter or exit a vehicle | E |
| Accelerate or reverse, steer, brake | W/S, A/D, Space |
| Fly forward or back, yaw, rise or descend | W/S, A/D, Space/Ctrl |
| Toggle sound, pause and change settings | M, Esc |

## Build the web version

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.129 --locked
../volta-engine/volta run --web --port 8080
```

The Volta CLI builds into `web/pkg` and serves `web/index.html`. Run `tools/package-web.sh` with Bun installed to produce the release build. Commit the generated root `index.html`, `dist/game.js` and `dist/game_bg.wasm` together with runtime changes. The Pages workflow stages these files and the attribution notices without needing credentials for the private engine.

## Code and assets

- `src/lib.rs` connects the simulation to Volta input, rendering, audio and storage. Browser preferences reuse the original `proxy-climb.settings.v1` key.
- `src/game.rs`, `combat.rs` and `vehicle.rs` advance gameplay at 120 Hz. `voxel.rs`, `integrity.rs` and `physics.rs` handle edits, load transfer, collisions and fracture at 60 Hz.
- `src/meshing.rs`, `render.rs` and `city.wgsl` turn dirty voxel chunks and instanced models into Volta mesh draws. `animation.rs` samples the same poses for drawing and locating the weapon muzzle. `ui.rs` draws the HUD and menus.
- `assets/city.json.gz` contains the authored world, materials, climb graph, rigs, vehicles, enemies and pickups. Both builds embed it and the Vorbis effects at compile time.
- `reference.html`, `js/` and `voxel_physics.js` preserve the original game for asset conversion and comparisons. They are excluded from the deployed game. After editing the original level or models, run `npm ci` and `node tools/cook.cjs` from the project root. To regenerate effects from the original sound envelopes, run `node tools/sounds.cjs` with FFmpeg installed.

The port samples the original character rig into clips. Foot placement on uneven surfaces, debris trajectories, vehicle handling and lighting can differ from the original. The CPU probes in `src/regression.rs` check gameplay measurements and outcomes rather than exact frame or random-stream equality.

## Focused checks

```sh
cargo test --locked --lib regression::movement_and_fire
cargo test --locked --lib regression::traversal_summit
cargo test --locked --lib regression::tower_footing
cargo run --locked -- --smoke
npm run test:volta
```

The last command uses the [guarded browser harness](tests/README.md) and requires the Node dependencies and a supported browser. It checks the packaged WASM, saved settings, simulated pointer lock, pausing and fallback look. Keep browser checks serial. The CPU probes require no display or input device.
