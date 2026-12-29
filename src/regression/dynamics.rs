use super::*;

#[test]
fn free_cube_preserves_spin_and_follows_gravity() {
    let mut s = empty(2001);
    block(&mut s, vec3(-0.5, 59.5, -0.5), IVec3::splat(4), 5, false);
    let spin = vec3(0., 2., 1.);
    s.world.bodies[0].spin = spin;
    s.world.bodies[0].vel = Vec3::X * 3.;
    for _ in 0..60 {
        s.world.step(1. / 60.)
    }
    let b = &s.world.bodies[0];
    assert!(b.center().distance(vec3(3., 60. - 4.905, 0.)) < 0.001);
    assert!((b.vel.y + 9.81).abs() < 0.001);
    assert_eq!(b.spin, spin);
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
