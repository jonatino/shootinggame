//! 120 Hz chassis and character contacts. The reference solver uses double
//! precision. Rounding a nearly level axle early can switch the support
//! corner and hence the sign of the torque applied by the next contact.
use crate::*;
use volta::glam::{DQuat, DVec3};
pub const DT: f64 = 1. / 120.;
#[derive(Clone, Copy)]
pub struct Rigid {
    pub pos: DVec3,
    pub vel: DVec3,
    pub rot: DQuat,
    pub spin: DVec3,
    pub half: DVec3,
    pub supported: bool,
    mass: f64,
    inv_inertia: DVec3,
    chassis: bool,
}

impl Rigid {
    pub fn new(pos: Vec3, rot: Quat, half: Vec3, mass: f32, chassis: bool) -> Self {
        let half = (half.as_dvec3() * 1e6).round() / 1e6;
        let sq = half * half;
        Self {
            pos: (pos.as_dvec3() * 1e6).round() / 1e6,
            rot: rot.as_dquat().normalize(),
            half,
            vel: DVec3::ZERO,
            spin: DVec3::ZERO,
            supported: false,
            mass: mass as f64,
            inv_inertia: 3. / (mass as f64 * (DVec3::splat(sq.element_sum()) - sq)),
            chassis,
        }
    }
    pub fn blast(&mut self, center: Vec3) -> bool {
        let delta = self.pos - center.as_dvec3();
        let radius = self.half.length();
        let dist = (delta.length() - radius).max(0.);
        if dist > 3.4 {
            return false;
        }
        let dir = delta.try_normalize().unwrap_or(DVec3::Z);
        let fall = 1. - dist / 3.4;
        let impulse = (10. * (0.18 + fall * 0.5) / self.mass.max(0.25)).min(9.);
        let change = dir * impulse + DVec3::Y * (0.5 + fall * 1.8);
        self.vel += change;
        let lever = -dir * (radius * 0.65).clamp(0.12, 0.8);
        self.spin +=
            self.inertia(lever.cross(change * self.mass)) * if self.chassis { 1. } else { 1.18 };
        true
    }
    pub fn integrate(&mut self, dt: f64) {
        self.supported = false;
        self.vel.y -= 9.81 * dt;
        self.vel *= 0.998_f64.powf(dt * 60.);
        self.spin *= 0.985_f64.powf(dt * 60.);
        self.pos += self.vel * dt;
        if self.spin.length_squared() > 1e-8 {
            self.rot = (DQuat::from_scaled_axis(self.spin * dt) * self.rot).normalize();
        }
    }
    fn inertia(&self, torque: DVec3) -> DVec3 {
        self.rot * (self.inv_inertia * (self.rot.conjugate() * torque))
    }
    fn support(&self, axis: DVec3) -> DVec3 {
        let local = self.rot.conjugate() * axis;
        self.pos
            + self.rot
                * (self.half * DVec3::select(local.cmpge(DVec3::ZERO), DVec3::ONE, DVec3::NEG_ONE))
    }
    // Unit normal points out of the supporting surface. Solve velocity at the
    // contact, including the angular contribution of an off-centre impact.
    fn contact(&mut self, point: DVec3, n: DVec3, depth: f64, dt: f64) {
        self.supported |= n.y > 0.18;
        let penetration = (depth - 0.002).max(0.);
        self.pos += n * (penetration * 0.78).min(0.3 / self.mass);
        let r = point - self.pos;
        let speed = (self.vel + self.spin.cross(r)).dot(n);
        let (bounce, grip, rolling): (f64, f64, f64) = if self.chassis {
            (0.045, 0.04, 0.16)
        } else {
            (0.12, 0.58, 0.11)
        };
        let target = (penetration * 0.2 / dt).max(-speed * (bounce * 0.06).sqrt());
        let impulse = |b: &Self, axis: DVec3, dv: f64| {
            let torque = r.cross(axis);
            dv / (1. / b.mass + torque.dot(b.inertia(torque)))
        };
        let j = impulse(self, n, (target - speed).max(0.));
        self.vel += n * (j / self.mass);
        self.spin += self.inertia(r.cross(n * j));
        let load = if speed < 0.2 && n.y > 0.18 {
            j.max(self.mass * 9.81 * n.y * dt)
        } else {
            j
        };
        if load <= 0. {
            return;
        }
        let friction = load * (grip * 0.88).sqrt();
        let v = self.vel + self.spin.cross(r);
        let slide = v - n * n.dot(v);
        if slide.length_squared() > 1e-10 {
            let tangent = slide.normalize();
            let drag = tangent * impulse(self, tangent, slide.length()).min(friction);
            self.vel -= drag / self.mass;
            self.spin -= self.inertia(r.cross(drag));
        }
        let twist = self.spin.dot(n);
        let roll = self.spin - n * twist;
        let radius = self.half.length();
        if roll.length_squared() > 1e-10 {
            self.spin -= self.inertia(roll.normalize() * (friction * (radius * rolling).max(0.01)));
        }
        if twist.abs() > 1e-5 {
            let delta = self.inertia(n * (twist.signum() * friction * (radius * 0.012).max(0.006)));
            self.spin -= delta * (twist.abs() / delta.dot(n).abs()).min(1.);
        }
    }
    pub fn floor(&mut self, height: f64, dt: f64) {
        let foot = self.support(-DVec3::Y);
        if foot.y < height {
            self.contact(foot.with_y(height), DVec3::Y, height - foot.y, dt);
        }
    }

    // Test all face normals and edge cross-products against a live voxel.
    fn overlap(&self, center: DVec3, rot: DQuat, half: DVec3) -> Option<(f64, DVec3, DVec3)> {
        let delta = self.pos - center;
        let a = DVec3::AXES.map(|v| self.rot * v);
        let b = DVec3::AXES.map(|v| rot * v);
        let mut best = f64::INFINITY;
        let mut normal = DVec3::ZERO;
        let axes = a
            .into_iter()
            .chain(b)
            .chain(a.into_iter().flat_map(|u| b.map(|v| u.cross(v))));
        for axis in axes {
            if axis.length_squared() < 1e-10 {
                continue;
            }
            let n = axis.normalize();
            let distance = delta.dot(n);
            let depth = (self.rot.conjugate() * n).abs().dot(self.half)
                + (rot.conjugate() * n).abs().dot(half)
                - distance.abs();
            if depth <= 0. {
                return None;
            }
            if depth < best {
                best = depth;
                normal = if distance < 0. { -n } else { n };
            }
        }
        let point = center + normal * (rot.conjugate() * normal).abs().dot(half);
        Some((best, normal, point))
    }
    pub fn collide_world(&mut self, world: &voxel::World, dt: f64) {
        let mut deepest = None;
        for body in &world.bodies {
            let pos = self.pos.as_vec3();
            if !body.near(pos, self.half.length() as f32) {
                continue;
            }
            let extent = Mat3::from_quat(body.grid.rot.conjugate() * self.rot.as_quat()).abs()
                * self.half.as_vec3();
            let rot = body.grid.rot.as_dquat();
            let half = DVec3::splat(body.grid.step as f64 * 0.5);
            body.region(body.local(pos), extent, |i| {
                if let Some(hit) = self.overlap(body.pos(i).as_dvec3(), rot, half)
                    && deepest.is_none_or(|(depth, _, _)| hit.0 > depth)
                {
                    deepest = Some(hit);
                }
            });
        }
        if let Some((depth, normal, point)) = deepest {
            self.contact(point, normal, depth, dt);
        }
    }
}
