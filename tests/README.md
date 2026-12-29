# Test harness

## Rust and Volta

Use a filtered CPU probe such as `cargo test --locked --lib regression::traversal_summit`
or `cargo test --locked --lib regression::tower_footing` for gameplay changes.
Repackage with `tools/package-web.sh` before running `npm run test:volta` for
the guarded browser smoke check. The default `openGamePage()` opens the
packaged WebAssembly game. Browser checks run serially with one worker.

## Original JavaScript reference

The original Node scenarios below support comparisons and asset conversion.
The older browser tests explicitly request `openGamePage({reference:true})`
to load `reference.html` with the original JavaScript instrumentation.

The default regression loop is deterministic and CPU-only. It loads the real
game scripts into a tiny synthetic world, replaces wall time and randomness,
and advances fixed ticks directly. It does not create WebGL, wait for animation
frames, or walk a player across the authored map to reach a test subject.

## Commands

The CPU suites run their test files in parallel, one process per file, through
`support/compact-reporter.mjs`: a passing run prints one line naming the three
slowest tests, and failures print in full.

- `npm test` — default tiny-world CPU regressions (about 3 s).
- `npm run test:file -- [--test-name-pattern=<regex>] <files>` — the same
  reporter for chosen files. Options go before the files.
- `npm run test:full` — full authored-world cooking and climb-graph integration,
  plus the skyscraper demolition in its own file so the two cooks overlap.
- `npm run test:browser` — rendering, mouse lock/fallback, pause, and settings checks.
- `npm run test:stress` — seeded full-world support failure, secondary blasts, and bounded rubble; records CPU timings in `test-results/astra-stress.json`.
- `npm run test:all` — every suite at once (about 6 s).

Browser tests and profiles draw on the GPU when one exists. Software
SwiftShader takes about a second per full-world frame or screenshot; set
`GAME_TEST_GPU=0` to force it.

- `npm run test:bench` — measured timings and comparison with the old
  30-minute-per-prompt loop.
- `npm run test:collapse-perf -- current - house` — guarded browser CPU/render
  profile of footing damage and a blast on the brick house, including the
  released sections, debris chips and fire.
  Use `chain` instead of `house` for six blasts and a much larger collapse.
  Use `npm run test:collapse-perf -- current - tower fixed120` to render the
  largest skyscraper losing its support course and taking six blasts over
  960 frames. This uses the same support and blast pattern as the CPU stress test.
  Append `realtime` to exercise normal animation-frame catch-up and record frame
  intervals. The default steps eight simulated seconds at a fixed display rate.
  Fixed samples disable the CPU catch-up budget inside the test page.
  The default runs two game ticks per frame and `fixed120` runs one.
  Real-time samples retain the budget.
  Replace `-` with a saved `voxel_physics.js` path for a before/after comparison.
  An optional final argument selects a saved `js/game-loop.js` as well.
  Profiles, frame samples and screenshots go to `test-results/collapse-<label>.*`.
- `npm run test:rapid-fire-perf -- current - fire` — ten seconds of rapid cannon
  fire and sweeping camera turns in a damaged full world at 1600 × 1000. Uses
  real animation frames and records simulation time and shots alongside frame,
  CPU and render timings, so slowing simulation cannot hide a regression. Use
  `look` instead of `fire` to measure camera turns without additional shots.
  Replace `-` with a saved source directory containing `voxel_physics.js` and
  `js/` for comparison. Profiles, samples and screenshots go to
  `test-results/rapid-<label>.*`. All input remains inside the guarded test page.
  Append `fixed` to replay 600 frames or use
  `npm run test:rapid-fire-perf -- current - fire fixed120` for 1,200 frames.
  Both run 1,200 game ticks with the catch-up budget disabled in the test page.
  Fixed runs drive idle sway from
  the replay tick so the muzzle follows the same path. In seeded browser runs
  Three.js uses a separate random sequence for rendering resources, keeping
  mesh allocations from changing shot spread or fracture seeds.

