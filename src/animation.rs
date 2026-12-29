//! Mix the authored pose clips in rig space. Drawing and shooting must use
//! the same time, locomotion, landing, pitch and recoil sample.
use crate::{game::*, level::*, *};

// The weapon is mounted on the leaning upper body. Store its last visible
// transform across simulation ticks (including a press between frames).
const MOUNTS: [Vec3; 6] = [
    vec3(-0.62, 1.34, 0.12),
    vec3(-0.44, 1.34, 0.19),
    vec3(-0.43, 1.34, 0.18),
    vec3(-0.4, 1.37, 0.17),
    vec3(-0.42, 1.35, 0.19),
    vec3(-0.62, 1.34, 0.12),
];
const TIPS: [Vec3; 6] = [
    vec3(0., 0.02, -0.21),
    vec3(0., 0., -0.58),
    vec3(0., 0.01, -0.62),
    vec3(0., 0.02, -0.82),
    vec3(0., 0., -0.86),
    vec3(0., 0.04, -0.12),
];
const PRIMARY: [Vec3; 6] = [
    vec3(0., -0.05, -0.03),
    vec3(0., -0.07, 0.14),
    vec3(0., -0.07, 0.22),
    vec3(0., -0.07, 0.05),
    vec3(0., -0.09, 0.18),
    vec3(0., -0.05, -0.03),
];
const SUPPORT: [Option<Vec3>; 6] = [
    None,
    Some(vec3(-0.05, -0.03, -0.18)),
    Some(vec3(-0.05, -0.025, -0.25)),
    Some(vec3(-0.04, -0.015, -0.28)),
    Some(vec3(-0.06, -0.02, -0.24)),
    None,
];

