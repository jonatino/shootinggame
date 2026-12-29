use super::*;

#[test]
fn model_instances_and_pose_bones_match_their_meshes() {
    let s = city(42);
    let level = &s.level;
    for mesh in &level.geometry {
        assert_eq!(mesh.vertices.len() % 6, 0);
        assert_eq!(mesh.indices.len() % 3, 0);
        assert!(
            mesh.indices
                .iter()
                .all(|&index| (index as usize) < mesh.vertices.len() / 6)
        );
    }
    let check = |model: &Model| {
        for node in model {
            assert!(node.mesh < level.geometry.len() && node.matrix.is_finite());
            for matrix in &node.instances {
                assert!(matrix.iter().all(|x| x.is_finite()))
            }
        }
    };
    for a in &level.actors {
        for part in &a.parts {
            check(&part.model);
            assert!(part.model.iter().any(|n| !n.instances.is_empty()));
        }
    }
    for v in &level.fleet {
        check(&v.model);
        check(&v.driver);
        if v.tracked {
            let tread = v.model.iter().find(|n| n.joint == "track").unwrap();
            assert_eq!(
                tread.instances.len(),
                96 * v.track.as_ref().unwrap().cells.len()
            );
        }
    }
    for model in level
        .transfer
        .iter()
        .chain(&level.climb)
        .chain([&level.hang, &level.pack])
    {
        check(model);
    }
    assert_eq!(level.weapons.len(), 6);
    for rig in &level.weapons {
        check(&rig.model);
        assert_eq!((rig.walk.len(), rig.sprint.len()), (16, 16));
        for pose in rig.walk.iter().chain(&rig.sprint).chain([
            &rig.idle, &rig.rise, &rig.fall, &rig.kick, &rig.up, &rig.down,
        ]) {
            assert_eq!(pose.bones.len(), rig.model.len());
            assert!(pose.muzzle.is_finite() && pose.bones.iter().all(|b| b.is_finite()));
        }
    }
}

#[test]
fn repeated_props_are_independently_editable() {
    let mut level = Level::load().unwrap();
    // Locate two instances sharing one voxel template in the source layout.
    let mut props: Vec<_> = level.grids.iter_mut().filter(|b| !b.fixed).collect();
    let (i, j) = (0..props.len())
        .find_map(|i| {
            ((i + 1)..props.len())
                .find(|&j| props[j].size == props[i].size && props[j].cells == props[i].cells)
                .map(|j| (i, j))
        })
        .unwrap();
    let index = props[i].cells.iter().position(|v| *v != 0).unwrap();
    props[i].cells[index] = 0;
    assert_ne!(props[j].cells[index], 0);
}

#[test]
fn chunk_mesh_keeps_glass_separate_and_rebuilds_both_sides_of_a_cut() {
    let mut s = empty(8150);
    block(&mut s, Vec3::ZERO, ivec3(32, 1, 1), 3, true);
    let b = &mut s.world.bodies[0];
    let pal = &s.world.palette;
    let mesh = |b: &Body, chunk| meshing::chunk(b, pal, chunk).map(|m| m.indices.len() / 6);
    assert_eq!(mesh(b, IVec3::ZERO), [5, 0]);
    assert_eq!(mesh(b, IVec3::X), [5, 0]);
    b.remove(15);
    assert_eq!(b.chunk_revisions[&IVec3::ZERO], b.revision);
    assert_eq!(b.chunk_revisions[&IVec3::X], b.revision);
    assert_eq!(mesh(b, IVec3::ZERO), [6, 0]);
    assert_eq!(mesh(b, IVec3::X), [6, 0]);
    let glass = pal.iter().position(|entry| entry[0] == 1).unwrap() as u8;
    b.grid.cells[16..].fill(glass);
    assert_eq!(mesh(b, IVec3::X), [0, 6]);
}

fn free_pose(s: &Sim) -> Vec<Mat4> {
    let axis =
        Mat4::from_rotation_translation(Quat::from_rotation_y(s.player.heading), s.presented);
    let mut bones = vec![];
    s.sample().for_each_bone(s, axis, |_, m| bones.push(m));
    bones
}

#[test]
fn stepping_on_a_single_voxel_raises_only_one_boot_until_it_breaks() {
    let mut s = empty(801);
    s.player.heading = 0.;
    let [left, right] = s.level.leg_starts;
    let rest = free_pose(&s);
    block(&mut s, vec3(-0.25, 0., -0.125), IVec3::ONE, 5, true);
    let step = free_pose(&s);
    let offset = step[left + 4].w_axis - rest[left + 4].w_axis;
    assert!(offset.abs_diff_eq(Vec4::Y * 0.25, 0.0001), "{offset:?}");
    assert_eq!(step[right + 4], rest[right + 4]);
    let knee = step[left].transform_point3(-Vec3::Y * 0.25);
    assert!(knee.distance(step[left + 2].transform_point3(Vec3::Y * 0.24)) < 0.0001);
    s.world.break_cells(0, vec![0], Vec3::ZERO, 2., 50);
    assert_eq!(free_pose(&s), rest);
}

#[test]
fn boots_follow_the_slope_and_retain_heading_across_weapon_changes() {
    let mut s = empty(802);
    s.presented = Vec3::Y;
    s.player.pos = s.presented;
    let rotation = Quat::from_rotation_z(0.25);
    block(
        &mut s,
        Vec3::Y - rotation * vec3(2., 0.25, 2.),
        ivec3(16, 1, 16),
        5,
        true,
    );
    let b = &mut s.world.bodies[0];
    b.grid.rot = rotation;
    b.update_bounds();
    let normal = rotation * Vec3::Y;
    for i in 0..s.level.weapons.len() {
        s.combat.weapon = i;
        s.player.heading = i as f32 * 1.1;
        let pose = free_pose(&s);
        let forward = Quat::from_rotation_y(s.player.heading) * -Vec3::Z;
        let projected = forward.reject_from_normalized(normal).normalize();
        for leg in s.level.leg_starts {
            let sole = pose[leg + 4];
            assert!(sole.y_axis.truncate().dot(normal) > 0.9999);
            assert!(sole.z_axis.truncate().dot(projected) > 0.9999);
        }
    }
}

#[test]
fn airborne_and_flat_ground_poses_preserve_the_original_stride() {
    let mut s = empty(803);
    s.player.heading = 0.;
    s.player.vel = -Vec3::Z * SPRINT;
    s.player.run = true;
    for i in 0..32 {
        s.player.phase = i as f32 * std::f32::consts::TAU / 32.;
        let sample = s.sample();
        for (index, actual) in free_pose(&s).iter().enumerate() {
            assert_eq!(*actual, sample.bone(index));
        }
    }
    s.player.grounded = false;
    let air = free_pose(&s);
    block(&mut s, vec3(-2., 0., -2.), ivec3(16, 2, 16), 5, true);
    assert_eq!(free_pose(&s), air);
}
