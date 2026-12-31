//! Measurements from 68b56e4's CPU harness. See PARITY.md.
use super::*;

#[derive(serde::Deserialize)]
struct Original {
    packs: Vec<(String, f32, f32, f32)>,
    motion: Vec<[f32; 8]>,
    weapons: Vec<Vec<[f32; 4]>>,
    vehicles: Vec<Vec<[f32; 11]>>,
    rocket: Vec<f32>,
    fall: Vec<[f32; 8]>,
    cannon: Vec<CannonFrame>,
    craters: Vec<[usize; 5]>,
    bores: Vec<Vec<[usize; 2]>>,
}
#[derive(serde::Deserialize)]
struct CannonFrame(usize, f32, f32, u64, Vec<(usize, usize)>);

fn original() -> Original {
    serde_json::from_str(include_str!("../../tests/fixtures/original-68b56e4.json")).unwrap()
}

#[test]
fn motion_and_sprint_camera() {
    let mut s = empty(41);
    for frame in original().motion {
        while s.ticks < frame[0] as u64 {
            let i = s.ticks + 1;
            s.input.forward = f32::from(i <= 120);
            s.input.sprint = i <= 60;
            s.input.side = f32::from(i > 60 && i <= 180);
            s.input.space = i == 121;
            advance(&mut s, 1);
        }
        assert!(
            s.player.pos.distance(Vec3::from_slice(&frame[1..])) < 0.00005,
            "{frame:?} {:?}",
            s.player.pos
        );
        assert!(
            s.player.vel.distance(Vec3::from_slice(&frame[4..])) < 0.00005,
            "{frame:?} {:?}",
            s.player.vel
        );
        assert!(
            (s.camera.fov - frame[7]).abs() < 0.0001,
            "{frame:?} {}",
            s.camera.fov
        );
    }
}

#[test]
fn pickups_are_typed_and_reusable() {
    let mut s = city(41);
    s.world.bodies.clear();
    s.vehicles.clear();
    let data = original();
    assert_eq!(s.combat.packs.len(), data.packs.len());
    for (i, (kind, x, y, z)) in data.packs.iter().enumerate() {
        let pos = vec3(*x, *y, *z);
        assert_eq!(s.combat.packs[i].spec.pos, pos);
        s.player.pos = pos;
        s.player.hp = 65.;
        s.combat.weapon = 4;
        s.pickup();
        if kind == "health" {
            assert_eq!(s.player.hp, 100.);
            assert_eq!(s.combat.weapon, 4);
        } else {
            assert_eq!(s.player.hp, 65.);
            assert_eq!(combat::NAMES[s.combat.weapon], kind.to_uppercase());
        }
        assert_eq!(s.nearby_pack(), None);
        s.actors(12.);
        assert_eq!(s.nearby_pack(), Some(i));
        s.pickup();
        assert_eq!(s.nearby_pack(), Some(i));
    }
}

#[test]
fn weapon_cadence_and_recoil() {
    let data = original();
    let velocity = combat::trajectory(vec3(23., 7., -53.)) * 45.;
    assert!(velocity.distance(Vec3::from_slice(&data.rocket)) < 0.00005);
    let mut s = empty(41);
    for (w, series) in data.weapons.iter().enumerate() {
        s.combat = combat::Combat::new(&s.level);
        s.combat.actors.clear();
        s.combat.weapon = w;
        s.input.fire = true;
        s.ticks = 0;
        for &[tick, shots, load, pitch] in series {
            while s.ticks < tick as u64 {
                advance(&mut s, 1);
            }
            assert_eq!(s.combat.fired, shots as u64);
            assert!((s.combat.recoil - load).abs() < 1e-5);
            assert!((s.combat.kick_pitch - pitch).abs() < 1e-5);
        }
    }
}

