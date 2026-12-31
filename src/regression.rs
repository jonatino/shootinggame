//! Deterministic CPU scenarios. No platform, pointer, audio device or GPU.
mod assets;
mod dynamics;
mod gameplay;
mod parity;
mod traversal;

use crate::game::*;
use crate::level::*;
use crate::voxel::*;
use crate::*;
fn prompts(touch: bool) -> Prompts {
    let mut actions = volta::Actions::default();
    bind_actions(&mut actions);
    let device = if touch {
        volta::actions::Device::Touch
    } else {
        actions.device()
    };
    Prompts::new(device, |name| actions.prompt_for(name, device))
}
fn city(seed: u64) -> Sim {
    Sim::new(Level::load().unwrap(), seed, prompts(false))
}
fn empty(seed: u64) -> Sim {
    let mut s = city(seed);
    s.world.bodies.clear();
    s.vehicles.clear();
    s.combat.actors.clear();
    s.combat.packs.clear();
    s.camera.yaw = 0.;
    s.camera.pitch = 0.;
    s.player.pos = Vec3::ZERO;
    s.player.prev = s.player.pos;
    s.present(1., 1.);
    s
}
fn block(s: &mut Sim, origin: Vec3, size: IVec3, kind: u8, fixed: bool) -> usize {
    let id = s.world.next_id;
    s.world.next_id += 1;
    let material = s.world.palette.iter().position(|k| k[0] == kind).unwrap() as u8;
    let grid = Grid {
        surface: Default::default(),
        id,
        origin,
        size,
        step: 0.25,
        cells: vec![material; size.element_product() as usize],
        rot: Quat::IDENTITY,
        fixed,
        anchor: fixed,
        loads: false,
        strength: 1.,
        explosive: None,
        name: "fixture".into(),
    };
    let mut b = Body::new(grid, &s.world.palette);
    b.sleeping = fixed;
    s.world.bodies.push(b);
    id
}
fn advance(s: &mut Sim, n: usize) {
    for _ in 0..n {
        s.tick();
        s.present(STEP, 1.)
    }
}
#[test]
fn import_city_and_spawn() {
    let mut s = city(42);
    assert_eq!(
        s.world
            .bodies
            .iter()
            .filter(|b| b.grid.fixed)
            .map(|b| b.alive)
            .sum::<usize>(),
        367247
    );
    assert_eq!(
        s.world
            .bodies
            .iter()
            .filter(|b| !b.grid.fixed)
            .map(|b| b.alive)
            .sum::<usize>(),
        23275
    );
    assert_eq!(s.world.bodies.len(), 156);
    assert_eq!(
        (
            s.vehicles.len(),
            s.combat.actors.len(),
            s.combat.packs.len()
        ),
        (8, 12, 11)
    );
    assert!(
        s.camera.pos.distance(vec3(11.914202, 3.268206, 19.64091)) < 0.00005,
        "{:?}",
        s.camera.pos
    );
    for _ in 0..180 {
        s.world.step(STEP * 2.)
    }
    assert!(s.world.bodies.iter().all(|b| b.sleeping));
}
#[test]
fn movement_and_fire_match_reference() {
    volta::simulation::measure(movement_and_fire_match_reference_scenario);
}

