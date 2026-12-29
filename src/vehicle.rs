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
    yaw: f32,
    yaw_rate: f32,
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
            grounded: true,
            gear: 1.,
            turret: 0.,
            tracks: [0.; 2],
            yaw: 0.,
            yaw_rate: 0.,
            ram: 0.,
        }
    }
    fn forces(&mut self, s: &VehicleSpec, input: Controls, driving: bool, dt: f32) {
        let fwd = Quat::from_rotation_y(self.yaw) * -Vec3::Z;
        let side = fwd.cross(Vec3::Y);
        let speed = self.vel.dot(fwd);
        let throttle = input.forward;
        let turn = -input.side;
        self.steer += (turn * s.steering - self.steer) * blend(8., dt);
        self.ram -= dt;
        self.vel.y -= 9.81 * dt;
        if s.flight {
            self.spool += (if driving { 1. } else { 0. } - self.spool)
                * blend(if driving { 3.5 } else { 0.8 }, dt);
            self.rotor += self.spool * 34. * dt;
            if driving {
                let target = throttle * if throttle < 0. { 8. } else { s.top_speed };
                let dv = (target - speed).clamp(-s.acceleration * dt, s.acceleration * dt);
                self.vel += fwd * dv * self.spool - side * self.vel.dot(side) * blend(2., dt);
                let vertical = (input.space as i32 - input.ctrl as i32) as f32;
                self.vel.y += self.spool
                    * (9.81 * dt + (vertical * 7. - (self.vel.y + 9.81 * dt)) * blend(3., dt));
                self.yaw_rate += (turn * s.steering - self.yaw_rate) * blend(5., dt);
            }
            let gear = if !driving || self.pos.y - s.half.y < 4. || self.vel.y < -0.5 {
                1.
            } else {
                0.
            };
            self.gear += (gear - self.gear) * blend(2., dt);
        } else if self.grounded {
            let reversing = throttle * speed < 0.;
            if !input.space
                && (reversing || speed.abs() < if throttle < 0. { 9. } else { s.top_speed })
            {
                self.vel += fwd * throttle * s.acceleration * dt * if reversing { 1.8 } else { 1. };
            }
            self.vel -= side * self.vel.dot(side) * blend(8., dt);
            self.vel -= fwd
                * speed
                * blend(
                    if input.space {
                        7.
                    } else if driving {
                        0.08
                    } else {
                        2.
                    },
                    dt,
                );
            let rate = if s.tracked {
                turn * s.steering * if speed < -0.5 { -1. } else { 1. }
            } else {
                speed * self.steer.tan() / (s.half.z * 1.28)
            };
            self.yaw_rate += (rate - self.yaw_rate) * blend(9., dt);
        }
        self.yaw += self.yaw_rate * dt;
        self.wheels -= speed * dt / s.wheel;
        if s.tracked {
            for (phase, side) in self.tracks.iter_mut().zip([-1., 1.]) {
                *phase += dt * (speed + self.yaw_rate * side * s.half.x);
            }
        }
        let tilt = if s.flight && !self.grounded {
            self.spool
        } else {
            0.
        };
        self.rot = Quat::from_rotation_y(self.yaw)
            * Quat::from_rotation_x(-throttle * 0.09 * tilt)
            * Quat::from_rotation_z(turn * 0.14 * tilt);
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
                (dist <= 2. && v.vel.length() <= 3. && self.visible(p, v.pos, VEHICLE + i))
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
                self.input = Controls::default();
                self.message("On foot — E to drive");
                return true;
            }
            self.message("Exit blocked — move to an open space");
            return true;
        }
        if let Some(i) = self.nearby_vehicle() {
            self.input = Controls::default();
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
                let delta = self.camera.yaw - v.yaw - v.turret;
                v.turret += delta.sin().atan2(delta.cos()).clamp(-0.65 * dt, 0.65 * dt);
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
                            self.camera.shake = 0.12;
                        }
                    }
                    if broken {
                        v.vel *= 0.86
                    } else if !mobile {
                        v.vel -= dir * speed;
                        v.yaw_rate *= 0.4
                    }
                }
            }
            let v = &mut self.vehicles[i];
            v.pos += v.vel * dt;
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
            v.grounded = v.pos.y <= floor + h.y + 0.002 && v.vel.y <= 0.;
            if v.grounded {
                v.pos.y = floor + h.y;
                v.vel.y = 0.;
            }
        }
    }
}
