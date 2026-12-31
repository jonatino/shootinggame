use crate::*;
use game::*;
use level::VehicleSpec;
use voxel::{GROUND, Tool};

pub struct Vehicle {
    pub pos: Vec3,
    pub rot: Quat,
    pub vel: Vec3,
    pub steer: f32,
    pub spool: f32,
    pub rotor: f32,
    pub wheels: f32,
    pub grounded: bool,
    pub gear: f32,
    pub turret: f32,
    pub tracks: [f32; 2],
    body: rigid::Rigid,
    steer_angle: f64,
    engine: f64,
    pub suspension: [f32; 4],
    ram: f32,
}
impl Vehicle {
    pub fn new(spec: &VehicleSpec) -> Self {
        Self {
            pos: spec.pos,
            rot: Quat::IDENTITY,
            vel: Vec3::ZERO,
            steer: 0.,
            spool: 0.,
            rotor: 0.,
            wheels: 0.,
            grounded: false,
            gear: 1.,
            turret: 0.,
            tracks: [0.; 2],
            body: rigid::Rigid::new(spec.pos, Quat::IDENTITY, spec.half, spec.mass, true),
            steer_angle: 0.,
            engine: 0.,
            suspension: [0.; 4],
            ram: 0.,
        }
    }
    pub fn blast(&mut self, p: Vec3) {
        self.sync();
        self.body.blast(p);
        self.vel = self.body.vel.as_vec3();
    }
    fn sync(&mut self) {
        let b = &mut self.body;
        if self.pos != b.pos.as_vec3() {
            b.pos = self.pos.as_dvec3();
        }
        if self.vel != b.vel.as_vec3() {
            b.vel = self.vel.as_dvec3();
        }
        if self.rot != b.rot.as_quat() {
            b.rot = self.rot.as_dquat().normalize();
        }
    }
    fn forces(&mut self, s: &VehicleSpec, input: Controls, driving: bool, dt: f32) {
        use volta::glam::DVec3;
        self.ram -= dt;
        self.sync();
        let b = &mut self.body;
        let dt = if dt == STEP { rigid::DT } else { dt as f64 };
        let blend = |rate: f64| 1. - (-rate * dt).exp();
        let fwd = b.rot * -DVec3::Z;
        let side = b.rot * DVec3::X;
        let up = b.rot * DVec3::Y;
        let speed = b.vel.dot(fwd);
        let throttle = input.forward as f64;
        let turn = -input.side as f64;
        let steering = (s.steering as f64 * 100.).round() / 100.;
        self.steer_angle += (turn * steering - self.steer_angle) * blend(8.);
        self.steer = self.steer_angle as f32;
        if s.flight {
            self.engine +=
                (f64::from(driving) - self.engine) * blend(if driving { 3.5 } else { 0.8 });
            self.spool = self.engine as f32;
            self.rotor += (self.engine * 34. * dt) as f32;
            if driving {
                let target = throttle
                    * if throttle < 0. {
                        8.
                    } else {
                        s.top_speed as f64
                    };
                let max = s.acceleration as f64 * dt;
                b.vel += fwd * ((target - speed).clamp(-max, max) * self.engine);
                b.vel -= side * (b.vel.dot(side) * blend(2.));
                if up.y > 0.35 {
                    let vertical = f64::from(input.space) - f64::from(input.ctrl);
                    b.vel.y += self.engine * (9.81 * dt + (vertical * 7. - b.vel.y) * blend(3.));
                    let flight = f64::from(!self.grounded);
                    b.spin.x -=
                        (up.z + throttle * 0.09 * flight) * 10. * dt + b.spin.x * (4. * dt).min(1.);
                    b.spin.z +=
                        (up.x + turn * 0.14 * flight) * 10. * dt - b.spin.z * (4. * dt).min(1.);
                }
                b.spin.y += (turn * steering - b.spin.y) * blend(5.);
            }
            // Only the jet retracts its landing gear.
            if s.retractable_gear {
                let deploy = !driving || b.pos.y - b.half.y < 4. || b.vel.y < -0.5;
                self.gear += (f32::from(deploy) - self.gear) * blend(2.) as f32;
            }
        } else if self.grounded && up.y > 0.35 {
            let reversing = throttle * speed < 0.;
            if !input.space
                && (reversing
                    || speed.abs()
                        < if throttle < 0. {
                            9.
                        } else {
                            s.top_speed as f64
                        })
            {
                b.vel += fwd
                    * (throttle * s.acceleration as f64 * if reversing { 1.8 } else { 1. } * dt);
            }
            b.vel -= side * (b.vel.dot(side) * blend(8.));
            b.vel -= fwd
                * (speed
                    * blend(if input.space {
                        7.
                    } else if driving {
                        0.08
                    } else {
                        2.
                    }));
            let rate = if s.tracked {
                turn * steering * if speed < -0.5 { -1. } else { 1. }
            } else {
                speed * self.steer_angle.tan() / (b.half.z * 1.28)
            };
            b.spin.y += (rate - b.spin.y) * blend(9.);
            b.spin.x -= up.z * 12. * dt + b.spin.x * (5. * dt).min(1.);
            b.spin.z += up.x * 12. * dt - b.spin.z * (5. * dt).min(1.);
        }
        self.wheels -= (speed * dt / s.wheel as f64) as f32;
        if s.tracked {
            for (phase, sign) in self.tracks.iter_mut().zip([-1., 1.]) {
                *phase += (dt * (speed + b.spin.y * sign * b.half.x)) as f32;
            }
        }
        b.integrate(dt);
        self.vel = b.vel.as_vec3();
        self.rot = b.rot.as_quat();
    }
    fn finish(&mut self, old: Vec3, floor: f32, dt: f32) {
        let dt = if dt == STEP { rigid::DT } else { dt as f64 };
        let b = &mut self.body;
        // The swept bumper can have transferred momentum after integration.
        if self.vel != b.vel.as_vec3() {
            b.vel = self.vel.as_dvec3();
            b.pos = old.as_dvec3() + b.vel * dt;
        }
        for _ in 0..4 {
            b.floor(floor as f64, dt);
        }
        self.grounded = b.supported;
        self.pos = b.pos.as_vec3();
        self.vel = b.vel.as_vec3();
    }
}
impl Sim {
    pub fn nearby_vehicle(&self) -> Option<usize> {
        if self.player.mode != Mode::Free {
            return None;
        }
        let p = self.player.pos + Vec3::Y * 0.8;
        self.vehicles
            .iter()
            .enumerate()
            .filter_map(|(i, v)| {
                let local = v.rot.conjugate() * (p - v.pos);
                let h = self.level.fleet[i].half;
                let dist = (local.abs() - h).max(Vec3::ZERO).length();
                (dist <= 2.
                    && v.vel.length() <= 3.
                    && self.visible(self.player.pos + Vec3::Y, v.pos, VEHICLE + i))
                .then_some((i, dist))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map(|x| x.0)
    }
    pub fn interact_vehicle(&mut self) -> bool {
        if let Mode::Drive(i) = self.player.mode {
            let v = &self.vehicles[i];
            let s = &self.level.fleet[i];
            if s.flight && !v.grounded {
                self.message("Land before exiting");
                return true;
            }
            if v.vel.length() > 2.5 {
                self.message("Brake to a stop before exiting");
                return true;
            }
            for dir in [Vec3::X, -Vec3::X, Vec3::Z, -Vec3::Z] {
                let mut p = v.pos + v.rot * (dir * (s.half + 0.85));
                p.y = self.floor(p + Vec3::Y);
                if (p.y - v.pos.y + s.half.y).abs() > 1.5
                    || !self.clear(p, 0)
                    || !self.visible(v.pos, p + Vec3::Y, VEHICLE + i)
                {
                    continue;
                }
                self.player.mode = Mode::Free;
                self.player.pos = p;
                self.player.vel = Vec3::ZERO;
                self.player.grounded = true;
                self.input.clear();
                self.message(
                    self.input
                        .prompt("On foot — E to drive", "On foot · Tap USE to drive"),
                );
                return true;
            }
            self.message("Exit blocked — move to an open space");
            return true;
        }
        if let Some(i) = self.nearby_vehicle() {
            self.input.clear();
            self.player.mode = Mode::Drive(i);
            self.player.grounded = false;
            self.player.run = false;
            self.player.jump_buffer = 0.;
            return true;
        }
        false
    }
    pub fn drive(&mut self, dt: f32) {
        for i in 0..self.vehicles.len() {
            let driving = self.player.mode == Mode::Drive(i);
            let v = &mut self.vehicles[i];
            let s = &self.level.fleet[i];
            if !driving
                && v.grounded
                && v.body.spin.length_squared() < 0.001
                && v.vel.length_squared() < 0.0001
                && v.spool < 0.001
                && v.pos.y <= s.half.y + 0.001
            {
                continue;
            }
            v.forces(
                s,
                if driving {
                    self.input
                } else {
                    Controls::default()
                },
                driving,
                dt,
            );
            if driving && s.tracked {
                let target = self.camera.yaw - heading(v.rot * -Vec3::Z);
                v.turret = volta::math::approach_angle(v.turret, target, 0.65 * dt);
            }
            let h = s.half;
            let old = v.pos;
            let rotation = v.rot;
            let dir = flat(v.vel).normalize_or_zero();
            let travel = flat(v.vel).length() * dt;
            if travel > 0.00001 {
                // Sweep the leading face at tire, bumper and roof height.
                let local = v.rot.conjugate() * dir;
                let axis = if local.x.abs() > local.z.abs() { 0 } else { 2 };
                let lateral = 2 - axis;
                let mut nearest = None;
                let mut point = Vec3::ZERO;
                let mut reach = travel + 0.08;
                for x in [-0.99, -0.5, 0., 0.5, 0.99] {
                    for y in [-0.86, 0., 0.87] {
                        let mut offset = Vec3::Y * y;
                        offset[axis] = local[axis].signum();
                        offset[lateral] = x;
                        let from = old + rotation * (offset * h) - dir * 0.08;
                        if let Some(hit) = self.ray(from, dir, reach, VEHICLE + i) {
                            point = from + dir * hit.distance;
                            nearest = Some(hit);
                            reach = hit.distance
                        }
                    }
                }
                if let Some(hit) = nearest {
                    // Transfer equal and opposite impulses at the swept
                    // contact, including the rotational inertia of loose grids.
                    let normal = if hit.normal.dot(dir) < -0.05 {
                        hit.normal
                    } else {
                        -dir
                    };
                    let mut mobile = false;
                    if hit.body >= VEHICLE && hit.body != GROUND {
                        let other = hit.body - VEHICLE;
                        let rel = (self.vehicles[i].vel - self.vehicles[other].vel).dot(normal);
                        let m = self.level.fleet[other].mass;
                        let j = normal * (-1.08 * rel.min(0.) / (1. / s.mass + 1. / m));
                        self.vehicles[i].vel += j / s.mass;
                        self.vehicles[other].vel -= j / m;
                        mobile = true;
                    } else if let Some(j) = self.world.find(hit.body) {
                        let b = &mut self.world.bodies[j];
                        if !b.grid.fixed {
                            let arm = point - b.center();
                            let rel =
                                (self.vehicles[i].vel - b.vel - b.spin.cross(arm)).dot(normal);
                            let torque = arm.cross(normal);
                            let inv =
                                1. / s.mass + 1. / b.mass + torque.dot(b.inv_inertia() * torque);
                            let impulse = normal * (-1.05 * rel.min(0.) / inv);
                            b.impulse(point, -impulse);
                            self.vehicles[i].vel += impulse / s.mass;
                            mobile = true;
                        }
                    }
                    let v = &mut self.vehicles[i];
                    let speed = flat(v.vel).length();
                    let energy = s.mass * speed * speed / 2.;
                    let mut broken = false;
                    if !mobile && v.ram <= 0. && speed >= 4. {
                        let front = old + dir * (h[axis] + reach - 0.23);
                        let radius = h.x.hypot(h.y + 0.2) * 1.05;
                        broken = self.world.bore(
                            hit.body,
                            front,
                            dir,
                            Tool {
                                power: (0.24 + (energy / 1000.).cbrt() / 13.).min(1.3),
                                radius,
                                length: 0.6 + speed * 0.05,
                                max: ((energy / 450.).round() as usize).min(900),
                                impulse: speed * s.mass * 0.1,
                            },
                        );
                        v.ram = 0.08;
                        if broken {
                            self.world.puff(voxel::Kind::Dust, front, 6, 1.);
                            if driving {
                                self.camera.shake = self.camera.shake.max(0.12);
                            }
                        }
                    }
                    if broken {
                        v.vel *= 0.86
                    } else if !mobile {
                        v.vel -= dir * speed;
                        v.body.spin.y *= 0.4
                    }
                }
            }
            let v = &mut self.vehicles[i];
            v.pos = v.body.pos.as_vec3();
            let mut floor = 0f32;
            for x in [-0.8, 0.8] {
                for z in [-0.72, 0.72] {
                    let p = v.pos + v.rot * vec3(h.x * x, 0., h.z * z);
                    floor = floor.max(self.world.floor(p.with_y(old.y - h.y + 0.18)));
                    if v.vel.y > 0.
                        && self
                            .world
                            .ray(
                                p.with_y(old.y + h.y - 0.01),
                                Vec3::Y,
                                v.vel.y * dt + 0.01,
                                0,
                            )
                            .is_some()
                    {
                        v.vel.y = 0.;
                        v.pos.y = old.y;
                    }
                }
            }
            v.finish(old, floor, dt);
            if !s.flight && !s.tracked {
                for (k, travel) in v.suspension.iter_mut().enumerate() {
                    let offset = vec3(
                        if k >= 2 { 0.86 } else { -0.86 } * h.x,
                        s.wheel - h.y,
                        if k % 2 == 0 { -0.64 } else { 0.64 } * h.z,
                    );
                    let point = v.pos + v.rot * offset;
                    let height = if v.grounded {
                        ((self.world.floor(point) + s.wheel - point.y)
                            / (v.rot * Vec3::Y).y.max(0.4))
                        .clamp(-0.12, 0.16)
                    } else {
                        -0.12
                    };
                    *travel += (height - *travel) * blend(16., dt);
                }
            }
        }
    }
}
