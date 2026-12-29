//! Mix the authored pose clips in rig space. Drawing and shooting must use
//! the same time, locomotion, landing, pitch and recoil sample.
use crate::{game::*, level::*, *};

pub struct Sample<'a> {
    pub rig: &'a Rig,
    a: &'a Pose,
    b: &'a Pose,
    phase: f32,
    weight: f32,
    aim: &'a Pose,
    pitch: f32,
    recoil: f32,
    muzzle_delta: Mat4,
    weapon_start: usize,
    landing: f32,
}
impl Sim {
    pub fn sample(&self) -> Sample<'_> {
        let rig = &self.level.weapons[self.combat.weapon];
        let p = &self.player;
        let cycle = if p.run { &rig.sprint } else { &rig.walk };
        let phase = p.phase * cycle.len() as f32 / std::f32::consts::TAU;
        let (a, b, weight) = if p.grounded {
            (
                &cycle[phase as usize % cycle.len()],
                &cycle[(phase as usize + 1) % cycle.len()],
                (flat(p.vel).length() / WALK).min(1.),
            )
        } else {
            let jump = if p.vel.y > 0. { &rig.rise } else { &rig.fall };
            (jump, jump, 1.)
        };
        let pitch = self.camera.pitch;
        let (aim, pitch) = if pitch < 0. {
            (&rig.up, pitch / -0.42)
        } else {
            (&rig.down, pitch / 1.25)
        };
        // The baked kick includes 0.14 radians of pitch per unit load.
        // Apply only the residual from the two independently damped angles.
        let extra = 0.72 * (self.combat.kick_pitch - 0.14 * self.combat.recoil);
        let tilt =
            Quat::from_rotation_x(extra) * Quat::from_rotation_z(self.combat.kick_roll * 0.8);
        let grip = vec3(rig.idle.muzzle.x, 1.48, 0.);
        Sample {
            weapon_start: self.level.leg_starts[1] + 5,
            muzzle_delta: Mat4::from_rotation_translation(tilt, grip - tilt * grip),
            rig,
            a,
            b,
            weight,
            phase: phase.fract(),
            aim,
            pitch,
            recoil: self.combat.recoil,
            landing: (p.landing * 0.09).min(0.11),
        }
    }
    pub fn muzzle(&self) -> Vec3 {
        let sample = self.sample();
        let pos = sample
            .muzzle_delta
            .transform_point3(sample.point(|p| p.muzzle));
        self.presented + Quat::from_rotation_y(self.player.heading) * pos
    }
}
impl Sample<'_> {
    fn point(&self, get: impl Fn(&Pose) -> Vec3) -> Vec3 {
        let idle = get(&self.rig.idle);
        let mut v = idle.lerp(get(self.a).lerp(get(self.b), self.phase), self.weight)
            + (get(self.aim) - idle) * self.pitch
            + (get(&self.rig.kick) - idle) * self.recoil;
        v.y -= self.landing * v.y.max(0.);
        v
    }
    pub fn bone(&self, i: usize) -> Mat4 {
        let (scale, idle, _) = self.rig.idle.bones[i].to_scale_rotation_translation();
        let rotation = |p: &Pose| p.bones[i].to_scale_rotation_translation().1.normalize();
        let idle = idle.normalize();
        let walk = rotation(self.a).slerp(rotation(self.b), self.phase);
        let offset = |p: &Pose, t: f32| Quat::IDENTITY.slerp(rotation(p) * idle.conjugate(), t);
        let q = offset(&self.rig.kick, self.recoil)
            * offset(self.aim, self.pitch)
            * idle.slerp(walk, self.weight);
        let m = Mat4::from_scale_rotation_translation(
            scale,
            q,
            self.point(|p| p.bones[i].w_axis.truncate()),
        );
        if i >= self.weapon_start {
            self.muzzle_delta * m
        } else {
            m
        }
    }
}

impl Sample<'_> {
    /// A grounded leg needs all five meshes together. Stream the other bones
    /// directly to the renderer without allocating a pose buffer each frame.
    pub fn for_each_bone(&self, sim: &Sim, axis: Mat4, mut draw: impl FnMut(&Node, Mat4)) {
        let nodes = &self.rig.model;
        let mut i = 0;
        while i < nodes.len() {
            if sim.player.grounded && sim.level.leg_starts.contains(&i) {
                let mut leg = std::array::from_fn(|j| axis * self.bone(i + j));
                plant_leg(sim, axis, &mut leg);
                for matrix in leg {
                    draw(&nodes[i], matrix);
                    i += 1;
                }
            } else {
                draw(&nodes[i], axis * self.bone(i));
                i += 1;
            }
        }
    }
}