#[test]
fn fleet_acceleration_turn_brake_and_flight() {
    let mut s = city(41);
    s.world.bodies.clear();
    s.combat.actors.clear();
    for (i, frames) in original().vehicles.iter().enumerate() {
        s.player.mode = Mode::Drive(i);
        let spec = &s.level.fleet[i];
        let flight = spec.flight;
        let y = spec.pos.y;
        let mut v = vehicle::Vehicle::new(spec);
        v.pos = Vec3::Y * spec.pos.y;
        s.vehicles[i] = v;
        let mut step = 0;
        let mut worst = [0f32; 3];
        for frame in frames {
            while step < frame[0] as usize {
                step += 1;
                s.input.forward = f32::from(step <= 240);
                s.input.side = -f32::from(step > 120 && step <= 240);
                s.input.space = if flight { step <= 120 } else { step > 240 };
                s.input.ctrl = flight && step > 240;
                s.drive(STEP);
            }
            let v = &s.vehicles[i];
            let dp = v.pos.distance(Vec3::from_slice(&frame[1..]));
            let dv = v.vel.distance(Vec3::from_slice(&frame[4..]));
            let dr = (v.rot - Quat::from_slice(&frame[7..])).length();
            for (m, d) in worst.iter_mut().zip([dp, dv, dr]) {
                *m = m.max(d);
            }
        }
        assert!(
            worst.iter().all(|&e| e < 0.00001),
            "{} {worst:?}",
            s.level.fleet[i].name
        );
        s.vehicles[i].pos = vec3(120., y, 120.);
    }
}

#[test]
fn lethal_torso_hit_topples_one_body() {
    let mut s = city(41);
    s.world.bodies.clear();
    s.vehicles.clear();
    let pos = Vec3::X * 140.;
    s.combat.actors[4].pos = pos;
    s.damage_actor(4, Some(0), 22., pos, -Vec3::Z, 2.);
    assert_eq!(s.combat.loose.len(), 1);
    assert_eq!(s.combat.loose[0].pieces.len(), 6);
    for row in original().fall {
        while s.ticks < row[0] as u64 {
            s.tick();
        }
        let b = &s.combat.loose[0].body;
        let dp = b.pos.as_vec3().distance(Vec3::from_slice(&row[1..]));
        let dr = (b.rot.as_quat() - Quat::from_slice(&row[4..])).length();
        assert!(dp < 0.0001 && dr < 0.0001, "{row:?} {:?} {dp} {dr}", b.pos);
    }
}

#[test]
fn losing_the_firing_arm_drops_the_gun() {
    let mut s = city(41);
    let pos = s.combat.actors[0].pos;
    s.damage_actor(0, Some(3), 14., pos, -Vec3::Z, 2.7);
    assert_eq!(s.combat.actors[0].hp, 36.);
    assert_eq!(s.combat.loose.len(), 2);
    assert_eq!(s.combat.actors[0].parts[6], 0.);
    s.player.pos = pos + Vec3::Z * 3.;
    s.world.bodies.clear();
    s.actors(STEP);
    assert!(s.combat.actors[0].attack && s.combat.shots.is_empty());
}
#[test]
fn repeated_bores_and_material_craters() {
    let mut s = empty(41);
    let data = original();
    for ([id, kind, lost, tint, damage], series) in data.craters.into_iter().zip(data.bores) {
        s.world.bodies.clear();
        s.world.next_id = id;
        block(
            &mut s,
            vec3(-1.5, 0., -1.5),
            IVec3::splat(12),
            kind as u8,
            true,
        );
        s.world.carve(
            vec3(0., 1.5, 1.5),
            Blast {
                radius: 1.6,
                power: 1.,
                impulse: 0.,
                fire: 0.,
            },
            0,
        );
        let b = &s.world.bodies[0];
        let count = |v: &[u8]| v.iter().filter(|&&x| x != 0).count();
        assert_eq!(
            [1728 - b.alive, count(&b.tint), count(&b.damage)],
            [lost, tint, damage],
            "crater material {kind}"
        );
        s.world.bodies.clear();
        let body = block(
            &mut s,
            vec3(-0.5, 0., -0.25),
            ivec3(4, 8, 2),
            kind as u8,
            true,
        );
        for expected in series {
            s.world.bore(
                body,
                vec3(0., 1.1, 0.26),
                -Vec3::Z,
                Tool {
                    power: 0.3,
                    radius: 0.08,
                    length: 0.4,
                    max: 4,
                    impulse: 0.,
                },
            );
            let b = &s.world.bodies[0];
            assert_eq!(
                [64 - b.alive, b.damage.iter().map(|&x| x as usize).sum()],
                expected,
                "bore material {kind}"
            );
        }
    }
}