Use `fixed1000` in place of `fixed120` in either command to measure a 1 ms
submission budget. This renders 8,000 collapse frames or 10,000 rapid-fire
frames while still running 960 or 1,200 game ticks respectively. Each sample
includes a real render, including frames between ticks. The supplied time
step controls the replay and does not measure the monitor refresh rate.

Both browser profiles include median, p95, p99 and peak simulation time,
render submission time, combined work (`workMs`) and camera draw calls.
`overBudget` counts measured samples above `budgetMs` (1 ms in `fixed1000`,
8.33 ms in `fixed120`, 16.67 ms otherwise). Rigid bodies step at 60 Hz. The
120 Hz replay includes both solve and interpolation frames. The collapse profile
includes the first blast. Rapid fire excludes a half-second warm-up.
GPU completion and display pacing can add more time. Use the real-time
run to check actual frame intervals. When comparing builds, check the shot
count, simulated time and final state as well as the timing percentiles.

To investigate intermittent stalls, prefix either browser profile with
`GAME_TEST_TRACE=1`. For example, run
`GAME_TEST_TRACE=1 npm run test:rapid-fire-perf -- trace - fire fixed120`.
Each frame's `frameTrace` in the JSON includes elapsed time and Chromium
main-thread CPU time in milliseconds from the start of the replay step through
render submission. Subtract `drawTrace.threadMs` from `frameTrace.threadMs`
to isolate CPU work before drawing. `offThreadMs` estimates time blocked or
descheduled. `gcMs` and `commandWaitMs` measure overlapping garbage collection
and waits for command-buffer space or a reply on that thread. Nested events
in each category count once. These durations can overlap `offThreadMs`.
Use `wallStartMs` (Unix milliseconds) to correlate a frame with host logs.
When a monitored draw, upload or state change takes at least 1 ms, `slowGL`
identifies the longest such call. A thread can be interrupted inside any
call, so check both clocks before attributing a stall to WebGL.
This diagnostic adds overhead. Use untraced runs for performance comparisons.

The guarded `browser-voxel-draws.test.cjs` compares individual and grouped
draws in the same WebGL render target. It checks moving surfaces, actor
pivots, a batched parent with a transparent child, a material change,
a fresh cut, visibility changes, shadows and transparent effects interleaved
with other translucent meshes, allowing one level of rounding per color
channel. It also checks that the grouped path reduces
draw calls. WebGL2 reads a shared Float32 texture of per-part matrices. WebGL1 uses individual draws.

## Scenario rules

1. Use the CPU harness unless the behavior fundamentally belongs to WebGL, the
   DOM, pointer lock, or real browser event delivery.
2. Build the smallest world that can reproduce the behavior.
3. Place the player and subject directly at the interaction. A climbing test
   starts at the wall; a weapon test starts with its target in range.
4. Advance simulation ticks directly. Never use sleeps to represent gameplay.
5. Include the random seed in every scenario that uses randomness.
6. Browser tests must use `tests/browser/direct-control.js` to pause, place, and
   step the game. They must not spend frames walking to an unrelated subject.

Tests and browser-only controls live under `tests/`; no test branches are added
to production game files.

`voxel-engine-advanced.test.cjs` covers the destruction beyond craters and
connectivity: a blast in a sealed room empties its windows while an open-air
pane at the same range survives; one round shatters a whole pane but not its
neighbour; a shot barrel arms, detonates and chains to a neighbour within
reach; dropped concrete fractures while timber stays whole; a hollow section
pancakes from 20 m but not from 3 m; 160 t crushes timber posts but not brick
piers; dynamic props rest and are thrown by blasts; brittle rims throw ejecta;
explosions flash a light and scorch the ground. The gameplay suite plants
demolition charges, rides one on a moving crate and checks the firing sequence.
The full-world suite cuts a skyscraper's footing with charges and requires
every upper tier to come down.

