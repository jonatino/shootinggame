use super::*;

fn run(s: &mut Sim) {
    s.input = Controls {
        forward: 1.,
        sprint: true,
        ..Default::default()
    };
}

fn facade() -> Sim {
    let mut s = empty(1234);
    block(&mut s, vec3(-2., 0., -5.), ivec3(16, 32, 16), 5, true);
    s
}

#[test]
fn continuous_climb_brakes_steers_and_releases_on_the_next_tick() {
    let mut s = facade();
    run(&mut s);
    advance(&mut s, 23);
    assert!(s.player.pos.y > 0.75);
    s.input = Controls::default();
    let stop = s.player.pos;
    advance(&mut s, 35);
    assert!(s.player.pos.distance(stop) < 0.001);
    s.input.forward = 1.;
    s.input.side = -1.;
    advance(&mut s, 25);
    assert!(s.player.pos.x < -0.4 && s.player.pos.y > stop.y + 0.4);
    s.input.side = 1.;
    s.input.forward = 0.;
    let y = s.player.pos.y;
    advance(&mut s, 30);
    assert!(s.player.pos.x > 0.3 && s.player.pos.y == y);
    s.input.side = 0.;
    s.input.jump = true;
    advance(&mut s, 30);
    assert!(s.player.pos.y - y > 1.25);
    s.input.forward = -1.;
    s.tick();
    assert_eq!(s.player.mode, Mode::Free);
    assert!(s.player.vel.z > 0.);
    run(&mut s);
    advance(&mut s, 18);
    assert_eq!(s.player.mode, Mode::Free);
}

#[test]
fn traverse_an_outside_corner_without_turning_the_camera() {
    let mut s = facade();
    run(&mut s);
    advance(&mut s, 60);
    s.input = Controls {
        side: 1.,
        ..Default::default()
    };
    let y = s.player.pos.y;
    for _ in 0..132 {
        s.tick();
        assert!(s.clear(s.player.pos, 0), "{:?}", s.player.pos);
    }
    let Mode::Climb(c) = s.player.mode else {
        panic!("{:?}", s.player.mode)
    };
    assert!(
        c.outward.x > 0.99 && s.player.pos.z < -1.75,
        "{:?} {:?}",
        s.player.pos,
        c
    );
    assert_eq!(s.player.pos.y, y);
    s.input.side = -1.;
    advance(&mut s, 132);
    assert!(
        s.player.pos.x < 0.6 && s.player.pos.z > -1.,
        "{:?}",
        s.player.pos
    );
}

#[test]
fn lower_over_a_roof_edge_then_descend_or_pull_back_up() {
    let mut s = facade();
    s.player.pos = vec3(0., 8., -1.25);
    s.camera.yaw = std::f32::consts::PI;
    s.input.descend = true;
    advance(&mut s, 60);
    assert!(
        matches!(s.player.mode, Mode::Climb(_)) && s.player.pos.y < 6.5,
        "{:?} {:?}",
        s.player.pos,
        s.player.mode
    );
    s.input.forward = 1.;
    advance(&mut s, 56);
    assert_eq!(s.player.mode, Mode::Free);
    assert_eq!(s.player.pos.y, 8.);
}

#[test]
fn wall_cut_releases_the_player_and_a_disappearing_landing_cancels_a_vault() {
    let mut s = facade();
    run(&mut s);
    advance(&mut s, 70);
    let y = s.player.pos.y;
    s.world.bodies.clear();
    advance(&mut s, 24);
    assert_eq!(s.player.mode, Mode::Free);
    assert!(s.player.pos.y < y);
    let mut s = empty(330);
    block(&mut s, vec3(-2., 0., -4.), ivec3(16, 6, 12), 5, true);
    s.input.jump = true;
    advance(&mut s, 12);
    assert!(matches!(s.player.mode, Mode::Vault(_)));
    s.world.bodies.clear();
    advance(&mut s, 60);
    assert_eq!(s.player.mode, Mode::Free);
    assert!(!s.player.grounded || s.player.pos.y == 0.);
}

