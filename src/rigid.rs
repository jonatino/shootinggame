//! 120 Hz chassis and character contacts. The reference solver uses double
//! precision. Rounding a nearly level axle early can switch the support
//! corner and hence the sign of the torque applied by the next contact.
use crate::*;
use volta::glam::{DMat3, DQuat, DVec3};
pub const DT: f64 = 1. / crate::game::HZ as f64;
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
    // Project directly onto the SAT axes used to detect this contact.
    // Rotating back through a quaternion can change the sign at zero
    // and pick the opposite end of a long box for the torque arm.
    fn support_point(center: DVec3, axes: DMat3, half: DVec3, dir: DVec3) -> DVec3 {
        let mut point = center;
        for i in 0..3 {
            let axis = axes.col(i);
            point += axis
                * if dir.dot(axis) >= 0. {
                    half[i]
                } else {
                    -half[i]
                };
        }
        point
    }
    // Unit normal points out of the supporting surface. Solve velocity at the
    // contact, including the angular contribution of an off-centre impact.
    fn contact(&mut self, point: DVec3, n: DVec3, depth: f64, dt: f64, surface: (f64, f64)) {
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
        let target = (penetration * 0.2 / dt).max(-speed * (bounce * surface.0).sqrt());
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
        let friction = load * (grip * surface.1).sqrt();
        let v = self.vel + self.spin.cross(r);
        let slide = v - n * n.dot(v);
        if slide.length_squared() > 1e-10 {
            let tangent = slide.normalize();
            let drag = tangent * impulse(self, tangent, slide.length()).min(friction);
            self.vel -= drag / self.mass;
            self.spin -= self.inertia(r.cross(drag));
        }
        self.roll(n, rolling, friction);
    }
    fn roll(&mut self, n: DVec3, rolling: f64, friction: f64) {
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
    pub fn collide_pair(&mut self, b: &mut Self, dt: f64) -> bool {
        if self.pos.distance_squared(b.pos) > (self.half.length() + b.half.length()).powi(2) {
            return false;
        }
        let Some((depth, n, p)) = self.overlap(b.pos, b.rot, b.half, self.pos) else {
            return false;
        };
        self.supported |= n.y > 0.18;
        b.supported |= n.y < -0.18;
        let inv = self.mass.recip() + b.mass.recip();
        let pen = (depth - 0.002).max(0.);
        let shift = n * (pen * 0.78 / inv).min(0.3);
        self.pos += shift / self.mass;
        b.pos -= shift / b.mass;
        let ra = p - self.pos;
        let rb = p - b.pos;
        let relative = |a: &Self, b: &Self| a.vel + a.spin.cross(ra) - b.vel - b.spin.cross(rb);
        let impulse = |a: &mut Self, b: &mut Self, axis: DVec3, dv: f64, limit: f64| {
            let ca = ra.cross(axis);
            let cb = rb.cross(axis);
            let j =
                (dv / (inv + ca.dot(a.inertia(ca)) + cb.dot(b.inertia(cb)))).clamp(-limit, limit);
            a.vel += axis * j / a.mass;
            b.vel -= axis * j / b.mass;
            a.spin += a.inertia(ca * j);
            b.spin -= b.inertia(cb * j);
            j
        };
        let speed = relative(self, b).dot(n);
        let target = (pen * 0.2 / dt).max(-0.12 * speed);
        let mut load = impulse(self, b, n, (target - speed).max(0.), f64::INFINITY);
        if speed < 0.2 && n.y.abs() > 0.18 {
            load = load.max((if n.y > 0. { self.mass } else { b.mass }) * 9.81 * dt * n.y.abs());
        }
        let slide = relative(self, b).reject_from_normalized(n);
        let friction = load * 0.58;
        if slide.length_squared() > 1e-10 {
            impulse(self, b, slide.normalize(), -slide.length(), friction);
        }
        self.roll(n, 0.11, friction);
        b.roll(n, 0.11, friction);
        true
    }
    pub fn floor(&mut self, height: f64, dt: f64) -> Option<(Vec3, f32)> {
        let foot = Self::support_point(self.pos, DMat3::from_quat(self.rot), self.half, -DVec3::Y);
        if foot.y < height {
            let speed = -self.vel.y;
            self.contact(
                foot.with_y(height),
                DVec3::Y,
                height - foot.y,
                dt,
                (0.06, 0.88),
            );
            if speed > 3.2 {
                return Some((foot.with_y(height).as_vec3(), speed as f32));
            }
        }
        None
    }

    // Test all face normals and edge cross-products against a live voxel.
    fn overlap(
        &self,
        center: DVec3,
        rot: DQuat,
        half: DVec3,
        bounds_center: DVec3,
    ) -> Option<(f64, DVec3, DVec3)> {
        let delta = self.pos - center;
        let ra = DMat3::from_quat(self.rot);
        let rb = DMat3::from_quat(rot);
        let a = [ra.x_axis, ra.y_axis, ra.z_axis];
        let b = [rb.x_axis, rb.y_axis, rb.z_axis];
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
            let depth = (ra.transpose() * n).abs().dot(self.half)
                + (rb.transpose() * n).abs().dot(half)
                - distance.abs();
            if depth <= 0. {
                return None;
            }
            if depth < best {
                best = depth;
                normal = if distance < 0. { -n } else { n };
            }
        }
        let mut point = (Self::support_point(self.pos, ra, self.half, -normal)
            + Self::support_point(center, rb, half, normal))
            * 0.5;
        // A broad face transfers momentum through its actual overlap.
        let axis = normal.abs().max_position();
        if normal[axis].abs() > 0.72 {
            let a = ra.abs() * self.half;
            let b = rb.abs() * half;
            let lo = (bounds_center - a).max(center - b);
            let hi = (bounds_center + a).min(center + b);
            for j in 0..3 {
                if j != axis && hi[j] >= lo[j] {
                    point[j] = (lo[j] + hi[j]) * 0.5;
                }
            }
        }
        Some((best, normal, point))
    }
    pub fn speed_at(&self, p: Vec3) -> Vec3 {
        (self.vel + self.spin.cross(p.as_dvec3() - self.pos)).as_vec3()
    }
    pub fn impulse(&mut self, p: Vec3, j: Vec3) {
        let r = p.as_dvec3() - self.pos;
        self.vel += j.as_dvec3() / self.mass;
        self.spin += self.inertia(r.cross(j.as_dvec3()));
    }
    pub fn inverse_mass_at(&self, p: Vec3, n: Vec3) -> f32 {
        let axis = (p.as_dvec3() - self.pos).cross(n.as_dvec3());
        (self.mass.recip() + axis.dot(self.inertia(axis))) as f32
    }
    // Intersect the intervals of overlap on all 15 separating axes. Use
    // the integrated orientation throughout this very short translation.
    fn entry(
        &self,
        start: DVec3,
        motion: DVec3,
        center: DVec3,
        rot: DQuat,
        half: DVec3,
    ) -> Option<f64> {
        let ra = DMat3::from_quat(self.rot);
        let rb = DMat3::from_quat(rot);
        let a = [ra.x_axis, ra.y_axis, ra.z_axis];
        let b = [rb.x_axis, rb.y_axis, rb.z_axis];
        let mut enter = f64::NEG_INFINITY;
        let mut exit = 1_f64;
        for n in a
            .into_iter()
            .chain(b)
            .chain(a.into_iter().flat_map(|u| b.map(|v| u.cross(v))))
        {
            if n.length_squared() < 1e-10 {
                continue;
            }
            let radius =
                (ra.transpose() * n).abs().dot(self.half) + (rb.transpose() * n).abs().dot(half);
            let offset = (start - center).dot(n);
            let speed = motion.dot(n);
            if speed.abs() < 1e-10 {
                if offset.abs() > radius {
                    return None;
                }
                continue;
            }
            let lo = (-radius - offset) / speed;
            let hi = (radius - offset) / speed;
            enter = enter.max(lo.min(hi));
            exit = exit.min(lo.max(hi));
            if enter > exit {
                return None;
            }
        }
        // Leave existing overlaps to the discrete contact solver.
        (enter >= 0.).then_some(enter)
    }
    pub fn sweep_world(&mut self, world: &voxel::World, start: DVec3) {
        let motion = self.pos - start;
        let distance = motion.length();
        if distance < (0.5 * self.half.min_element()).max(0.025) {
            return;
        }
        let mid = start + motion * 0.5;
        let radius = (self.half.length() + distance * 0.5) as f32;
        let mut t = 1_f64;
        for b in &world.bodies {
            if !b.grid.fixed || !b.near(mid.as_vec3(), radius) {
                continue;
            }
            let local = b.local(mid.as_vec3());
            for collider in &b.boxes {
                if ((local - collider.center).abs() - collider.half).max_element() > radius {
                    continue;
                }
                if let Some(hit) = self.entry(
                    start,
                    motion,
                    b.world(collider.center).as_dvec3(),
                    b.grid.rot.as_dquat(),
                    collider.half.as_dvec3(),
                ) {
                    t = t.min(hit);
                }
            }
        }
        // Leave the 0.2 mm overlap needed to resolve spin, friction and damage.
        if t < 1. {
            self.pos = start + motion * (t + 0.0002 / distance).min(1.);
        }
    }

    pub fn collide_world(
        &mut self,
        world: &voxel::World,
        dt: f64,
    ) -> Option<(usize, Vec3, Vec3, f32)> {
        let mut event = None;
        let bounds_center = self.pos;
        // A hole may require more boxes in its chunk. Those new slots
        // follow the original colliders in the contact iteration.
        for added in [false, true] {
            for body in &world.bodies {
                let pos = bounds_center.as_vec3();
                if !body.grid.fixed || !body.near(pos, self.half.length() as f32) {
                    continue;
                }
                let extent = Mat3::from_quat(body.grid.rot.conjugate() * self.rot.as_quat()).abs()
                    * self.half.as_vec3();
                let rot = body.grid.rot.as_dquat();
                let local = body.local(pos);
                for collider in &body.boxes {
                    if collider.added != added {
                        continue;
                    }
                    let center = collider.center;
                    let half = collider.half;
                    if ((center - local).abs() - half - extent).max_element() > 0.05 {
                        continue;
                    }
                    if let Some((depth, normal, point)) = self.overlap(
                        body.world(center).as_dvec3(),
                        rot,
                        half.as_dvec3(),
                        bounds_center,
                    ) {
                        let speed = -normal.dot(self.vel + self.spin.cross(point - self.pos));
                        let strength = (0.125 * self.mass * speed * speed).min(18.);
                        if event.is_none() && speed > 2.6 && strength >= 0.65 {
                            event = Some((
                                body.grid.id,
                                point.as_vec3(),
                                -normal.as_vec3(),
                                strength as f32,
                            ))
                        }
                        let surface = match body.grid.surface {
                            level::Surface::Glass => (0.14, 0.34),
                            level::Surface::Wood => (0.12, 0.58),
                            level::Surface::Masonry => (0.08, 0.88),
                        };
                        self.contact(point, normal, depth, dt, surface);
                    }
                }
            }
        }
        event
    }
}