// Work in the tilted chest frame so turning, landing and gait move the
// shoulders, weapon and hands together. Only the end target is damped.
struct Arm {
    shoulder: Vec3,
    target: Option<Vec3>,
    palm: Quat,
    transforms: [Mat4; 3],
}
impl Arm {
    fn new(x: f32) -> Self {
        Self {
            shoulder: vec3(x, 1.51, -0.24),
            target: None,
            palm: Quat::IDENTITY,
            transforms: [Mat4::IDENTITY; 3],
        }
    }
    fn solve(&mut self, goal: Vec3, pole: Vec3, grip: Option<Quat>, blend: f32) {
        let target = self.target.map_or(goal, |prev| prev.lerp(goal, blend));
        let d = (target - self.shoulder).normalize_or(Vec3::NEG_Y);
        let target = self.shoulder + d * self.shoulder.distance(target).clamp(0.1, 0.74);
        let bend = pole
            .reject_from_normalized(d)
            .normalize_or(d.any_orthonormal_vector());
        let Some((joint, tip)) = solve_limb(self.shoulder, bend, target, 0.42, 0.33) else {
            return;
        };
        self.target = Some(tip);
        // A bend pole fixes twist even when a forearm points straight up.
        let frame = |start: Vec3, end: Vec3| {
            let y = (start - end).normalize();
            let x = bend
                .reject_from_normalized(y)
                .normalize_or(y.any_orthonormal_vector());
            Quat::from_mat3(&Mat3::from_cols(x, y, x.cross(y))).normalize()
        };
        let upper = frame(self.shoulder, joint);
        let lower = frame(joint, tip);
        let local = grip.map_or(Quat::IDENTITY, |q| lower.conjugate() * q);
        self.palm = self.palm.slerp(local, blend);
        self.transforms = [
            Mat4::from_rotation_translation(upper, self.shoulder),
            Mat4::from_rotation_translation(lower, joint),
            Mat4::from_rotation_translation(lower * self.palm, joint - lower * Vec3::Y * 0.34),
        ];
    }
    // Recover mesh offsets relative to the three joints in the baked pose.
    fn matrices(&self, chest: Mat4, bones: &[Mat4]) -> [Mat4; 3] {
        let roots = [
            bones[3] * Mat4::from_translation(Vec3::Y * 0.21),
            bones[8] * Mat4::from_translation(Vec3::Y * 0.165),
            bones[11] * Mat4::from_translation(vec3(0., 0.045, -0.015)),
        ];
        std::array::from_fn(|i| chest * self.transforms[i] * roots[i].inverse())
    }
}
pub struct WeaponPose {
    arms: [Arm; 2],
    chest: Mat4,
    mount: Vec3,
    angles: Vec3,
    lean: Vec3,
    sprint: f32,
    rotor_speed: f32,
    rotor: f32,
    gun: Mat4,
    pub acceleration: Vec3,
    pub target_heading: f32,
    pub load: f32,
    pub speed: f32,
}
impl Default for WeaponPose {
    fn default() -> Self {
        Self {
            mount: vec3(0.24, 1.23, 0.34),
            angles: Vec3::ZERO,
            lean: Vec3::ZERO,
            sprint: 0.,
            rotor_speed: 0.,
            rotor: 0.,
            gun: Mat4::IDENTITY,
            chest: Mat4::IDENTITY,
            arms: [Arm::new(0.4), Arm::new(-0.4)],
            target_heading: 0.,
            acceleration: Vec3::ZERO,
            load: 0.,
            speed: 0.,
        }
    }
}
fn angle_delta(d: f32) -> f32 {
    d.sin().atan2(d.cos())
}
fn euler(v: Vec3) -> Mat4 {
    Mat4::from_quat(Quat::from_euler(volta::glam::EulerRot::XYZ, v.x, v.y, v.z))
}
impl Sim {
    pub fn update_pose(&mut self, dt: f32) {
        use std::f32::consts::{PI, TAU};
        let p = &mut self.player;
        let pose = &mut self.pose;
        let weapon = self.combat.weapon;
        let ready = p.grounded && p.mode == Mode::Free && p.recovery <= 0.;
        let spinning = ready && weapon == 4 && self.input.fire;
        pose.rotor_speed += (if spinning { 46. } else { 0. } - pose.rotor_speed)
            * blend(if spinning { 18. } else { 8. }, dt);
        pose.rotor = (pose.rotor + pose.rotor_speed * dt) % TAU;
        pose.sprint += (f32::from(p.run) - pose.sprint) * blend(10., dt);
        if p.mode != Mode::Free {
            pose.load *= (-12. * dt).exp();
            pose.acceleration *= (-12. * dt).exp();
            pose.speed = 0.;
            return;
        }
        let now = self.ticks as f32 / 120.;
        let walk = p.grounded && pose.speed > 0.01;
        let run = pose.sprint * f32::from(walk);
        if walk {
            p.phase = (p.phase + dt * (10.2 + 4. * (pose.speed / WALK).min(1.) + run * 7.2)) % TAU;
        }
        let sway = p.phase.sin() * f32::from(walk);
        let step = (2. * p.phase).cos() * f32::from(walk);
        let bounce = step * (0.058 + 0.045 * run);
        let yaw = pose.target_heading;
        p.heading += angle_delta(yaw - p.heading) * blend(22., dt);
        let local = Quat::from_rotation_y(-p.heading - PI);
        let vel = (local * p.vel / WALK).clamp(Vec3::NEG_ONE, Vec3::ONE);
        let accel = local * pose.acceleration;
        let turn = (angle_delta(yaw - p.heading) * 0.8).clamp(-1., 1.);
        let aim = local * self.camera.dir;
        let roll = self.combat.kick_roll * f32::from(ready);
        let kick = self.combat.recoil * f32::from(ready);
        let recoil = self.combat.kick_pitch * f32::from(ready);
        let stride = if p.run {
            0.07
        } else if walk {
            0.025
        } else if !p.grounded {
            -0.08
        } else {
            0.
        };
        let lean = vec3(
            (vel.z * 0.08 + pose.load * 0.025 + accel.z * 0.045 + stride
                - p.landing * 0.1
                - kick * 0.045)
                .clamp(-0.08, 0.2),
            0.,
            (-vel.x * 0.035 + turn * 0.045 + roll * 0.25).clamp(-0.14, 0.14),
        );
        pose.lean = pose.lean.lerp(lean, blend(10., dt));
        let ratio = (self.combat.cooldown / combat::ROF[weapon]).clamp(0., 1.) as f32;
        let shift = if walk {
            vec3(
                sway * (0.026 + run * 0.045) + vel.x * 0.018,
                -step * (0.03 + run * 0.045) - pose.load * 0.02,
                p.phase.cos() * (0.02 + run * 0.035) - vel.z * 0.018,
            )
        } else {
            vec3((now * 0.8).cos() * 0.0025, (now * 1.2).sin() * 0.003, 0.)
        };
        let target = MOUNTS[weapon]
            + shift
            + vec3(0.055, -0.19, 0.18) * pose.sprint
            + vec3(
                accel.x * 0.022,
                -accel.z * 0.022 + p.landing * 0.025 + kick * 0.014,
                -ratio * 0.07 - kick * 0.045 + accel.z * 0.018,
            );
        pose.mount = pose.mount.lerp(target, blend(16., dt));
        let pitch = (-aim.y).atan2(flat(aim).length().max(0.001))
            - ratio * if weapon == 3 { 0.08 } else { 0.045 }
            + pose.sprint * 0.33
            - recoil * 0.72
            + step * (0.02 + run * 0.035);
        let azimuth = aim.x.atan2(aim.z.max(0.001)).clamp(-1.35, 1.35) + PI;
        let bank = sway * (0.05 + run * 0.065) - pose.sprint * 0.18 - vel.x * 0.035
            + turn * 0.04
            + roll * 0.8;
        pose.angles.x += (pitch - pose.angles.x) * blend(18., dt);
        pose.angles.y += angle_delta(azimuth - pose.angles.y) * blend(18., dt);
        pose.angles.z += (bank - pose.angles.z) * blend(16., dt);
        // The authored player faces +Z. Rust's player faces -Z.
        pose.chest = Mat4::from_translation(Vec3::Y * (0.15 + bounce))
            * Mat4::from_rotation_y(PI)
            * euler(pose.lean);
        pose.gun = pose.chest * Mat4::from_translation(pose.mount) * euler(pose.angles);

        let follow = blend(18., dt);
        let two_handed = ready && weapon != 0;
        let lift = if ready {
            if weapon == 0 { 0.018 } else { 0.032 }
        } else {
            0.
        } + kick * 0.018;
        let height = 1.51 + lift;
        let depth = -0.24 + f32::from(ready) * 0.035 - kick * 0.03;
        let swing = sway * (0.035 + run * 0.04);
        let travel = if walk {
            p.phase.cos() * (0.03 + run * 0.05)
        } else {
            0.
        };
        let [left, right] = &mut pose.arms;
        left.shoulder = left.shoulder.lerp(
            vec3(
                if two_handed { 0.28 } else { 0.4 },
                height + swing,
                depth - travel + f32::from(two_handed) * 0.24,
            ),
            follow,
        );
        right.shoulder = right
            .shoulder
            .lerp(vec3(-0.4, height - swing, depth + travel), follow);

        let orientation = Quat::from_mat4(&euler(pose.angles));
        let handle = |p: Vec3| pose.mount + orientation * p;
        let support = SUPPORT[weapon];
        let offhand = vec3(
            0.35 - sway * (0.018 + run * 0.014),
            0.82 + (-sway).max(0.) * (0.05 + run * 0.045),
            0.02 - sway * (0.16 + run * 0.12),
        );
        let load = if support.is_some() { 1. } else { 0.42 };
        let sprint = pose.sprint;
        left.solve(
            support.map_or(offhand, handle),
            vec3(
                1. + load * 0.16 - sprint * 0.18 + accel.x * 0.22,
                -0.27 - sprint * 0.07 - accel.z * 0.04 - kick * 0.07,
                -0.7 - load * 0.05,
            ),
            support.map(|_| orientation * Quat::from_rotation_y(-PI * 0.5)),
            follow,
        );
        right.solve(
            handle(PRIMARY[weapon]),
            vec3(
                -1. - load * 0.08 + sprint * 0.18 + accel.x * 0.16,
                -0.31 - sprint * 0.04 - accel.z * 0.035 - kick * 0.07,
                -0.76,
            ),
            Some(orientation * Quat::from_rotation_y(PI * 0.5)),
            follow,
        );
    }
}