/// Fit the sampled stride to the current surface, including loose and cut
/// voxels. The sample's ankle height already includes the swing clearance.
fn plant_leg(sim: &Sim, axis: Mat4, leg: &mut [Mat4; 5]) {
    const THIGH: f32 = 0.50;
    const SHIN: f32 = 0.48;
    let [thigh, pad, shin, boot, sole] = leg;
    let hip = thigh.transform_point3(Vec3::Y * (THIGH / 2.));
    let knee = shin.transform_point3(Vec3::Y * (SHIN / 2.));
    let ankle = shin.transform_point3(-Vec3::Y * (SHIN / 2.));
    let probe = ankle + Vec3::Y * 1.35;
    let Some(hit) = sim.ray(probe, -Vec3::Y, 2.6, 0) else {
        return;
    };
    let up = hit.normal;
    let surface = probe - Vec3::Y * hit.distance;
    let height = surface.y - sim.presented.y;
    if up.y < 0.55 || height > 0.55 || (height.abs() < 0.0001 && up.y > 0.99999) {
        return;
    }

    // Preserve the knee's bend direction. Clamp the ankle to the reachable
    // arc when the outside boot hangs over an edge.
    let target = surface + up * (ankle.y - sim.presented.y);
    let Some((new_knee, new_ankle)) = solve_limb(hip, knee - hip, target, THIGH, SHIN) else {
        return;
    };

    let pivot = |from: Vec3, to: Vec3, q: Quat| Mat4::from_rotation_translation(q, to - q * from);
    let upper = Quat::from_rotation_arc(
        -thigh.y_axis.truncate().normalize(),
        (new_knee - hip).normalize(),
    );
    let lower = Quat::from_rotation_arc(
        -shin.y_axis.truncate().normalize(),
        (new_ankle - new_knee).normalize(),
    );
    *thigh = pivot(hip, hip, upper) * *thigh;
    let below = pivot(knee, new_knee, lower);
    *pad = below * *pad;
    *shin = below * *shin;

    // Orient the sole along the projected player heading, independent of
    // knee twist. Retain the toe roll and pitch from the walk or sprint clip.
    let right = up.cross(axis.z_axis.truncate()).normalize();
    let frame = Mat3::from_cols(right, up, right.cross(up));
    let tilt = Quat::from_mat3(&(frame * Mat3::from_mat4(axis).transpose()));
    let foot = pivot(ankle, new_ankle, tilt);
    *boot = foot * *boot;
    *sole = foot * *sole;
}

pub fn interpolate(a: Mat4, b: Mat4, t: f32) -> Mat4 {
    let (scale, q, p) = a.to_scale_rotation_translation();
    let (_, r, end) = b.to_scale_rotation_translation();
    Mat4::from_scale_rotation_translation(
        scale,
        q.normalize().slerp(r.normalize(), t),
        p.lerp(end, t),
    )
}

// The two links keep their authored lengths even when a surface moves
// beyond reach. The bend vector determines the elbow or knee plane.
fn solve_limb(base: Vec3, bend: Vec3, goal: Vec3, a: f32, b: f32) -> Option<(Vec3, Vec3)> {
    let d = (goal - base).try_normalize()?;
    let pole = bend.reject_from_normalized(d).try_normalize()?;
    let reach = goal
        .distance(base)
        .clamp((a - b).abs() + 0.001, a + b - 0.001);
    let along = (reach * reach + a * a - b * b) / (2. * reach);
    let joint = base + d * along + pole * (a * a - along * along).max(0.).sqrt();
    Some((joint, base + d * reach))
}

impl Sim {
    // Start from the authored hanging pose and articulate each chain about
    // its own shoulder or hip. Opposite hands and boots recover together.
    pub fn climb_limbs(&self, axis: Mat4, mut draw: impl FnMut(&Node, Mat4)) {
        let p = &self.player;
        let model = &self.level.hang;
        let outward = axis.z_axis.truncate();
        let right = axis.x_axis.truncate();
        for side in 0..2 {
            let sign = if side == 0 { -1. } else { 1. };
            for hand in [true, false] {
                // Mesh spans are shoulder / elbow / glove or thigh / shin / boot.
                let (first, upper, lower, joint, end, count, a, b) = if hand {
                    (self.level.arm_starts[side], 3, 8, 6, 11, 18, 0.42, 0.33)
                } else {
                    (self.level.leg_starts[side], 0, 2, 1, 3, 5, 0.5, 0.48)
                };
                let nodes = &model[first..first + count];
                let top = axis * nodes[upper].matrix;
                let bottom = axis * nodes[lower].matrix;
                let base = top.transform_point3(Vec3::Y * (a * 0.5));
                let elbow = bottom.transform_point3(Vec3::Y * (b * 0.5));
                let wrist = bottom.transform_point3(-Vec3::Y * (b * 0.5));
                let phase = (p.climb_phase + if hand == (side == 0) { 0. } else { 0.5 }).fract();
                let wave = (phase * std::f32::consts::TAU).sin();
                let lift = (-(phase * std::f32::consts::TAU).cos()).max(0.) * p.climb_weight;
                let (x, y, offset) = if hand {
                    (0.32, 2.01, 0.14)
                } else {
                    (0.23, 0.49, 0.1125)
                };
                let probe = self.presented + right * x * sign + Vec3::Y * y
                    - p.climb_dir * (wave * 0.235 * p.climb_weight);
                let from = probe + outward * 0.24;
                let reach = self
                    .world
                    .ray(from, -outward, 1.32, 0)
                    .filter(|h| h.normal.dot(outward) > 0.4)
                    .map_or(0.6, |h| h.distance);
                let goal = from - outward * (reach - offset - 0.14 * lift);
                let pole = right * sign * 0.78
                    + if hand {
                        outward - Vec3::Y * 0.4
                    } else {
                        -outward
                    };
                let Some((hinge, tip)) = solve_limb(base, pole, goal, a, b) else {
                    for node in nodes {
                        draw(node, axis * node.matrix);
                    }
                    continue;
                };
                let align = |old: Mat4, dir: Vec3, at: Vec3, to: Vec3| {
                    let q = Quat::from_rotation_arc(
                        -old.y_axis.truncate().normalize(),
                        dir.normalize(),
                    );
                    Mat4::from_rotation_translation(q, to - q * at)
                };
                let upper_rot = align(top, hinge - base, base, base);
                let lower_rot = align(bottom, tip - hinge, elbow, hinge);
                let contact = Mat4::from_translation(tip - wrist);
                for (i, node) in nodes.iter().enumerate() {
                    let xform = if i < joint {
                        upper_rot
                    } else if i < end {
                        lower_rot
                    } else {
                        contact
                    };
                    draw(node, xform * axis * node.matrix);
                }
            }
        }
    }
}
