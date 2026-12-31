use super::*;

#[test]
fn touch_stick_walks_proportionally_then_sprints_up_a_wall() {
    let mut s = empty(801);
    s.input.touch = true;
    s.prompts = prompts(true);
    s.input.forward = 0.5;
    advance(&mut s, 60);
    assert!((s.player.vel.z + WALK * 0.5).abs() < 0.001);

    block(&mut s, vec3(-2., 0., -6.), ivec3(16, 32, 16), 5, true);
    s.input.forward = 1.;
    s.input.sprint = true;
    advance(&mut s, 35);
    assert!(matches!(s.player.mode, Mode::Climb(_)));
    assert!(s.hint.contains("JUMP"), "{}", s.hint);
}

#[test]
fn jump_reaches_peak_and_repeats_only_with_auto_jump() {
    let mut s = empty(705);
    for repeat in [false, true] {
        s.player = Player {
            pos: Vec3::ZERO,
            ..Player::default()
        };
        s.auto_jump = repeat;
        s.input.jump = true;
        s.input.space = true;
        s.tick();
        let mut peak = 0f32;
        let mut apex = 0;
        let mut landing = 0;
        for tick in 1..120 {
            s.tick();
            if s.player.pos.y > peak {
                peak = s.player.pos.y;
                apex = tick
            }
            if s.player.pos.y == 0. {
                landing = tick;
                break;
            }
        }
        assert!((1.28..=1.31).contains(&peak));
        assert!((36..=43).contains(&apex));
        assert!((75..=85).contains(&landing));
        assert_eq!(s.player.grounded, !repeat);
        assert_eq!(s.player.vel.y > 0., repeat);
    }
}

#[test]
fn airborne_release_coasts_while_grounded_release_brakes() {
    let mut s = empty(703);
    s.player.pos = Vec3::Y * 10.;
    s.player.grounded = false;
    s.player.vel = Vec3::X * 6.;
    advance(&mut s, 24);
    let coast = s.player.vel.x;
    assert!((5.8..6.).contains(&coast));
    s.input.side = -1.;
    advance(&mut s, 6);
    assert!((2.0..coast).contains(&s.player.vel.x));
    s.player.pos = Vec3::ZERO;
    s.player.grounded = true;
    s.player.vel = Vec3::X * 6.;
    s.input.side = 0.;
    advance(&mut s, 6);
    assert!(s.player.vel.x < 1.);
}

#[test]
fn fast_fall_and_sprint_do_not_cross_thin_geometry() {
    let mut s = empty(702);
    block(&mut s, vec3(-2., 1.75, -2.), ivec3(16, 1, 16), 6, true);
    s.player.pos = Vec3::Y * 3.;
    s.player.grounded = false;
    s.player.vel = -Vec3::Y * 60.;
    advance(&mut s, 4);
    assert_eq!(s.player.pos, Vec3::Y * 2.);
    assert!(s.player.grounded);
    block(&mut s, vec3(-2., 2., -1.25), ivec3(16, 14, 1), 6, true);
    s.input.sprint = true;
    s.input.forward = 1.;
    // Firing keeps the player running against cover without auto-climbing.
    s.input.fire = true;
    s.combat.cooldown = 1.;
    advance(&mut s, 60);
    assert!((s.player.pos.z + 1. - RADIUS).abs() < 0.005);
}

#[test]
fn trigger_cooldowns_and_pellet_counts() {
    let mut s = empty(611);
    for (i, shots) in [7, 12, 2, 14, 36].into_iter().enumerate() {
        s.combat.weapon = i;
        s.input.fire = false;
        advance(&mut s, 120);
        let start = s.combat.fired;
        s.input.fire = true;
        s.tick();
        assert_eq!(s.combat.fired - start, 1);
        assert_eq!(
            s.combat.lines.len(),
            match i {
                2 => 7,
                3 => 0,
                _ => 1,
            }
        );
        advance(&mut s, 119);
        assert_eq!(s.combat.fired - start, shots, "slot {}", i + 1);
        s.combat.shots.clear();
    }
}

#[test]
fn charges_follow_a_rotating_prop() {
    let mut s = empty(5105);
    block(&mut s, vec3(-1., 0., -3.), ivec3(12, 12, 1), 3, false);
    s.combat.weapon = 5;
    s.input.fire = true;
    s.weapons(STEP);
    assert_eq!(s.combat.charges.len(), 1);
    let b = &mut s.world.bodies[0];
    b.grid.origin += vec3(2., 3., 1.);
    b.grid.rot = Quat::from_rotation_y(0.8);
    let expected = b.world(s.combat.charges[0].local);
    let normal = b.grid.rot * Vec3::Z;
    s.input.fire = false;
    s.weapons(STEP);
    let charge = &s.combat.charges[0];
    assert!(charge.pos.distance(expected) < 1e-5);
    assert!(charge.out.distance(normal) < 1e-5);
}

#[test]
fn cover_absorbs_damage_even_when_the_same_blast_destroys_it() {
    let mut s = empty(820);
    let shield = block(&mut s, vec3(-0.5, 0., -0.75), ivec3(4, 8, 1), 1, true);
    let blast = Blast {
        radius: 2.5,
        power: 1.05,
        impulse: 1.,
        fire: 0.,
    };
    let point = vec3(0., 1., -1.);
    s.explode(point, blast);
    let through_cover = 100. - s.player.hp;
    assert!(s.world.find(shield).is_none());
    s.player.hp = 100.;
    s.explode(point, blast);
    assert!(through_cover > 0. && through_cover < (100. - s.player.hp) * 0.3);
}
