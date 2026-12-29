use super::*;

#[test]
fn free_cube_follows_original_linear_and_angular_drag() {
    let mut s = empty(2001);
    block(&mut s, vec3(-0.5, 59.5, -0.5), IVec3::splat(4), 5, false);
    let spin = vec3(0., 2., 1.);
    s.world.bodies[0].spin = spin;
    s.world.bodies[0].vel = Vec3::X * 3.;
    for _ in 0..60 {
        s.world.step(1. / 60.)
    }
    let b = &s.world.bodies[0];
    // At 60 Hz the reference applies gravity, then exponential damping,
    // then integrates the resulting velocity for the full tick.
    let mut position = vec3(0., 60., 0.);
    let mut velocity = Vec3::X * 3.;
    for _ in 0..60 {
        velocity = (velocity - Vec3::Y * (9.81 / 60.)) * (-0.015_f32 / 60.).exp();
        position += velocity / 60.;
    }
    assert!(b.center().distance(position) < 0.001);
    assert!(b.vel.distance(velocity) < 0.0001);
    assert!(b.spin.distance(spin * (-0.12_f32).exp()) < 0.0001);
}

#[test]
fn brick_mass_and_inertia_match_the_solid_box() {
    let mut s = empty(2002);
    block(&mut s, Vec3::ZERO, ivec3(8, 2, 4), 5, false);
    let b = &s.world.bodies[0];
    assert_eq!(b.alive, 64);
    assert_eq!(b.mass, 1050.);
    assert_eq!(b.com, vec3(1., 0.25, 0.5));
    let tensor = Mat3::from_diagonal(vec3(1.25, 5., 4.25) * b.mass / 12.);
    assert!(b.inertia.inverse().abs_diff_eq(tensor, 0.001));
}

#[test]
fn breaking_a_pane_stops_at_the_frame() {
    let mut s = empty(7002);
    block(&mut s, Vec3::ZERO, ivec3(9, 4, 1), 1, true);
    let frame = s.world.palette.iter().position(|p| p[0] == 3).unwrap() as u8;
    let b = &mut s.world.bodies[0];
    for y in 0..4 {
        b.grid.cells[y * 9 + 4] = frame;
    }
    s.world.break_cells(0, vec![0], Vec3::ZERO, 2., 50);
    let b = &s.world.bodies[0];
    assert_eq!(b.alive, 20);
    for row in b.grid.cells.as_chunks::<9>().0 {
        assert_eq!(row[..4], [0; 4]);
        assert_eq!(row[4], frame);
        assert!(row[5..].iter().all(|&v| v != 0));
    }
}

#[test]
fn splitting_a_spinning_grid_preserves_point_velocity() {
    let mut s = empty(618);
    block(&mut s, Vec3::Y * 5., ivec3(12, 2, 2), 5, false);
    let b = &mut s.world.bodies[0];
    b.vel = vec3(1., -2., 4.);
    b.spin = vec3(0., 2., 1.);
    let (center, vel, spin) = (b.center(), b.vel, b.spin);
    let cells = (0..b.grid.cells.len())
        .filter(|&i| b.cell(i).x < 4)
        .collect::<Vec<_>>();
    s.world.split(0, &cells);
    let part = &s.world.bodies[1];
    assert_eq!(part.alive, 16);
    assert!(part.vel.distance(vel + spin.cross(part.center() - center)) < 1e-5);
    assert_eq!(part.spin, spin);
    assert_eq!(s.world.bodies[0].alive + part.alive, 48);
}

#[test]
fn fast_debris_sweeps_through_the_entire_tick_against_a_thin_wall() {
    let mut s = empty(2011);
    block(&mut s, vec3(0., 2., -1.), ivec3(1, 8, 8), 7, true);
    block(&mut s, vec3(-0.8, 3., 0.), IVec3::ONE, 5, false);
    s.world.bodies[1].vel = Vec3::X * 75.;
    s.world.physics(1. / 60., &mut []);
    let b = &s.world.bodies[1];
    assert!(b.center().x < 0. && b.center().x > -0.25);
    assert!(b.vel.x < 0.);
}