`voxel-engine-impact.test.cjs` checks that a chipped column can buckle before
a round penetrates it and that damage on both sides of a joint counts once.
It measures linear and angular momentum across a moving beam fracture and
compares blast response behind a solid wall, an off-centre hole and a wider
opening. A sealed room isolates the pressure wave from the direct blast.

Vehicle scenarios cover car, truck and Warthog acceleration, steering, braking,
reverse, airborne gravity, swept impacts against thin solid walls, breaching a
voxel wall, and safe entry/exit and respawn. Vehicles are legacy OBB bodies:
they collide with the merged static voxel boxes, ram with an energy-scaled voxel
bore, and push loose voxel bodies through the engine's external-body contacts.
They cannot be retired into the debris budget. The guarded
browser replay checks the authored fleet and keyboard interaction, and saves
`test-results/vehicles.png`.

The military fleet adds Humvee, Bradley and Abrams driving checks, Black Hawk
and F-35B assisted-flight takeoff/landing and swept-wall checks, and seated
operator/steering alignment for every vehicle. Aircraft use Space to rise and
Ctrl to descend, W/S for forward/reverse thrust and A/D for yaw. E exits only
after landing. Military dimensions and handling are tuned for the game; mounted
weapons are decorative. The guarded browser replay also saves
`test-results/military-fleet.png`.
Track tests also check opposite belt travel during pivot turns. Flight checks
cover engine spool-up and automatic F-35 landing-gear retraction/deployment.
The culling test checks every military voxel against its assembly's bounding
sphere and compares each batched belt cell with the individual link transform.
The shadow test checks that a vehicle outside the camera view can still cast
onto a visible surface and that the render pass restores its visibility.
The browser replay saves close-up Humvee, Abrams, Black Hawk and F-35 views.
Military visual regressions require the old solid drawing surfaces to be hidden
and 6,000–25,000 exposed voxel instances per model, with a maximum 10 cm cell
size. Finer wheels, controls, track links and turrets remain attached to their
animated assemblies. These are render voxels; rigid-body simulation remains at
vehicle scale to keep world collisions affordable.

`createRuntime({gameplay:true,seed})` loads the real combat, character, HUD, actors,
and fixed game loop into the tiny world. This covers firing cadence across display
rates, capsule hits and cover, rocket ballistics, respawn, and stall handling
without cooking the authored map. Movement scenarios cover ceilings, thin landing
platforms, air momentum, held jumps, and the existing traversal behavior.
Synthetic physics costs also verify that the frame CPU budget yields after
complete fixed ticks and discards overdue work without banking a catch-up burst.

The physics-refinement scenarios cover camera wall retraction, slope and
headroom limits, audio/randomness isolation, projectile visual recycling, pickup
reach and visibility, and prevention of destroyed building voxels regenerating
from resting chips. Long diagonal shots are checked against exhaustive hits.
Moving targets use their current physics pose between visual updates.

The voxel engine tests use `tests/support/voxel-runtime.cjs` to load a
fresh engine instance (`subject`) beside the tiny world, with optional sandbox
probes. One probe disables sleeping, which proves that piles come to rest through
contact forces alone.

- **Dynamics:**
  - ballistic flight and torque-free spin
  - mass, centre of mass and the inertia tensor against the analytic box
  - a dropped block resting flat and sleeping
  - a tumbling body settling on a face
  - a three-block stack with sleeping disabled
  - Coulomb sliding distance
  - a ledge shot out from under a resting block
  - a 40 m/s body against a 25 cm wall
  - momentum conservation between airborne bodies
  - blast pressure waking rubble
  - an external OBB (vehicle) pushing rubble and taking the reaction
  - a seeded replay that must be identical