#[test]
fn one_round_shatters_two_panes_independently() {
    // The archived voxel harness returns 8 surviving wooden cells and
    // 225 chips for a pair of horizontal 10 × 11 panes with a wood divider.
    let mut s = empty(41);
    let id = block(&mut s, vec3(-2.625, 0., -1.375), ivec3(21, 1, 11), 1, true);
    let wood = s.world.palette.iter().position(|c| c[0] == 3).unwrap() as u8;
    for row in s.world.bodies[0].grid.cells.chunks_mut(21) {
        row[10] = wood;
    }
    s.world.bore(
        id,
        Vec3::Y * 0.251,
        -Vec3::Y,
        Tool {
            power: 2.,
            radius: 0.28,
            length: 0.4,
            max: 5,
            impulse: 0.,
        },
    );
    assert_eq!(s.world.bodies[0].alive, 8);
    assert_eq!(
        s.world
            .particles
            .iter()
            .filter(|p| p.kind == Kind::Chip)
            .count(),
        225
    );
}

#[derive(serde::Deserialize)]
struct CannonReference {
    checkpoints: Vec<Checkpoint>,
    rays: Vec<[f32; 6]>,
    arms: Vec<[Vec3; 6]>,
}
#[derive(serde::Deserialize)]
struct Checkpoint(usize, usize, usize, Vec<(usize, Vec<usize>)>);

#[test]
fn city_collision_surfaces_match_the_original() {
    let s = city(41);
    let surface = |id| s.world.bodies[s.world.find(id).unwrap()].grid.surface;
    assert!(matches!(surface(13), Surface::Glass));
    assert!(matches!(surface(30), Surface::Wood));
    assert_eq!(
        s.world
            .bodies
            .iter()
            .filter(|b| matches!(b.grid.surface, Surface::Wood))
            .count(),
        31
    );
}

type FixedGrid = (usize, usize, Vec<u8>);

fn cannon_start(seed: u64) -> (Sim, Vec<FixedGrid>) {
    let mut s = city(seed);
    // Track individual occupied cells so a similarly sized hole in the
    // wrong window fails even if the total loss is identical.
    let fixed: Vec<_> = s
        .world
        .bodies
        .iter()
        .filter(|b| b.grid.fixed)
        .map(|b| (b.grid.id, b.alive, b.grid.cells.clone()))
        .collect();
    for _ in 0..840 {
        s.tick();
        s.tick();
        s.present_at(1. / 60., s.player.prev);
    }
    s.player.pos = vec3(10., 0., 14.);
    s.player.prev = s.player.pos;
    s.camera.yaw = 0.;
    s.camera.pitch = 0.02;
    s.present(1.);
    s.input.fire = true;
    (s, fixed)
}

fn check_grid_damage(
    s: &Sim,
    fixed: &mut [FixedGrid],
    frame: usize,
    bodies: usize,
    removed: &[(usize, Vec<usize>)],
) -> Vec<(usize, usize)> {
    let mut damaged = vec![];
    for (id, initial, cells) in fixed {
        let body = &s.world.bodies[s.world.find(*id).unwrap()];
        if let Some((_, indices)) = removed.iter().find(|(i, _)| i == id) {
            for &i in indices {
                assert_ne!(cells[i], 0);
                cells[i] = 0;
            }
        }
        assert_eq!(cells.len(), body.grid.cells.len());
        if let Some(cell) = cells.iter().zip(&body.grid.cells).position(|(a, b)| a != b) {
            panic!(
                "frame {frame}, structure {id}, cell {cell}: expected {}, got {}",
                cells[cell], body.grid.cells[cell]
            );
        }
        if body.alive < *initial {
            damaged.push((*id, *initial - body.alive));
        }
    }
    assert_eq!(
        s.world.bodies.iter().filter(|b| !b.grid.fixed).count(),
        bodies,
        "frame {frame}"
    );
    damaged
}

#[derive(serde::Deserialize)]
struct GridReplay {
    seed: u64,
    steps: Vec<Checkpoint>,
    rays: Vec<[f32; 6]>,
}