#[test]
fn a_rotated_character_fragment_sweeps_its_box_and_sheds_dust_on_landing() {
    let mut s = empty(2013);
    block(&mut s, vec3(0., 2., -1.), ivec3(1, 8, 8), 7, true);
    let mut part = rigid::Rigid::new(
        vec3(-0.45, 3., 0.),
        Quat::from_rotation_z(0.4),
        vec3(0.08, 0.18, 0.08),
        0.3,
        false,
    );
    let start = part.pos;
    part.vel.x = 110.;
    part.integrate(rigid::DT);
    part.sweep_world(&s.world, start);
    let extent = 0.08 * 0.4_f64.cos() + 0.18 * 0.4_f64.sin();
    assert!((part.pos.x + extent - 0.0002).abs() < 1e-6);
    part.pos.y = 0.1;
    part.vel.y = -6.;
    let (point, speed) = part.floor(0., rigid::DT).unwrap();
    assert_eq!(point.y, 0.);
    s.world.debris_dust(point, (0.32 + speed * 0.08).min(1.2));
    assert_eq!(s.world.particles.len(), 2);
    assert!(
        s.world
            .particles
            .iter()
            .all(|p| p.kind == Kind::Smoke && p.vel.y >= 0.45)
    );
}

#[test]
fn large_falling_wall_fractures_without_adding_net_momentum() {
    let mut s = empty(2015);
    block(&mut s, vec3(0., 4., 0.), ivec3(12, 4, 8), 5, false);
    let velocity = vec3(1., -2., 0.5);
    let wall = &mut s.world.bodies[0];
    wall.vel = velocity;
    let mass = wall.mass;
    let center = wall.center();
    s.world.fracture(0, vec3(1.5, 4., 1.), 2.2e5);
    let parts = &s.world.bodies;
    assert!(parts.len() > 1);
    assert!((parts.iter().map(|b| b.mass).sum::<f32>() - mass).abs() < 0.01);
    let mut linear = Vec3::ZERO;
    let mut angular = Vec3::ZERO;
    for part in parts {
        let impulse = (part.vel - velocity) * part.mass;
        linear += impulse;
        angular +=
            part.inv_inertia().inverse() * part.spin + (part.center() - center).cross(impulse);
    }
    assert!(linear.length() < 0.01, "{linear:?}");
    assert!(angular.length() < 0.01, "{angular:?}");
    assert!(parts.iter().any(|p| p.vel.distance(velocity) > 0.1));
}

#[test]
fn falling_pane_breaks_into_individual_shards() {
    let mut s = empty(2016);
    block(&mut s, vec3(0., 4., 0.), ivec3(10, 6, 1), 1, false);
    s.world.fracture(0, vec3(1., 4., 0.), 5000.);
    assert_eq!(s.world.bodies[0].alive, 0);
    assert_eq!(
        s.world
            .particles
            .iter()
            .filter(|p| p.kind == Kind::Chip)
            .count(),
        60
    );
}

#[test]
fn resting_debris_only_wakes_when_a_moving_piece_makes_contact() {
    let mut s = empty(2017);
    block(&mut s, Vec3::ZERO, IVec3::splat(4), 5, false);
    block(&mut s, vec3(0.1, 0.998, 0.1), IVec3::splat(3), 5, false);
    s.world.bodies[0].sleeping = true;
    s.world.physics(1. / 60., &mut []);
    assert!(s.world.bodies[0].sleeping);
    assert_eq!(s.world.bodies[0].vel, Vec3::ZERO);
    assert!(s.world.bodies[1].vel.y > -0.1);
    s.world.bodies[1].vel = -Vec3::Y * 2.;
    s.world.physics(1. / 60., &mut []);
    assert!(!s.world.bodies[0].sleeping);
    assert!(s.world.bodies[0].vel.y < 0.);
}