pub struct Sample<'a> {
    pub rig: &'a Rig,
    a: &'a Pose,
    b: &'a Pose,
    phase: f32,
    weight: f32,
    aim: &'a Pose,
    pitch: f32,
    recoil: f32,
    weapon: Mat4,
    rotor: Option<Mat4>,
    arms: [(usize, [Mat4; 3]); 2],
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
        let pivot = rig.idle.muzzle - TIPS[self.combat.weapon];
        Sample {
            arms: std::array::from_fn(|side| {
                let start = self.level.arm_starts[side];
                (
                    start,
                    self.pose.arms[side].matrices(self.pose.chest, &rig.idle.bones[start..]),
                )
            }),
            weapon_start: self.level.leg_starts[1] + 5,
            weapon: self.pose.gun * Mat4::from_translation(-pivot),
            rotor: (self.combat.weapon == 4).then(|| {
                self.pose.gun
                    * Mat4::from_rotation_z(self.pose.rotor)
                    * Mat4::from_translation(-pivot)
            }),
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
        let pos = self.pose.gun.transform_point3(TIPS[self.combat.weapon]);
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
        for (start, transforms) in &self.arms {
            let offset = i.wrapping_sub(*start);
            if offset < 18 {
                let part = if offset < 6 {
                    0
                } else if offset < 11 {
                    1
                } else {
                    2
                };
                return transforms[part] * self.rig.idle.bones[i];
            }
        }
        if i >= self.weapon_start {
            let transform = if i >= self.weapon_start + 4 {
                self.rotor.unwrap_or(self.weapon)
            } else {
                self.weapon
            };
            return transform * self.rig.idle.bones[i];
        }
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

use volta::rig::solve_limb;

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
