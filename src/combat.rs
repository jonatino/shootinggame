use crate::*;
use game::*;
use level::*;
use voxel::*;

pub const NAMES: [&str; 6] = [
    "PISTOL",
    "RIFLE",
    "SHOTGUN",
    "MACHINE RPG",
    "A-10 20MM CANNON",
    "DEMOLITION CHARGES",
];
const SOUNDS: [&str; 6] = ["pistol", "rifle", "shotgun", "rpg", "cannon", "pickup"];
const ROF: [f64; 6] = [0.16, 0.09, 0.55, 0.075, 0.028, 0.22];
const DAMAGE: [f32; 6] = [22., 14., 9., 250., 110., 0.];
const RPG: Blast = Blast {
    radius: 2.5,
    power: 1.05,
    impulse: 1.,
    fire: 0.35,
};
const CHARGE: Blast = Blast {
    radius: 1.5,
    power: 1.45,
    impulse: 0.8,
    fire: 0.15,
};
const BURST: Blast = Blast {
    radius: 0.7,
    power: 0.72,
    impulse: 0.2,
    fire: 0.04,
};
pub struct Actor {
    pub pos: Vec3,
    pub vel: Vec3,
    pub yaw: f32,
    pub hp: f32,
    pub parts: Vec<f32>,
    pub target: usize,
    pub cooldown: f32,
    pub phase: f32,
    pub attack: bool,
    pub respawn: f32,
    pub tilt: f32,
    pub stride: f32,
    pub recoil: f32,
}
impl Actor {
    fn new(s: &ActorSpec) -> Self {
        Self {
            pos: s.pos,
            vel: Vec3::ZERO,
            yaw: 0.,
            hp: s.hp,
            parts: s.parts.iter().map(|p| p.hp).collect(),
            target: 0,
            cooldown: s.cooldown,
            phase: 0.,
            attack: false,
            respawn: 0.,
            tilt: 0.,
            stride: 0.,
            recoil: 0.,
        }
    }
    pub fn pose(&self, part: &Part) -> Mat4 {
        let mut offset = part.pivot;
        let mut q = part.rot;
        let swing = match part.name.as_str() {
            "leftLeg" => self.stride,
            "rightLeg" => -self.stride,
            "leftArm" if self.attack => -0.98,
            "rightArm" if self.attack => -1.08 - self.recoil * 1.8,
            "gun" => {
                offset.z -= self.recoil * 0.42;
                0.
            }
            _ => 0.,
        };
        if swing != 0. {
            q = Quat::from_rotation_x(swing)
        }
        let facing = Quat::from_rotation_y(self.yaw)
            * Quat::from_rotation_x(self.tilt * 0.6)
            * Quat::from_rotation_z(self.tilt * 0.3);
        Mat4::from_rotation_translation(facing * q, self.pos + facing * offset)
    }
}
pub struct Loose {
    pub actor: usize,
    pub part: usize,
    pub pos: Vec3,
    pub rot: Quat,
    pub vel: Vec3,
    pub spin: Vec3,
    pub life: f32,
}
pub struct Projectile {
    pub pos: Vec3,
    pub vel: Vec3,
    pub life: f32,
    pub rocket: bool,
    trail: f32,
}
pub struct Line {
    pub a: Vec3,
    pub b: Vec3,
    pub life: f32,
    pub thick: f32,
}
pub struct Charge {
    pub id: usize,
    pub cell: usize,
    pub local: Vec3,
    pub normal: Vec3,
    pub pos: Vec3,
    pub out: Vec3,
}
pub struct Combat {
    pub actors: Vec<Actor>,
    pub packs: Vec<(Vec3, f32)>,
    pub charges: Vec<Charge>,
    pub sequence: Option<f32>,
    pub shots: Vec<Projectile>,
    pub lines: Vec<Line>,
    pub loose: Vec<Loose>,
    pub kills: u32,
    pub weapon: usize,
    pub cooldown: f64,
    pub fired: u64,
    pub recoil: f32,
    pub marker: f32,
}
impl Combat {
    pub fn new(level: &Level) -> Self {
        Self {
            actors: level.actors.iter().map(Actor::new).collect(),
            packs: level.packs.iter().map(|p| (*p, 0.)).collect(),
            charges: vec![],
            sequence: None,
            shots: vec![],
            lines: vec![],
            loose: vec![],
            kills: 0,
            weapon: 4,
            cooldown: 0.,
            fired: 0,
            recoil: 0.,
            marker: 0.,
        }
    }
}
struct Target {
    distance: f32,
    actor: Option<(usize, usize)>,
    surface: Option<Hit>,
}
pub fn trajectory(delta: Vec3) -> Vec3 {
    let horizontal = flat(delta);
    let x = horizontal.length();
    let v2 = 45. * 45.;
    let disc = v2 * v2 - 9.81 * (9.81 * x * x + 2. * delta.y * v2);
    if disc < 0. || x < 0.001 {
        return delta.normalize_or_zero();
    }
    (horizontal + Vec3::Y * ((v2 - disc.sqrt()) / 9.81)).normalize()
}
fn capsule(o: Vec3, d: Vec3, far: f32) -> bool {
    let low = RADIUS;
    let high = HEIGHT - RADIUS;
    let a = flat(d).length_squared();
    let b = flat(o).dot(d);
    let c = flat(o).length_squared() - RADIUS * RADIUS;
    if c <= 0. && (low..=high).contains(&o.y) {
        return true;
    }
    if a > 1e-9 && b * b >= a * c {
        let t = (-b - (b * b - a * c).sqrt()) / a;
        if (0.0..=far).contains(&t) && (low..=high).contains(&(o.y + t * d.y)) {
            return true;
        }
    }
    [low, high].iter().any(|&y| {
        let p = o - Vec3::Y * y;
        let t = (-p.dot(d)).clamp(0., far);
        (p + d * t).length_squared() <= RADIUS * RADIUS
    })
}
impl Sim {
    pub fn nearby_pack(&self) -> Option<usize> {
        let p = self.player.pos;
        self.combat
            .packs
            .iter()
            .enumerate()
            .filter_map(|(i, &(q, t))| {
                let d = p.distance(q);
                (t <= 0. && d < 1.5 && self.visible(p + Vec3::Y, q + Vec3::Y * 0.5, 0))
                    .then_some((i, d))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map(|x| x.0)
    }
    pub fn pickup(&mut self) {
        let Some(i) = self.nearby_pack() else { return };
        let amount = (100. - self.player.hp).min(40.);
        if amount <= 0. {
            self.message("HEALTH FULL");
            return;
        }
        self.combat.packs[i].1 = 12.;
        self.player.hp += amount;
        self.world.sounds.push("pickup");
        self.message(format!("+{amount:.0} HEALTH"))
    }
    fn trace(&self, o: Vec3, d: Vec3, far: f32) -> Target {
        let surface = self.ray(o, d, far, 0);
        let mut target = Target {
            distance: surface.map_or(far, |h| h.distance),
            surface,
            actor: None,
        };
        for (i, a) in self.combat.actors.iter().enumerate() {
            if a.hp <= 0.
                || ray_box(o - a.pos - Vec3::Y, d, Vec3::splat(1.4), target.distance).is_none()
            {
                continue;
            }
            for (j, part) in self.level.actors[i].parts.iter().enumerate() {
                if a.parts[j] <= 0. {
                    continue;
                }
                let inv = a.pose(part).inverse();
                let p = inv.transform_point3(o);
                let dir = inv.transform_vector3(d);
                if ray_box(
                    p - part.center,
                    dir,
                    part.size * 0.5 + 0.06,
                    target.distance,
                )
                .is_none()
                {
                    continue;
                }
                for node in &part.model {
                    let m = node.matrix.inverse();
                    let pos = m.transform_point3(p);
                    let axis = m.transform_vector3(dir);
                    let g = &self.level.geometry[node.mesh];
                    let half = Vec3::from_slice(&g.vertices).abs();
                    for cell in &node.instances {
                        if let Some((t, _)) = ray_box(
                            pos - Vec3::from_slice(&cell[12..]),
                            axis,
                            half,
                            target.distance,
                        ) {
                            target = Target {
                                distance: t,
                                surface: None,
                                actor: Some((i, j)),
                            }
                        }
                    }
                }
            }
        }
        target
    }
    pub fn weapons(&mut self, dt: f32) {
        self.combat.marker -= dt;
        self.combat.recoil *= (-8.5 * dt).exp();
        self.combat.cooldown -= 1. / 120.;
        if self.input.fire && self.player.mode == Mode::Free && self.player.recovery <= 0. {
            if self.combat.cooldown <= 1e-10 {
                self.combat.cooldown += ROF[self.combat.weapon];
                self.shoot()
            }
        } else {
            self.combat.cooldown = self.combat.cooldown.max(0.)
        }
        if self.input.detonate && !self.combat.charges.is_empty() && self.combat.sequence.is_none()
        {
            self.combat.sequence = Some(0.)
        }
        let mut detonations = vec![];
        self.combat.charges.retain_mut(|c| {
            if let Some(i) = self.world.find(c.id) {
                let b = &self.world.bodies[i];
                c.pos = b.world(c.local);
                c.out = b.grid.rot * c.normal;
                if b.grid.cells[c.cell] != 0 || b.ray(c.pos + c.out * 0.01, -c.out, 0.3).is_some() {
                    return true;
                }
            }
            detonations.push(c.pos - c.out * 0.18);
            false
        });
        if let Some(delay) = &mut self.combat.sequence {
            *delay -= dt;
            if *delay <= 0. && !self.combat.charges.is_empty() {
                let c = self.combat.charges.remove(0);
                detonations.push(c.pos - c.out * 0.18);
                *delay += 0.06;
            }
            if self.combat.charges.is_empty() {
                self.combat.sequence = None
            }
        }
        for p in detonations {
            self.explode(p, CHARGE)
        }
    }
    fn shoot(&mut self) {
        let w = self.combat.weapon;
        let eye = self.camera.pos;
        let forward = self.camera.dir;
        let aim = eye + forward * self.trace(eye, forward, 120.).distance;
        let origin = self.player.pos + Vec3::Y * 1.45;
        if w == 5 {
            if self.combat.charges.len() >= 32 {
                self.message("CHARGE LIMIT · F TO DETONATE");
                return;
            }
            let d = (aim - origin).normalize_or_zero();
            if let Some(h) = self.world.ray(origin, d, 7., 0)
                && let Some(i) = self.world.find(h.body)
            {
                let b = &self.world.bodies[i];
                let p = origin + d * h.distance + h.normal * 0.045;
                self.combat.charges.push(Charge {
                    id: h.body,
                    cell: h.cell,
                    local: b.local(p),
                    normal: b.grid.rot.conjugate() * h.normal,
                    pos: p,
                    out: h.normal,
                });
                self.world.sounds.push("pickup");
            } else {
                self.message("NO SURFACE IN REACH")
            }
            return;
        }
        let mut start = self.muzzle();
        let path = start - origin;
        if let Some(h) = self.ray(origin, path.normalize_or_zero(), path.length(), 0) {
            start = origin + path.normalize_or_zero() * (h.distance - 0.03).max(0.);
        }
        let base = if (aim - start).dot(forward) > 0. {
            (aim - start).normalize_or_zero()
        } else {
            forward
        };
        self.combat.recoil = (self.combat.recoil + [0.34, 0.24, 0.7, 0.95, 0.18][w]).min(1.35);
        self.combat.fired += 1;
        self.world.sounds.push(SOUNDS[w]);
        self.world.puff(Kind::Flame, start, 3, 0.32);
        if w == 3 {
            if self.combat.shots.iter().filter(|s| s.rocket).count() >= 48 {
                let k = self.combat.shots.iter().position(|s| s.rocket).unwrap();
                self.combat.shots.remove(k);
            }
            self.combat.shots.push(Projectile {
                pos: start,
                vel: trajectory(aim - start) * 45.,
                rocket: true,
                life: 4.,
                trail: 0.,
            });
            return;
        }
        for pellet in 0..if w == 2 { 7 } else { 1 } {
            let spread = if pellet > 0 {
                0.08
            } else if w == 4 {
                0.003
            } else {
                0.
            };
            let r = &mut self.world.rng;
            let right = base.cross(Vec3::Y).normalize_or_zero();
            let dir = if spread == 0. {
                base
            } else {
                let angle = r.unit() * std::f32::consts::TAU;
                let radius = r.unit().sqrt() * spread;
                (base + radius * (right * angle.cos() + right.cross(base) * angle.sin()))
                    .normalize()
            };
            let t = self.trace(start, dir, 120.);
            let p = start + dir * t.distance;
            self.combat.lines.push(Line {
                a: start,
                b: p,
                life: 0.45,
                thick: if w == 4 { 0.025 } else { 0.016 },
            });
            if let Some((actor, part)) = t.actor {
                self.combat.marker = 0.18;
                self.world.sounds.push("hit");
                self.damage_actor(
                    actor,
                    Some(part),
                    DAMAGE[w],
                    p,
                    dir,
                    [2.2, 2.7, 4.2, 0., 15.][w],
                );
            } else if let Some(hit) = t.surface {
                self.world.puff(Kind::Spark, p, 4, 0.52);
                if hit.body >= VEHICLE {
                    continue;
                }
                let (power, radius, length, max, impulse) = [
                    (0.27, 0.07, 0.3, 3, 35.),
                    (0.34, 0.08, 0.5, 4, 45.),
                    (0.31, 0.1, 0.28, 3, 42.),
                    (0., 0., 0., 0, 0.),
                    (0.8, 0.24, 1.3, 30, 300.),
                ][w];
                if self.world.bore(
                    hit.body,
                    p,
                    dir,
                    Tool {
                        power,
                        radius,
                        length,
                        max,
                        impulse,
                    },
                ) {
                    self.world.puff(Kind::Dust, p, 2, 0.6);
                }
                if w == 4 {
                    self.world.blast(p + dir * 0.12, BURST, false);
                }
            }
        }
    }
    fn damage_actor(
        &mut self,
        i: usize,
        part: Option<usize>,
        damage: f32,
        p: Vec3,
        dir: Vec3,
        force: f32,
    ) {
        let a = &mut self.combat.actors[i];
        if a.hp <= 0. {
            return;
        }
        let spec = &self.level.actors[i];
        let dummy = spec.path.is_empty();
        let mut detach = vec![];
        if let Some(j) = part {
            let name = &spec.parts[j].name;
            a.parts[j] -= damage;
            a.hp -= match name.as_str() {
                "head" => damage * 1.5,
                "gun" => 0.,
                _ => damage,
            };
            if name != "torso" && (a.parts[j] <= 0. || force >= 8.) {
                detach.push(j)
            } else {
                a.parts[j] = a.parts[j].max(0.001)
            }
        } else {
            a.hp -= damage;
            let n = if damage >= 80. {
                4
            } else if damage >= 50. {
                2
            } else if damage >= 35. {
                1
            } else {
                0
            };
            detach = (1..a.parts.len()).filter(|&j| a.parts[j] > 0.).collect();
            let dist = |j: usize| {
                a.pose(&spec.parts[j])
                    .transform_point3(spec.parts[j].center)
                    .distance_squared(p)
            };
            detach.sort_by(|&a, &b| dist(a).total_cmp(&dist(b)));
            detach.truncate(n);
            a.vel += dir * force;
        }
        if dummy {
            a.tilt = (a.tilt + 0.4).min(1.5)
        }
        if detach
            .iter()
            .any(|&j| matches!(spec.parts[j].name.as_str(), "head" | "leftLeg" | "rightLeg"))
        {
            a.hp = 0.
        }
        if a.hp <= 0. {
            for (j, &hp) in a.parts.iter().enumerate() {
                if hp > 0. && !detach.contains(&j) {
                    detach.push(j)
                }
            }
            if dummy {
                a.respawn = 8.
            } else {
                self.combat.kills += 1;
                if part.is_some() {
                    self.world.sounds.push("kill");
                    self.combat.packs.push((a.pos, 0.))
                }
            }
        }
        for j in detach {
            a.parts[j] = 0.;
            let part = &spec.parts[j];
            let pose = a.pose(part);
            let pos = pose.transform_point3(part.center);
            let rot = Quat::from_mat4(&pose);
            let r = &mut self.world.rng;
            self.combat.loose.push(Loose {
                actor: i,
                part: j,
                pos,
                rot,
                vel: dir * force * 0.5 + Vec3::Y * r.range(1., 3.),
                spin: vec3(r.range(-5., 5.), r.range(-5., 5.), r.range(-5., 5.)),
                life: 8.,
            });
        }
    }
    pub fn explode(&mut self, p: Vec3, blast: Blast) {
        let radius = 3.4 * (blast.radius / 2.5).max(0.5);
        let target = self.player.pos + Vec3::Y;
        let dist = p.distance(target);
        if dist < 1.75 {
            let exposure = if self.visible(p, target, 0) { 1. } else { 0.22 };
            self.hurt((36. * (1. - dist / 1.75) * exposure).round())
        }
        for i in 0..self.combat.actors.len() {
            let a = &self.combat.actors[i];
            let delta = a.pos - p;
            if a.hp <= 0. || delta.length() > radius {
                continue;
            }
            let exposure = if self.visible(p, a.pos + Vec3::Y, 0) {
                1.
            } else {
                0.22
            };
            let fall = 1. - delta.length() / radius;
            let damage = if self.level.actors[i].path.is_empty() {
                100.
            } else {
                120.
            };
            self.damage_actor(
                i,
                None,
                (fall * damage * exposure).round(),
                p,
                delta.normalize_or_zero(),
                (11. * fall + 4.) * exposure,
            );
        }
        for (i, v) in self.vehicles.iter_mut().enumerate() {
            let delta = v.pos - p;
            if delta.length() < radius * 2. {
                v.vel += (delta.normalize_or_zero() + Vec3::Y * 0.3) * blast.impulse * 15000.
                    / (self.level.fleet[i].mass * (1. + delta.length_squared()));
            }
        }
        self.world.blast(p, blast, true);
        self.camera.shake = (self.camera.shake + 0.5).min(0.6);
    }
    pub fn projectiles(&mut self, dt: f32) {
        self.combat.lines.retain_mut(|l| {
            l.life -= dt;
            l.life > 0.
        });
        let mut shots = std::mem::take(&mut self.combat.shots);
        shots.retain_mut(|s| {
            let start = s.pos;
            let dt = dt.min(s.life);
            s.life -= dt;
            s.pos += s.vel * dt;
            if s.rocket {
                s.pos.y -= 4.905 * dt * dt;
                s.vel.y -= 9.81 * dt;
            }
            let travel = s.pos - start;
            let len = travel.length();
            let d = travel.normalize_or_zero();
            if s.rocket {
                s.trail -= dt;
                if s.trail <= 0. {
                    s.trail = 0.03;
                    self.world.puff(Kind::Smoke, s.pos, 1, 0.35);
                    self.world.puff(Kind::Flame, s.pos, 1, 0.28)
                }
                let hit = self.trace(start, d, len + 0.2);
                if hit.surface.is_some() || hit.actor.is_some() || s.pos.y < 0.1 {
                    self.explode(
                        if s.pos.y < 0.1 {
                            s.pos
                        } else {
                            start + d * (hit.distance + 0.18)
                        },
                        RPG,
                    );
                    return false;
                }
            } else {
                let wall = self.ray(start, d, len, 0);
                if capsule(start - self.player.pos, d, wall.map_or(len, |h| h.distance)) {
                    self.hurt(8.);
                    return false;
                }
                if wall.is_some() {
                    return false;
                }
            }
            s.life > 0.
        });
        self.combat.shots = shots;
    }
    pub fn actors(&mut self, dt: f32) {
        for (_, t) in &mut self.combat.packs {
            *t -= dt
        }
        for i in 0..self.combat.actors.len() {
            let spec = &self.level.actors[i];
            let a = &mut self.combat.actors[i];
            if a.hp <= 0. {
                if spec.path.is_empty() {
                    a.respawn -= dt;
                    if a.respawn <= 0. {
                        *a = Actor::new(spec);
                        self.combat.loose.retain(|p| p.actor != i)
                    }
                }
                continue;
            }
            a.tilt = (a.tilt - dt * 2.).max(0.);
            if spec.path.is_empty() {
                continue;
            }
            let pos = a.pos;
            let target = self.player.pos + Vec3::Y;
            let eye = pos + Vec3::Y * 1.5;
            let see = flat(target - eye).length() < 28. && self.visible(eye, target, 0);
            let a = &mut self.combat.actors[i];
            a.cooldown -= dt;
            a.recoil = (a.recoil - dt * 4.).max(0.);
            a.attack = see;
            let mut walk = Vec3::ZERO;
            let to = if see {
                if a.cooldown <= 0. && a.parts.last().is_some_and(|&hp| hp > 0.) && a.parts[3] > 0.
                {
                    let r = &mut self.world.rng;
                    a.cooldown = r.range(1.6, 2.2);
                    a.recoil = 0.15;
                    let spread = vec3(r.unit(), r.unit(), r.unit()) * 0.05 - 0.025;
                    let dir = ((target - eye).normalize_or_zero() + spread).normalize_or_zero();
                    self.combat.shots.push(Projectile {
                        pos: eye,
                        vel: dir * 22.,
                        life: 2.5,
                        rocket: false,
                        trail: 0.,
                    });
                }
                flat(target - eye)
            } else {
                let v = flat(spec.path[a.target] - pos);
                if v.length() < 1.2 {
                    a.target = (a.target + 1) % spec.path.len()
                } else {
                    walk = v.normalize() * 2.2
                }
                v
            };
            let angle = to.x.atan2(to.z) - a.yaw;
            a.yaw += angle.sin().atan2(angle.cos()) * blend(6., dt);
            a.phase += dt * if see { 2.2 } else { 10. };
            a.stride = a.phase.sin() * if see { 0.035 } else { 0.62 };
            let mut next = pos + (walk + a.vel) * dt - Vec3::Y * (4.905 * dt * dt);
            a.vel.y -= 9.81 * dt;
            let floor = self.floor(next.with_y(pos.y + 0.04));
            let corrected = self.push(next.with_y(next.y.max(floor)), 0.3, 1.65, 0);
            let a = &mut self.combat.actors[i];
            if next.y <= floor {
                a.vel.y = 0.
            }
            next = corrected;
            a.pos = next;
            a.vel.x *= (-4. * dt).exp();
            a.vel.z *= (-4. * dt).exp();
        }
        self.combat.loose.retain_mut(|l| {
            l.life -= dt;
            let h = self.level.actors[l.actor].parts[l.part].size * 0.5;
            let floor = self.world.floor(l.pos);
            l.vel.y -= dt * 9.81;
            l.pos += l.vel * dt;
            l.rot = (Quat::from_scaled_axis(l.spin * dt) * l.rot).normalize();
            let extent = (Mat3::from_quat(l.rot).abs() * h).y;
            if l.pos.y < floor + extent && l.vel.y < 0. {
                l.pos.y = floor + extent;
                l.vel.y *= -0.2;
                l.vel *= 0.8;
                l.spin *= 0.85;
            }
            l.life > 0.
        });
    }
}