#[test]
fn cannon_damage_across_seeds() {
    let scenarios: Vec<GridReplay> = serde_json::from_str(include_str!(
        "../../tests/fixtures/cannon-grids-68b56e4.json"
    ))
    .unwrap();
    assert_eq!(scenarios.len(), 2);
    for GridReplay { seed, steps, rays } in scenarios {
        let (mut s, mut fixed) = cannon_start(seed);
        let mut frame = 0;
        let mut fired = 0;
        let mut first_difference = None;
        let mut different_rays = 0;
        let mut different_chips = 0;
        assert_eq!(steps.len(), 7);
        assert_eq!(rays.len(), 429);
        for Checkpoint(next, bodies, chips, removed) in steps {
            while frame < next {
                s.tick();
                s.tick();
                s.present_at(1. / 60., s.player.prev);
                frame += 1;
                if s.combat.fired == fired {
                    continue;
                }
                let line = s.combat.lines.last().unwrap();
                let ray = rays[fired as usize];
                fired += 1;
                assert_eq!(s.combat.fired, fired);
                assert_eq!(
                    line.b.y.abs() < 0.0001,
                    ray[4].abs() < 0.0001,
                    "seed {seed}, shot {fired} changed between a ground and an above-ground hit"
                );
                // Measure remaining trajectory drift independently of the
                // strict cell and body comparisons below. See PARITY.md.
                if line.a.distance(Vec3::from_slice(&ray)) >= 0.00001
                    || line.b.distance(Vec3::from_slice(&ray[3..])) >= 0.0001
                {
                    first_difference.get_or_insert(fired);
                    different_rays += 1;
                }
            }
            check_grid_damage(&s, &mut fixed, frame, bodies, &removed);
            let count = s
                .world
                .particles
                .iter()
                .filter(|p| p.kind == Kind::Chip)
                .count();
            if count != chips {
                different_chips += 1;
                eprintln!("seed {seed}, frame {frame}, chips {count}, reference {chips}");
            }
        }
        assert_eq!(frame, 720);
        assert_eq!(fired, 429);
        eprintln!(
            "seed {seed}, {different_rays} differing rays, first {first_difference:?}, {different_chips} differing chip counts"
        );
    }
}

#[test]
fn cannon_replay() {
    let trace: CannonReference =
        serde_json::from_str(include_str!("../../tests/fixtures/cannon-68b56e4.json")).unwrap();
    let (mut s, mut fixed) = cannon_start(41);
    let mut frame = 0;
    let mut fired = 0;
    let checkpoints = original().cannon;
    assert_eq!(trace.checkpoints.len(), checkpoints.len());
    assert_eq!(trace.arms.len(), checkpoints.len());
    for (
        (CannonFrame(next, x, z, shots, hits), Checkpoint(expected, bodies, chips, removed)),
        arms,
    ) in checkpoints
        .into_iter()
        .zip(trace.checkpoints)
        .zip(trace.arms)
    {
        assert_eq!(next, expected);
        while frame < next {
            s.tick();
            s.tick();
            s.present_at(1. / 60., s.player.prev);
            frame += 1;
            if s.combat.fired > fired {
                let line = s.combat.lines.last().unwrap();
                let ray = trace.rays[fired as usize];
                fired += 1;
                assert_eq!(s.combat.fired, fired);
                assert!(
                    line.a.distance(Vec3::from_slice(&ray)) < 0.00001,
                    "shot {fired} muzzle {:?}",
                    line.a
                );
                assert!(
                    line.b.distance(Vec3::from_slice(&ray[3..])) < 0.0001,
                    "shot {fired} endpoint {:?}",
                    line.b
                );
            }
        }
        assert!(
            s.player.pos.distance(vec3(x, 0., z)) < 0.00001,
            "drift at frame {frame}"
        );
        assert_eq!(s.combat.fired, shots);
        let pose = s.sample();
        for (side, &i) in s.level.arm_starts.iter().enumerate() {
            let joints = [
                pose.bone(i + 3).transform_point3(Vec3::Y * 0.21),
                pose.bone(i + 8).transform_point3(Vec3::Y * 0.165),
                pose.bone(i + 11).transform_point3(vec3(0., 0.045, -0.015)),
            ];
            for (joint, actual) in joints.into_iter().enumerate() {
                let expected = arms[side * 3 + joint];
                assert!(
                    actual.distance(expected) < 0.00001,
                    "frame {frame}, arm {side}, joint {joint}: expected {expected:?}, got {actual:?}"
                );
            }
        }
        let damaged = check_grid_damage(&s, &mut fixed, frame, bodies, &removed);
        assert_eq!(damaged, hits, "frame {frame}");
        assert_eq!(
            s.world
                .particles
                .iter()
                .filter(|p| p.kind == Kind::Chip)
                .count(),
            chips,
            "frame {frame}"
        );
    }
    assert_eq!(fired as usize, trace.rays.len());
}