#[test]
fn grip_and_standing_player_follow_a_moving_chunk() {
    let mut s = facade();
    let all = (0..s.world.bodies[0].grid.cells.len()).collect::<Vec<_>>();
    s.world.split(0, &all);
    s.world.bodies.retain(|b| b.alive > 0);
    let b = &mut s.world.bodies[0];
    b.sleeping = true;
    let id = b.grid.id;
    run(&mut s);
    advance(&mut s, 60);
    let Mode::Climb(c) = s.player.mode else {
        panic!("{:?}", s.player.mode)
    };
    assert_eq!(c.anchor.body, id);
    s.input = Controls::default();
    let start = s.player.pos;
    for _ in 0..12 {
        let b = &mut s.world.bodies[0];
        b.grid.origin.x += 0.02;
        b.update_bounds();
        s.tick();
    }
    assert!(
        s.player.pos.distance(start + Vec3::X * 0.24) < 0.002,
        "{:?} {:?}",
        start,
        s.player.pos
    );
    run(&mut s);
    for _ in 0..240 {
        s.tick();
        if s.player.grounded {
            break;
        }
    }
    assert!(
        s.player.grounded && (s.player.pos.y - 8.).abs() < 0.01,
        "{:?}",
        s.player.pos
    );
    s.input = Controls::default();
    let x = s.player.pos.x;
    s.world.bodies[0].grid.origin.x += 0.035;
    s.world.bodies[0].update_bounds();
    s.tick();
    assert!((s.player.pos.x - x - 0.035).abs() < 0.001);
}

#[test]
fn walk_over_a_row_of_voxel_steps_without_jumping() {
    let mut s = empty(57);
    for i in 0..5 {
        block(
            &mut s,
            vec3(-2., 0., -2. - i as f32),
            ivec3(16, i + 1, 4),
            5,
            true,
        );
    }
    s.input.forward = 1.;
    advance(&mut s, 93);
    assert!(
        s.player.pos.z < -4.8 && s.player.pos.y >= 1.24,
        "{:?}",
        s.player.pos
    );
}

#[test]
fn low_ceiling_and_off_axis_wall_do_not_grab_or_teleport() {
    let mut s = empty(2003);
    block(&mut s, vec3(0.4, 0., -3.), ivec3(12, 20, 12), 5, true);
    run(&mut s);
    advance(&mut s, 55);
    assert!(s.player.pos.z < -3. && s.player.grounded);
    let mut s = empty(2004);
    block(&mut s, vec3(-2., 0., -3.), ivec3(16, 4, 8), 5, true);
    block(&mut s, vec3(-2., 2., -3.), ivec3(16, 2, 16), 5, true);
    run(&mut s);
    advance(&mut s, 90);
    assert!(
        s.player.pos.y < 0.31 && s.player.pos.z >= -0.69,
        "{:?}",
        s.player.pos
    );
}

