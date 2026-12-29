# Proxy Climb on native Volta

The reference is [68b56e4](https://github.com/jonatino/shootinggame/tree/68b56e4), the last game before the Rust port. The desktop executable uses Rust and Volta. The old game ran from a separate archive for measurement. The [reference fixture](tests/fixtures/original-68b56e4.json) contains numbers, labels and positions only.

The native port passes the sampled movement, firing, pickup and vehicle checks below. Full 1:1 parity remains unverified. The controlled cannon replay removes 6.2% fewer fixed voxels. Climbing intentionally follows the redesigned controls.

## What matches

Run `cargo test --locked --lib regression::parity` to compare the current simulation with the reference. [The tests](src/regression/parity.rs) use the original CPU harness's seed 41 and 120 Hz clock.

| Check | Reference input | Evidence |
| --- | --- | --- |
| Move, jump and sprint FOV | Hold W for 120 ticks, Shift for the first 60, D on ticks 61–180, Space on tick 121. Coast to tick 300. | 13 position and velocity samples within 0.00005, FOV within 0.0001 degrees |
| Chassis and flight | Each vehicle starts alone at the origin. Hold W for 2 seconds, turn left in the second, then brake for 1 second. Aircraft rise during the first second and descend during the third. | Position, velocity and quaternion differences below 0.00001 at 6 times for each of 8 vehicles |
| Firing | Hold each of the five guns’ triggers for 240 ticks. Compare at ticks 1, 24, 60, 120 and 240. | Equal shot counts, kick and pitch within 0.00001. Rocket launch velocity checked against a target at (23, 7, −53). |
| Pickups | Visit all 11 authored spots, use the item and revisit after 12 seconds. | 8 health packs, pistol, rifle and shotgun with the original positions and behavior at full health or with the same weapon equipped |
| Character damage | Hit the first dummy's torso for 22 at force 2 on empty ground. | One rigid assembly with 6 pieces. Compare position and orientation at 0, 12, 30, 60 and 120 ticks. A separate test checks that losing the right arm also drops the gun. |
| Voxel damage | Fire a power 0.3 bore through a 1 × 2 × 0.5 m wall until it breaks or 32 shots elapse. Carve a 1.6 m radius sphere at the face of a 3 m cube. | Exact damage sums, removal counts and scorched cell counts for glass, wood, brick, concrete, metal and heavy armor. Crater measurements precede pressure and structural release. |
| Glass | Shoot straight down through the divider between two horizontal 10 × 11 panes. The wood divider is one cell wide. | Eight cells of wood survive. The round ejects five chips and the broken panes release 220 shards. |

The reference measurements come from `tests/support/game-runtime.cjs` in the archive using the small gameplay world for motion, weapons and vehicles, the full city for pickups and the dummy, and `tests/support/voxel-runtime.cjs` for the material probes. The fixture stores quaternion components in x, y, z, w order. Fixture measurements retain seven decimal places. Combat, charge, vehicle and traversal tests also cover outcomes without a numeric reference.

## What still differs

The fixed replay starts at spawn for 840 frames. It then moves to (10, 0, 14), sets yaw to 0 and pitch to 0.02, and fires the cannon for 720 frames at 60 Hz. Both games finish at (10, 0, 14.195) after 429 shots and hit only structures 8, 13 and 15. The original removes 384, 387 and 58 fixed voxels from those structures. Native removes 354, 386 and 38. The test checks the player position, cadence and damaged structures at seven points. It requires the sum of absolute differences in loss per structure to stay within 10% of the total reference loss at each point. Final damage differs by 51 cells (6.2%). This is a regression limit for a stochastic scenario. It does not establish identical fracture.

Both games use randomness in spread and destruction. The random streams and animated muzzle transforms differ. Even the original sometimes drops the rear building on other seeds. Individual particle paths, complex rubble piles and vehicle collisions have no guarantee of matching step for step. Lighting, shadows, transparencies, animation blending and sound playback also differ between the two renderers and audio systems. The requested live-surface climbing and its controls remain in place. The numeric comparisons cover the specific scenarios above. They do not establish full game parity.

## Rendered performance

| Scene | Build | FPS | 1% low | CPU | Memory | Peak |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Spawn | Original browser | 60.0 | 55.9 | 38.1% | 787 | 789 |
| Spawn | Volta at 60 | 60.0 | 53.7 | 15.7% | 162 | 162 |
| Spawn | Volta at 144 | 144.0 | 141.9 | 21.1% | 162 | 162 |
| Cannon | Original browser | 60.0 | 57.1 | 44.8% | 794 | 797 |
| Cannon | Volta at 60 | 60.0 | 59.3 | 14.9% | 162 | 163 |
| Cannon | Volta at 144 | 144.0 | 142.9 | 22.3% | 162 | 163 |

Each row reports the median of three runs. Memory and peak are in MiB. **CPU** is the change in user plus system CPU time divided by elapsed time, with 100% equal to one logical core. **Memory** is mean proportional set size (PSS) in MiB, which apportions shared pages among processes. Peak is the median of the three sampled maxima. The measurements cover the isolated browser and its child processes or the native executable and its children. They exclude the existing desktop browser, test driver, compositor and GPU memory. Linux process sampling ran about every 250 ms plus the time to read the counters. See [individual runs](tests/fixtures/performance.csv).

At 60 FPS, the native cannon scene used 66.7% less CPU time and 79.6% less mean PSS. Both started with 367,247 fixed voxels and 85 loose bodies. The original fired 429 times and ended with 472–481 debris particles after losing 880–940 fixed voxels. Native fired 429–430 times and ended with 348–350 particles after losing 778 fixed voxels. These numbers compare the cost of playing each version. The different debris loads and browser overhead prevent attributing the entire difference to the engine.

The native 60 FPS spawn view had a lower median 1% low than the browser. Its three runs produced 48.3, 59.4 and 53.7 FPS lows. The first run included a 31.6 ms frame. At the default 144 cap, the first native spawn run also dipped to a 96.5 FPS low. The other two reached 143.0 and 141.9. All runs are included.

- Ryzen 9 7950X, GeForce RTX 4090, NVIDIA 620.85.02, Linux, high quality, 1280 × 800 and audio off.
- The original used one headless Brave instance with hardware ANGLE, one guarded page at a time, fresh contexts, seed 41 and the original harness's fixed animation clock. The harness mocked pointer lock before any game scripts ran. The game received no pointer input. Native used an optimized release build on Vulkan under isolated headless Weston with a fake seat. For each native run the launcher created a fresh home directory and Wayland socket, with no access through the desktop display or session bus variables. The table uses the final release build. Earlier development trials, including a software-rendered run, are excluded.
- Warm up at spawn for about two seconds. Measure the spawn view for 12 seconds, then use the same cannon view as the CPU replay for another 12 seconds. Each frame runs the simulation and draws the game and HUD. The browser measured 720 intervals per scene. Native measured whole frames through the 12-second boundary. The real-time runs can differ by one shot. Effects and collapse workload can also vary between runs.
- FPS equals frames divided by elapsed seconds. The 1% low is 1,000 divided by the mean of the slowest 1% of frame intervals in milliseconds, rounding the sample count up. Timings measure game frame intervals, including pacing. They do not measure physical monitor scanout or uncapped GPU throughput.
- The browser's animation clock ran at 60 Hz. Compare cost at the matched 60 FPS cap. The 144 FPS rows measure the native game's default limit. The two caps prevent an inference about maximum throughput.

The debug smoke check rendered the 1280 × 800 frame successfully. With automatic backend selection, the unused EGL context logged cleanup errors on exit under Weston. Selecting Vulkan explicitly with `--renderer=vulkan` produced the same color count and a clean exit. All six measured native runs selected the RTX 4090 Vulkan adapter.

On Linux with Weston and a Vulkan driver, the following commands build the release executable and run it on a private headless desktop. The launcher stops if the compositor cannot start. Each command prints one JSON object per scene, including frame intervals, tick counts, shots and the final world counters. Neither mode accepts player input or enables relative mouse mode. CPU and memory require an external monitor. To repeat the sampling, sum process and child user and system seconds and read Pss and Rss from each process’s `/proc/<pid>/smaps_rollup`. Match samples to each interval using the JSON end timestamp and sum of frame times.

```sh
tools/benchmark-headless.sh --benchmark-60
tools/benchmark-headless.sh --benchmark
```