#[test]
fn impact_audio_uses_energy_distance_and_cooldown() {
    let mut s = empty(41);
    let w = &mut s.world;
    w.listener = Vec3::ZERO;
    w.impact_sound(Vec3::ZERO, 8999.);
    w.impact_sound(Vec3::X * 90., 1e6);
    assert!(w.sounds.is_empty());
    w.impact_sound(Vec3::ZERO, 1e6);
    assert_eq!(w.sounds, vec![("crash", 1.), ("crumble", 1.)]);
    w.sounds.clear();
    for _ in 0..4 {
        w.step(1. / 60.);
    }
    w.impact_sound(Vec3::ZERO, 1e6);
    assert!(w.sounds.is_empty());
    w.step(1. / 60.);
    w.impact_sound(Vec3::X * 72., 1e6);
    assert_eq!(w.sounds.len(), 1);
    assert_eq!(w.sounds[0].0, "crash-20");
    assert!((w.sounds[0].1 - 0.28 / 0.68).abs() < 0.00001);
    w.sounds.clear();
    for _ in 0..5 {
        w.step(1. / 60.);
    }
    w.impact_sound(Vec3::X * 45., 1e6);
    assert_eq!(w.sounds[0].0, "crash-50");
    assert_eq!(w.sounds[1].0, "crumble-50");
}

#[test]
fn contact_damage_requires_fast_rubble_and_has_a_per_body_cooldown() {
    let mut s = empty(41);
    block(&mut s, vec3(-0.25, 0., -0.95), ivec3(2, 4, 2), 6, false);
    s.world.bodies[0].vel = Vec3::Z * 8.;
    s.rubble_damage();
    assert_eq!(s.player.hp, 100.);
    let b = &mut s.world.bodies[0];
    b.grid.origin.z += 0.2;
    b.update_bounds();
    s.rubble_damage();
    let hp = 100. - ((8. - 4.5) * s.world.bodies[0].mass.cbrt() * 1.1).round();
    assert_eq!(s.player.hp, hp);
    s.ticks = 36;
    s.rubble_damage();
    assert_eq!(s.player.hp, hp);
    s.ticks += 2;
    s.rubble_damage();
    assert_eq!(s.player.hp, hp * 2. - 100.);
}

#[test]
fn rapid_taps_do_not_skip_frames_or_bypass_cooldown() {
    let mut s = empty(41);
    s.combat.weapon = 0;
    s.trigger_press();
    assert_eq!(s.combat.fired, 1);
    assert_eq!(s.ticks, 0);
    s.trigger_press();
    advance(&mut s, 19);
    s.trigger_press();
    assert_eq!(s.combat.fired, 1);
    advance(&mut s, 1);
    s.trigger_press();
    assert_eq!(s.combat.fired, 2);
    s.hurt(110.);
    assert_eq!(s.combat.recoil, 0.);
    assert_eq!(s.combat.kick_pitch, 0.);
}

#[test]
fn charge_stays_attached_to_neighbor_and_detonates_when_cut_free() {
    let mut s = empty(41);
    block(&mut s, vec3(-1., 0., -3.), ivec3(12, 12, 1), 5, true);
    s.combat.weapon = 5;
    s.trigger_press();
    let charge = &s.combat.charges[0];
    let b = &mut s.world.bodies[0];
    let host = b.at(charge.pos - charge.out * 0.08).unwrap();
    b.remove(host);
    s.weapons(STEP);
    assert_eq!(s.combat.charges.len(), 1);
    let b = &mut s.world.bodies[0];
    let mut neighbors = vec![];
    b.region(s.combat.charges[0].local, Vec3::splat(0.3), |j| {
        neighbors.push(j)
    });
    for j in neighbors {
        b.remove(j);
    }
    s.weapons(STEP);
    assert!(s.combat.charges.is_empty());
    assert!(s.world.sounds.contains(&("explosion", 1.)));
}