fn movement_and_fire_match_reference_scenario() {
    let mut s = empty(610);
    s.input.forward = 1.;
    s.input.fire = true;
    advance(&mut s, 120);
    assert!((s.player.pos.z + 6.565939).abs() < 0.00002);
    advance(&mut s, 120);
    assert_eq!(s.combat.fired, 72);
    s.input.fire = false;
    s.input.sprint = true;
    s.player.pos = Vec3::ZERO;
    s.player.vel = Vec3::ZERO;
    advance(&mut s, 120);
    assert!((s.player.pos.z + 8.207424).abs() < 0.00002);
    s.auto_jump = false;
    s.input.jump = true;
    s.input.space = true;
    advance(&mut s, 40);
    assert!((s.player.pos.y - 1.3).abs() < 0.002);
    advance(&mut s, 45);
    assert!(s.player.grounded);
}
#[test]
fn collision_and_vault() {
    let mut s = empty(701);
    block(&mut s, vec3(-2., 2.2, -2.), ivec3(16, 1, 16), 3, true);
    s.input.jump = true;
    let mut peak = 0f32;
    for _ in 0..28 {
        s.tick();
        peak = peak.max(s.player.pos.y)
    }
    assert!((peak - 0.5).abs() < 0.002, "{peak}");
    advance(&mut s, 90);
    assert!(s.player.grounded);
    assert_eq!(s.player.pos, Vec3::ZERO);
    s.world.bodies.clear();
    block(&mut s, vec3(-2., 0., -1.25), ivec3(16, 4, 2), 3, true);
    s.input.jump = true;
    advance(&mut s, 1);
    assert!(matches!(s.player.mode, Mode::Vault(_)));
    advance(&mut s, 85);
    assert!(s.player.grounded && s.player.pos.z < -1.5);
}
#[test]
fn voxel_ray_bore_and_release() {
    let mut s = empty(5103);
    let id = block(&mut s, vec3(-0.125, 0., -2.), ivec3(1, 12, 1), 3, true);
    let dir = -Vec3::Z;
    let p = Vec3::Y * 1.125;
    let hit = s.world.ray(p, dir, 10., 0).unwrap();
    assert_eq!(hit.cell, 4);
    assert_eq!(hit.normal, Vec3::Z);
    let tool = Tool {
        power: 0.27,
        radius: 0.07,
        length: 0.3,
        max: 3,
        impulse: 35.,
    };
    assert!(s.world.bore(id, p + dir * hit.distance, dir, tool));
    assert!(s.world.ray(p, dir, 10., 0).is_none());
    advance(&mut s, 2);
    assert_eq!(s.world.bodies.len(), 2);
    assert!(!s.world.bodies[1].grid.fixed);
    let y = s.world.bodies[1].center().y;
    advance(&mut s, 20);
    assert!(s.world.bodies[1].center().y < y);
    let g = block(&mut s, vec3(-0.125, 0., -1.), ivec3(1, 12, 1), 1, true);
    assert!(s.world.bore(g, p + dir * 0.75, dir, tool));
    assert!(s.world.find(g).is_none());
}
#[test]
fn vehicles_and_flight() {
    let mut s = city(75);
    s.world.bodies.clear();
    s.combat.actors.clear();
    for i in 0..8 {
        s.vehicles[i].pos = vec3(i as f32 * 16., s.level.fleet[i].half.y, 0.);
        s.player.pos = s.vehicles[i].pos.with_y(0.) + Vec3::X * (s.level.fleet[i].half.x + 0.8);
        assert!(s.interact_vehicle());
        assert_eq!(s.player.mode, Mode::Drive(i));
        let flight = s.level.fleet[i].flight;
        s.input.forward = 1.;
        s.input.space = flight;
        advance(&mut s, 240);
        assert!(s.vehicles[i].pos.z < -5., "{i} {:?}", s.vehicles[i].pos);
        if flight {
            assert!(s.vehicles[i].pos.y > 5.)
        }
        s.interact_vehicle();
        assert_eq!(s.player.mode, Mode::Drive(i));
        s.player.mode = Mode::Free;
        s.input = Controls::default();
    }
}
#[test]
fn charges_and_rocket() {
    let mut s = empty(5105);
    block(&mut s, vec3(-3., 0., -4.), ivec3(24, 12, 2), 6, true);
    s.combat.weapon = 5;
    s.input.fire = true;
    advance(&mut s, 28);
    s.input.fire = false;
    assert_eq!(s.combat.charges.len(), 2);
    s.input.detonate = true;
    advance(&mut s, 12);
    assert!(s.combat.charges.is_empty());
    assert!(s.world.particles.len() > 20);
    let aim = vec3(23., 7., -53.);
    let v = combat::trajectory(aim) * 45.;
    let time = flat(aim).length() / flat(v).length();
    assert!((v * time - Vec3::Y * 4.905 * time * time).distance(aim) < 0.0002);
}
#[test]
fn city_replay() {
    let mut s = city(41);
    s.input.fire = true;
    s.camera.yaw = 0.;
    s.camera.pitch = 0.02;
    s.player.pos = vec3(10., 0., 14.);
    s.player.prev = s.player.pos;
    s.present(1., 1.);
    advance(&mut s, 120);
    assert!(s.combat.fired >= 36);
    assert!(!s.world.particles.is_empty());
    s.input.fire = false;
    advance(&mut s, 60);
    for b in &s.world.bodies {
        assert!(b.center().is_finite() && b.vel.is_finite());
    }
}
#[test]
fn tower_footing() {
    let mut s = city(41);
    let world = &mut s.world;
    let base = world
        .bodies
        .iter()
        .find(|b| b.grid.name == "Northwest Spire tier 1")
        .unwrap();
    let size = base.grid.size;
    let mut cuts = vec![];
    for z in 0..size.z {
        for x in 0..size.x {
            let c = ivec3(x, 3, z);
            if base.get(c) == 0 {
                continue;
            }
            let wall = x == 0 || x == size.x - 1 || z == 0 || z == size.z - 1;
            let core = (x as f32 + 0.5 - size.x as f32 / 2.).abs() <= 4.5
                && (z as f32 + 0.5 - size.z as f32 / 2.).abs() <= 4.5
                && (x % 3 == 0 || z % 3 == 0);
            if (wall && (x % 6 == 0 || z % 6 == 0))
                || (!wall && (x % 12 == 6 && z % 12 == 6 || core))
            {
                cuts.push(base.pos(base.index(c).unwrap()));
            }
        }
    }
    assert!(cuts.len() > 100);
    let intact = world
        .bodies
        .iter()
        .filter(|b| b.grid.name.starts_with("Northwest Spire"))
        .map(|b| b.alive)
        .sum::<usize>();
    for p in cuts {
        world.blast(
            p,
            Blast {
                radius: 1.5,
                power: 1.45,
                impulse: 0.8,
                fire: 0.15,
            },
            true,
        );
    }
    let mut top = 0f32;
    let mut rubble = 0;
    let mut count = 0;
    for _ in 0..24 {
        for _ in 0..15 {
            world.step(1. / 60.)
        }
        top = 0.;
        rubble = 0;
        count = 0;
        for b in world
            .bodies
            .iter()
            .filter(|b| !b.grid.fixed && flat(b.center() - vec3(-58., 0., -55.)).length() < 30.)
        {
            top = top.max(b.bounds.0.y + b.bounds.1.y);
            rubble += b.alive;
            count += 1;
        }
        if top < 70.
            && count > 40
            && rubble < intact * 4 / 5
            && (17..20).all(|id| world.find(id).is_none())
        {
            break;
        }
    }
    assert!(
        top < 70. && count > 40 && rubble < intact * 4 / 5,
        "{top} {count} {rubble} {intact}"
    );
    for id in 17..20 {
        assert!(world.find(id).is_none(), "tier {id} did not detach")
    }
    assert!(world.bodies.iter().filter(|b| !b.grid.fixed).count() <= MAX_BODIES);
    assert!(
        world
            .particles
            .iter()
            .filter(|p| p.kind == Kind::Chip)
            .count()
            <= 4500
    );
}
#[test]
fn traversal_reaches_higher_hold_and_drops() {
    let mut s = city(42);
    s.player.pos = vec3(4.2, 0., -1.1);
    s.player.prev = s.player.pos;
    s.camera.yaw = 0.;
    s.input.sprint = true;
    s.input.forward = 1.;
    s.tick();
    assert!(
        matches!(s.player.mode, Mode::Climb(_)),
        "{:?}",
        s.player.mode
    );
    s.input = Controls::default();
    advance(&mut s, 60);
    assert!(matches!(s.player.mode, Mode::Climb(_)));
    let y = s.player.pos.y;
    s.input.sprint = true;
    s.input.forward = 1.;
    s.tick();
    assert!(s.player.pos.y > y);
    s.input.forward = -1.;
    for _ in 0..300 {
        s.tick();
        if s.player.mode == Mode::Free {
            break;
        }
    }
    assert_eq!(s.player.mode, Mode::Free);
    assert!(s.player.cooldown > 0.);
}
#[test]
fn combat_dummy_cover_pickup_and_respawn() {
    let mut s = city(5104);
    s.world.bodies.clear();
    s.vehicles.clear();
    s.player.pos = vec3(9.45, 0., 12.);
    s.player.prev = s.player.pos;
    s.player.heading = 0.;
    s.camera.yaw = 0.;
    s.camera.pitch = 0.;
    s.present(2., 1.);
    s.combat.weapon = 0;
    s.input.fire = true;
    s.tick();
    s.input.fire = false;
    assert!(
        s.combat.actors[4].hp <= 0.,
        "{} {:?}",
        s.combat.actors[4].hp,
        s.combat.lines[0].b
    );
    assert_eq!(s.combat.kills, 0);
    assert!(!s.combat.loose.is_empty());
    for a in &mut s.combat.actors[..4] {
        a.hp = 0.
    }
    advance(&mut s, 962);
    assert_eq!(s.combat.actors[4].hp, 20.);
    s.player.hp = 30.;
    s.combat.packs = vec![combat::Pickup::new(PickupSpec {
        pos: s.player.pos - Vec3::Z,
        kind: PickupKind::Health,
    })];
    block(&mut s, vec3(9., 0., 11.4), ivec3(4, 8, 1), 6, true);
    s.input.interact = true;
    s.tick();
    assert_eq!(s.player.hp, 30.);
    s.world.bodies.clear();
    s.input.interact = true;
    s.tick();
    assert_eq!(s.player.hp, 70.);
    s.input.interact = true;
    s.tick();
    assert_eq!(s.player.hp, 70.);
    s.hurt(80.);
    s.hurt(20.);
    assert_eq!(s.player.pos, SPAWN);
    assert_eq!(s.player.hp, 100.);
}
#[test]
fn combat_enemy_sight_and_bullet_sweep() {
    let mut s = city(11);
    s.vehicles.clear();
    s.world.bodies.clear();
    s.player.pos = vec3(25., 0., 4.);
    s.player.prev = s.player.pos;
    let a = &mut s.combat.actors[0];
    a.cooldown = 0.;
    block(&mut s, vec3(24., 0., 1.75), ivec3(8, 8, 1), 6, true);
    s.actors(STEP);
    assert!(!s.combat.actors[0].attack);
    s.world.bodies.clear();
    s.actors(STEP);
    assert!(s.combat.actors[0].attack);
    assert_eq!(s.combat.shots.len(), 1);
    s.projectiles(0.25);
    assert_eq!(s.player.hp, 92.);
    assert!(s.combat.shots.is_empty());
}
#[test]
fn vehicle_pivot_and_safe_exit() {
    let mut s = city(32);
    s.world.bodies.clear();
    s.combat.actors.clear();
    let i = 5;
    let spec = &s.level.fleet[i];
    s.vehicles[i].pos = Vec3::Y * spec.half.y;
    s.player.pos = Vec3::X * (spec.half.x + 0.8);
    assert!(s.interact_vehicle());
    s.input.side = 1.;
    s.camera.yaw = 1.;
    advance(&mut s, 60);
    let v = &s.vehicles[i];
    assert!(v.tracks[0] * v.tracks[1] < 0.);
    assert!((v.turret - 0.325).abs() < 0.01);
    assert!(s.interact_vehicle());
    assert_eq!(s.player.mode, Mode::Free);
    assert!(s.clear(s.player.pos, 0));
}
#[test]
fn traversal_summit() {
    let mut s = city(42);
    s.player.pos = vec3(0., 0., 2.856889);
    s.player.prev = s.player.pos;
    s.camera.yaw = 0.;
    s.camera.pitch = 0.;
    s.input.forward = 1.;
    s.input.sprint = true;
    s.tick();
    assert!(matches!(s.player.mode, Mode::Climb(_)));
    let mut max_y = 0f32;
    // The broken courses include a small intermediate landing. Hold one
    // input from the street all the way up and require the summit in 4s.
    for _ in 1..480 {
        s.tick();
        max_y = max_y.max(s.player.pos.y);
        if s.player.mode == Mode::Free && s.player.pos.y > 15. {
            break;
        }
    }
    assert!(
        s.player.mode == Mode::Free && max_y > 15. && s.player.pos.y > 14.,
        "{:?} {:?} {max_y}",
        s.player.mode,
        s.player.pos
    );
}
#[test]
fn loads_crush_timber_and_spare_brick() {
    let mut s = empty(7006);
    for (kind, thick) in [(3, 1), (5, 2)] {
        s.world.bodies.clear();
        let id = block(&mut s, Vec3::ZERO, ivec3(24, 4, 24), kind, true);
        let b = &mut s.world.bodies[0];
        for i in 0..b.grid.cells.len() {
            let p = b.cell(i);
            if (thick..24 - thick).contains(&p.x) || (thick..24 - thick).contains(&p.z) {
                b.remove(i)
            }
        }
        b.rebuild(&s.world.palette);
        let before = b.alive;
        let load = block(&mut s, Vec3::Y * 1.05, ivec3(24, 12, 24), 8, false);
        assert!(s.world.bodies[1].mass > 150000.);
        for _ in 0..180 {
            s.world.step(1. / 60.)
        }
        let after = s.world.bodies[s.world.find(id).unwrap()].alive;
        let bottom = s.world.bodies[s.world.find(load).unwrap()].center().y - 1.5;
        if kind == 3 {
            assert!(after <= 4 && bottom < 0.3, "{after} {bottom}")
        } else {
            assert!(after == before && bottom > 0.9, "{after} {bottom}")
        }
    }
}
#[test]
fn camera_retracts_and_fades_rubble() {
    let mut s = empty(9);
    let open = s.camera.distance;
    block(&mut s, vec3(-1., 0., 1.), ivec3(8, 12, 1), 6, true);
    s.present(STEP, 1.);
    assert!(s.camera.distance < 1. && s.camera.faded.is_empty());
    s.world.bodies.clear();
    s.present(STEP, 1.);
    assert!(s.camera.distance > 0.65 && s.camera.distance < open);
    let id = block(&mut s, vec3(-1., 0., 1.), ivec3(8, 12, 1), 6, false);
    s.present(1., 1.);
    assert_eq!(s.camera.faded, vec![id]);
    assert!((s.camera.distance - 2.15).abs() < 0.001);
}
#[test]
fn vehicle_pushes_rubble() {
    let mut s = city(77);
    s.world.bodies.clear();
    s.vehicles.truncate(1);
    let h = s.level.fleet[0].half;
    // Isolate the collision impulse from tire friction on the ground.
    s.vehicles[0].pos = Vec3::Y * (h.y + 0.1);
    s.vehicles[0].vel = -Vec3::Z * 3.;
    s.player.mode = Mode::Drive(0);
    block(&mut s, vec3(-0.5, 0., -h.z - 1.), ivec3(4, 4, 4), 3, false);
    s.world.bodies[0].sleeping = true;
    s.drive(STEP);
    let b = &s.world.bodies[0];
    assert!(!b.sleeping && b.vel.z < 0. && s.vehicles[0].vel.z > -2.95);
    let mass = s.level.fleet[0].mass;
    let momentum = s.vehicles[0].vel.z * mass + b.vel.z * b.mass;
    assert!((momentum + 3. * mass * 0.998_f32.sqrt()).abs() < mass * 0.001);
}
#[test]
fn loads_cantilever_loses_a_shared_face() {
    let mut s = empty(52);
    block(&mut s, Vec3::ZERO, ivec3(24, 8, 4), 3, true);
    let b = &mut s.world.bodies[0];
    b.grid.strength = 0.2;
    b.grid.loads = true;
    for i in 0..b.grid.cells.len() {
        let p = b.cell(i);
        if p.x >= 4 && p.y < 4 {
            b.remove(i)
        }
    }
    b.rebuild(&s.world.palette);
    s.world.bodies[0].design = s.world.integrity(0, true).0;
    assert!(s.world.integrity(0, false).1.is_empty());
    let b = &mut s.world.bodies[0];
    // Damage on the opposite faces of the same joint must not be added.
    for i in 0..b.grid.cells.len() {
        if matches!(b.cell(i).x, 3 | 4) && b.cell(i).y >= 4 {
            b.damage[i] = 100
        }
    }
    assert!(s.world.integrity(0, false).1.is_empty());
    let b = &mut s.world.bodies[0];
    for i in 0..b.grid.cells.len() {
        if b.cell(i).x == 4 && b.cell(i).y >= 4 {
            b.damage[i] = 200
        }
    }
    b.check = 0.;
    assert_eq!(s.world.integrity(0, false).1.len(), 16);
    // The 80 ms load check lands on the fifth tick.
    for _ in 0..4 {
        s.world.step(1. / 60.);
        assert!(s.world.bodies.iter().all(|b| b.grid.fixed));
    }
    s.world.step(1. / 60.);
    assert!(
        s.world
            .bodies
            .iter()
            .any(|b| !b.grid.fixed && b.alive > 200)
    );
}
