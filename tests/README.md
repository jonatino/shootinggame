# Testing Proxy Climb

## Deterministic gameplay checks

Start with the CPU tests. They load the same embedded level as the Volta stage
and advance the Rust simulation with a fixed seed. Small scenarios replace the
city with specific voxel bodies and exercise the same collision and weapon code.
They need no browser, mouse, audio device or graphics context.

Choose the filter that covers the change.

```sh
cargo test --locked --lib regression::assets::
cargo test --locked --lib regression::gameplay::
cargo test --locked --lib touch::tests::
cargo test --locked --lib regression::dynamics::
cargo test --locked --lib regression::traversal
cargo test --locked --lib climb_a_breached_house
cargo test --locked --lib regression::tower_footing
cargo test --locked --lib regression::vehicles_and_flight
```

The shared constructors and city scenarios are in `src/regression.rs`.
Asset tests cover mesh indices, animation bones, boot contact on slopes and broken supports,
independent edits of shared props and the boundary between opaque and transparent chunks. Gameplay tests
cover input timing, movement, projectiles, charges and cover. Dynamics tests
check gravity, rotation, fracture and mass properties.

The traversal cases in `src/regression/traversal.rs` check immediate control
changes, corner turns, jump reach, moving debris and the loss of a grip or
landing. The breached-house case positions a shooter on the third floor of
the brick house, cuts openings with the cannon's voxel tool and advances
the player from street level with forward sprint and two jumps. The shooter
placement is local to this scenario.

## Rendering and browser input

Use `cargo run --locked -- --smoke` to render a native frame without entering
play. For the browser, repackage runtime or asset changes with
`tools/package-web.sh` first. See the [build instructions](../README.md).
Install the harness with `npm ci` and run `npm run test:volta`. Set
`GAME_TEST_BROWSER` to a Chromium executable if detection fails.

Run one browser and one worker at a time. Every browser test must use
`openGamePage()` from `support/browser-runtime.cjs`. Reuse the browser with
`openGamePage({browser})` for additional contexts, and call each runtime's
`close()` in a `finally` block. The harness serves the packaged HTML, generated
bindings and WebAssembly locally. The test fails on unexpected requests.

The helper installs `browser/input-safety.js` before game code, including on
reload. Never exercise native pointer lock, capture, recenter or move the system
mouse. Dispatch synthetic pointer events on the canvas. Use
`window.__browserInputSafety.allowSimulatedLock(true)` for a successful request,
`releaseSimulatedLock()` for lock loss and `allowSimulatedLock(false)` for denial.
Check that `state().nativeLocked` stays false. The browser check also exercises
saved preferences, pause and the right-drag camera fallback. It then reuses the
same browser with `openGamePage({browser, mobile:true})` to check the portrait
and landscape touch controls. Touch pointers must never request mouse lock.