// Use the brick house north of spawn. Shoot a street entrance and staggered
// openings through the next two floor slabs. Leave the upper room occupied.
#[test]
fn climb_a_breached_house_to_a_third_floor_shooter() {
    let mut s = city(8108);
    let x = 8.625;
    s.combat.actors.truncate(1);
    let perch = vec3(x, 6.25, -11.4);
    s.combat.actors[0].pos = perch;
    s.level.actors[0].path = vec![perch];
    s.player.pos = vec3(x, 0., -3.);
    s.player.prev = s.player.pos;
    s.camera.yaw = 0.;
    let round = Tool {
        power: 0.8,
        radius: 0.24,
        length: 1.3,
        max: 30,
        impulse: 300.,
    };
    for offset in [-0.5, 0., 0.5] {
        for y in [0.65, 1.15, 1.65, 2.15, 2.65, 3.15, 3.65] {
            s.world.bore(8, vec3(x + offset, y, -5.), -Vec3::Z, round);
        }
        for (height, end) in [(3.25, 4), (6.25, 9)] {
            for i in 0..end {
                let hole = vec3(x + offset, height, -5.125 - i as f32 * 0.5);
                s.world.bore(8, hole, -Vec3::Y, round);
            }
        }
    }
    for _ in 0..30 {
        s.world.step(1. / 60.)
    }
    run(&mut s);
    let mut jumps = 0;
    for _ in 0..290 {
        if s.player.grounded
            && ((jumps == 0 && s.player.pos.z < -5.65) || (jumps == 1 && s.player.pos.z < -8.15))
        {
            s.input.jump = true;
            jumps += 1;
        }
        s.tick();
        s.present(STEP);
        // The camera may move inside through the breach. The whole house
        // must never fade just because one slab is being mantled.
        assert!(!s.camera.faded.contains(&8));
        if s.player.grounded && s.player.pos.y > 6. {
            break;
        }
    }
    assert!(
        s.player.grounded && (s.player.pos.y - 6.25).abs() < 0.01,
        "{:?} {:?}",
        s.player.pos,
        s.player.mode
    );
    assert!(s.player.pos.z < -9. && s.player.pos.distance(perch) < 2.4);
    assert!(s.combat.actors[0].attack && s.combat.actors[0].hp > 0.);
}

#[test]
fn a_tilted_detached_wall_supports_a_pull_up() {
    let mut s = empty(156);
    let q = Quat::from_rotation_x(0.24);
    block(
        &mut s,
        vec3(-2., 0., -1.) - q * Vec3::Z * 3.,
        ivec3(16, 16, 12),
        5,
        false,
    );
    let b = &mut s.world.bodies[0];
    b.grid.rot = q;
    b.sleeping = true;
    b.update_bounds();
    run(&mut s);
    for _ in 0..215 {
        s.tick();
        if s.player.grounded && s.player.pos.y > 3. {
            break;
        }
    }
    assert!(
        s.player.grounded && s.player.pos.y > 3.,
        "{:?} {:?}",
        s.player.pos,
        s.player.mode
    );
}

#[test]
fn jump_to_an_overhead_slab_is_deliberate_and_forgiving() {
    let mut s = empty(61);
    block(&mut s, vec3(-2., 2.75, -5.), ivec3(16, 1, 16), 5, true);
    run(&mut s);
    advance(&mut s, 38);
    assert_eq!(s.player.mode, Mode::Free);
    assert!(s.player.pos.z < -1.8);
    for distance in [0.35, 0.56, 1., 1.35, 1.69] {
        s.player = Player {
            pos: vec3(0., 0., distance - 1.),
            ..Default::default()
        };
        s.player.prev = s.player.pos;
        s.input = Controls::default();
        s.present(STEP);
        assert!(
            hint(&s).contains("Jump to ledge"),
            "{} {distance}",
            hint(&s)
        );
        s.input.jump = true;
        s.input.forward = 1.;
        for _ in 0..110 {
            s.tick();
            if s.player.grounded {
                break;
            }
        }
        assert!(
            s.player.grounded && s.player.pos.y == 3.,
            "{distance} {:?} {:?}",
            s.player.pos,
            s.player.mode
        );
    }
}

#[test]
fn real_cell_breaks_and_falling_debris_cannot_leave_ghost_grips() {
    let mut s = facade();
    run(&mut s);
    advance(&mut s, 72);
    let Mode::Climb(c) = s.player.mode else {
        panic!()
    };
    let b = &s.world.bodies[0];
    let hand = b.ray(s.player.pos + Vec3::Y * 1.91, -Vec3::Z, 1.).unwrap();
    assert_eq!(c.anchor.body, hand.body);
    s.world.break_cells(0, vec![hand.cell], s.player.pos, 3., 4);
    s.tick();
    assert_eq!(s.player.mode, Mode::Free);
    let b = &mut s.world.bodies[0];
    b.grid.fixed = false;
    b.sleeping = false;
    b.vel = -Vec3::Y * 15.;
    s.player.cooldown = 0.;
    s.tick();
    assert_eq!(s.player.mode, Mode::Free);
}

