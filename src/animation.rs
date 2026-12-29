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
        Sample {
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
        let pos = self.sample().point(|p| p.muzzle);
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
        Mat4::from_scale_rotation_translation(
            scale,
            q,
            self.point(|p| p.bones[i].w_axis.truncate()),
        )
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
    let Some(d) = (target - hip).try_normalize() else {
        return;
    };
    let bend = (knee - hip).reject_from_normalized(d).normalize_or_zero();
    if bend == Vec3::ZERO {
        return;
    }
    let reach = target
        .distance(hip)
        .clamp(THIGH - SHIN + 0.001, THIGH + SHIN - 0.001);
    let along = (reach * reach + THIGH * THIGH - SHIN * SHIN) / (2. * reach);
    let new_knee = hip + d * along + bend * (THIGH * THIGH - along * along).max(0.).sqrt();
    let new_ankle = hip + d * reach;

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