- **Destruction:**
  - a 0.3-power round drilling wood and glass but only chipping brick,
    concrete and metal, until sustained fire breaks the brick
  - explosion craters shrinking strictly from glass to heavy concrete, with
    scorched rims
  - merged colliders matching voxel occupancy exactly after random carving,
    without growing the collider pool
  - grid ray queries against an exhaustive voxel test for static and rotated
    bodies
  - a bore stopped by a metal plate and capped by its voxel limit
  - body, chip, sprite and fire budgets under 40 blasts
  - a 240 m/s debris chip against a thin wall
- **Structure:**
  - a cut wall releasing one rigid body with every voxel at its original
    world position
  - tiny islands becoming chips
  - a flying dumbbell split at its bridge with continuous rigid motion
  - intact house- and tower-scale shells standing with no failures
  - a cantilever that survives a 25 % cut and collapses at 75 %
  - a crate falling when its slab is removed
  - a concrete block crushing a weakened timber floor
  - fire spreading through timber and burning it away while brick survives
  - a heavy block smashing through a timber floor that a light one does not
    damage
- **Release and presentation** (`voxel-release.test.cjs`)
  - detached walls keeping their meshes, with correct cut faces at chunk seams
  - reuse of clean surfaces after a second cut on an offset, moving grid
  - comparison of compressed row searches with a six-neighbor flood,
    including equal splits and a bridge in the highest bit of a row
  - keeping an independently anchored shaft when upper floors detach
  - camera rays retaining registration order across mixed vehicle and
    voxel bodies, including motion between visual updates
  - matching contact impulses and poses with and without early contact
    preparation, including intervening velocity changes and voxel edits
  - immediate collider removal and wake-up when a supporting slab falls
  - rubble sleeping through a hollow frame passing around it
  - burning timber keeping its fire and newly detached pieces taking one blast impulse
  - shrinking collision bounds as layers break away
  - coalesced mesh rebuilds and partial uploads of live debris instances
  - matching triangles, vertex colours and normals before and after splitting
    a batched wall, plus buffer reuse on consecutive cuts
- **Gameplay** (through the real combat and character code):
  - standing on rubble and being pushed out of it
  - crush damage from a falling section
  - the real weapon table against wood, glass and concrete, including the 20 mm
    HEI burst
  - an RPG blast cratering a wall, releasing its upper part, throwing debris
    and starting fires

The full-world test cooks every authored structure, then checks that:

- static voxels collide through merged boxes rather than per-voxel boxes, and
  every chunk mesh carries its own frustum bound
- an undamaged world stands for three seconds without losing a voxel
- tower rays match an exhaustive voxel test while visiting only the cells they
  cross
- climb probes do bounded voxel ray work

The stress test cuts a tower's support course with real cannon damage plus
secondary blasts. It records the largest one-frame loss of static voxels and
the peak number of rebuilt render chunks in `test-results/astra-stress.json`,
alongside CPU percentiles and the number of frames above 16.67 ms.
The replay must release over 10,000 voxels in one frame and rebuild at most
32 render chunks per frame. In play, visual work also yields after about 3 ms,
checked between chunks. Collisions and ray queries see damage immediately.
The guarded browser replay renders the Northwest Spire before, during and after
the collapse. A first-shot test verifies that the muzzle flash reuses the lit
shaders compiled before firing.

Browser checks exercise both denied and simulated pointer lock, actual settings
controls, Escape, focus loss, and rendering. They save menu and game screenshots
under `test-results/`. Stress timings exclude WebGL/GPU work and deliberately have
no hardware-dependent pass threshold. Run `npm run test:stress` alone when its timings matter, since
other suites share the CPU during `test:all`.

## System mouse isolation

Automated tests must never capture, recenter, or move the system mouse. Headless
Chromium can still affect it when real pointer lock is requested. Always create
test pages with `openGamePage()`: it installs `browser/input-safety.js` before any
game code, intercepts native capture/release APIs, and simulates lock state and
events entirely inside the test document. The tests verify that Chromium's native
pointer-lock state remains unlocked, including during simulated lock scenarios.
Do not bypass this guard or run real pointer-lock experiments in automated tests.