#[test]
fn releasing_space_after_a_vault_does_not_queue_a_second_jump() {
    let mut s = empty(405);
    block(&mut s, vec3(-1., 0., -1.5), ivec3(8, 4, 2), 5, true);
    s.input.jump = true;
    s.input.space = true;
    advance(&mut s, 80);
    assert!(s.player.grounded && s.player.pos.y == 0. && s.player.pos.z < -1.6);
    s.input.space = false;
    s.tick();
    s.input.jump = true;
    s.tick();
    assert!(s.player.vel.y > 7.);
}

#[test]
fn climbing_limbs_keep_their_lengths_and_alternate_against_the_wall() {
    let mut s = facade();
    run(&mut s);
    advance(&mut s, 43);
    let mut high = [false; 2];
    for _ in 0..66 {
        s.tick();
        s.present(STEP);
        let axis =
            Mat4::from_rotation_translation(Quat::from_rotation_y(s.player.heading), s.presented);
        let mut bones = vec![Mat4::ZERO; s.level.hang.len()];
        s.climb_limbs(axis, |node, matrix| {
            let i = s
                .level
                .hang
                .iter()
                .position(|n| std::ptr::eq(n, node))
                .unwrap();
            assert!(matrix.is_finite());
            bones[i] = matrix;
        });
        for side in 0..2 {
            let arm = s.level.arm_starts[side];
            let leg = s.level.leg_starts[side];
            let elbow = bones[arm + 3].transform_point3(-Vec3::Y * 0.21);
            let forearm = bones[arm + 8].transform_point3(Vec3::Y * 0.165);
            let knee = bones[leg].transform_point3(-Vec3::Y * 0.25);
            let shin = bones[leg + 2].transform_point3(Vec3::Y * 0.24);
            assert!(elbow.distance(forearm) < 0.0002 && knee.distance(shin) < 0.0002);
            let hand = bones[arm + 8].transform_point3(-Vec3::Y * 0.165);
            assert!((-0.89..-0.68).contains(&hand.z), "{hand:?}");
            high[side] |= hand.y > s.presented.y + 2.14;
        }
    }
    assert_eq!(high, [true, true]);
}

#[test]
fn a_fragment_that_falls_and_settles_becomes_a_landing() {
    let mut s = empty(872);
    block(&mut s, vec3(-1., 0.6, -3.), ivec3(8, 5, 8), 3, true);
    let indices = (0..s.world.bodies[0].grid.cells.len()).collect::<Vec<_>>();
    s.world.split(0, &indices);
    let slab = s.world.bodies[1].grid.id;
    for _ in 0..180 {
        s.world.step(STEP * 2.)
    }
    let b = &s.world.bodies[s.world.find(slab).unwrap()];
    assert!(b.sleeping && !b.grid.fixed && b.grid.origin.y < 0.1);
    s.input.jump = true;
    s.tick();
    let Mode::Vault(v) = s.player.mode else {
        panic!("{:?}", s.player.mode)
    };
    assert_eq!(v.landing.body, slab);
    advance(&mut s, 90);
    assert!(
        s.player.grounded && (s.player.pos.y - 1.25).abs() < 0.08,
        "{:?}",
        s.player.pos
    );
}

#[test]
fn a_backwards_jump_moves_away_from_a_climbable_face() {
    let mut s = facade();
    s.input.forward = -1.;
    s.input.jump = true;
    advance(&mut s, 18);
    assert_eq!(s.player.mode, Mode::Free);
    assert!(s.player.pos.z > 0.3 && s.player.pos.y > 0.6);
}
