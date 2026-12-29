# Proxy Climb on Volta

The native executable and the WebAssembly build both call `proxy_climb::run()`.
Volta owns the window, frame loop, GPU, input, audio and save slots. The browser
entry point loads the generated bindings and starts the same Rust stage.

| Source | Responsibility |
| --- | --- |
| `src/lib.rs` | Volta stage, input sampling, pause state, simulation clock, audio and saves |
| `src/pointer.rs` | Relative motion through SDL or browser APIs and pointer lock status |
| `build.rs`, `assets/city/`, `src/level.rs` | Validate and embed the city, then load the authored grids, poses, climb graph and spawns |
| `src/game.rs` | Player motion, collision, climbing, vaults, interactions and camera |
| `src/combat.rs` | Weapons, demolition charges, projectiles, enemies, damage and pickups |
| `src/vehicle.rs` | Entering, driving, flying, ramming and exiting vehicles |
| `src/voxel.rs` | Voxel queries, edits, destruction, splitting, fire and particles |
| `src/integrity.rs` | Transfer structural loads and break overstressed connections |
| `src/physics.rs` | Rigid body contacts, friction, impact damage and settling |
| `src/animation.rs` | Sample the rig and weapon muzzle from the same player pose |
| `src/meshing.rs`, `src/render.rs`, `src/city.wgsl` | Build voxel surfaces and render the scene with Volta mesh passes |
| `src/ui.rs` | HUD, pause menu and control and graphics preferences |

## Simulation and presentation

`ProxyClimb::update` reads Volta input once per frame. Each `Sim::tick` advances
gameplay by 1/120 s. Every second tick advances the voxel world by 1/60 s.
The stage caps catch-up at twelve steps and checks the elapsed time after each
step. Once the eight-millisecond budget is spent it keeps only the fractional
remainder. `Sim::present` uses that remainder to interpolate the player and
update the camera. CPU regression tests call the same simulation directly.

The character rig shares one mesh order across weapon poses. Each entry in
`leg_starts` locates a thigh, knee pad, shin, boot and sole in that order.
During rendering, each grounded leg probes the current surface beneath the
ankle. A two-bone solver adjusts the knee and ankle while preserving the gait
clip’s foot lift and toe roll.

## Voxel destruction

The [city format](README.md#editing-the-city-and-sounds) shares repeated voxel
shapes and model templates on disk. Each body owns its cells at runtime. Ray
queries walk occupied grids in local space, returning a body ID, cell index,
surface normal and distance. Tools and explosions edit those same cells.

The structural solver groups cells into 4×4×4 blocks and accumulates bond
strength across adjacent faces. Disconnected pieces inherit the parent body's
motion at their centres of mass. The renderer rebuilds dirty 16×16×16 chunks.
Greedy meshing combines faces with matching palette, scorch and corner
occlusion values. Glass uses a separate pass. The shader computes colour
variation in local cell coordinates so the pattern moves with each fragment.

## Controls and preferences

Escape, focus loss and losing an acquired pointer lock pause the stage and
clear input and pending simulation time. Play resumes explicitly. Right-drag
controls the camera when pointer lock is unavailable. Volta saves preferences
in the native settings slot or in browser storage under
`proxy-climb.settings.v1`. Graphics presets leave simulation timing unchanged.

See the [test guide](tests/README.md) for focused gameplay checks and the
mandatory browser input guard.
