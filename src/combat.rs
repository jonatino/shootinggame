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
pub const ROF: [f64; 6] = [0.16, 0.09, 0.55, 0.075, 0.028, 0.22];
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
    moving: bool,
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
            moving: false,
            recoil: 0.,
        }
    }
    fn facing(&self) -> Quat {
        Quat::from_rotation_y(self.yaw)
            * Quat::from_rotation_x(self.tilt * 0.6)
            * Quat::from_rotation_z(self.tilt * 0.3)
    }
    fn joint(&self, part: &Part) -> Mat4 {
        let mut offset = part.pivot;
        let q = match part.name.as_str() {
            "torso" if self.moving => Quat::from_rotation_z((self.phase * 0.5).sin() * 0.035),
            "leftLeg" => Quat::from_rotation_x(self.stride),
            "rightLeg" => Quat::from_rotation_x(-self.stride),
            "leftArm" if self.phase > 0. => {
                Quat::from_rotation_x(if self.attack {
                    -0.98
                } else {
                    -0.68 - self.stride * 0.16
                }) * Quat::from_rotation_z(-0.16)
            }
            "rightArm" if self.phase > 0. => {
                Quat::from_rotation_x(if self.attack {
                    -1.08 - self.recoil * 1.8
                } else {
                    -0.84 + self.stride * 0.12
                }) * Quat::from_rotation_z(0.12)
            }
            "gun" => {
                offset.z -= self.recoil * 0.42;
                part.rot
            }
            _ => part.rot,
        };
        Mat4::from_rotation_translation(q, offset)
    }
    pub fn pose(&self, part: &Part) -> Mat4 {
        Mat4::from_rotation_translation(self.facing(), self.pos) * self.joint(part)
    }
}
// Freeze the current relative poses when an actor falls. Only parts actually
// severed by damage become separate bodies. The remaining assembly rolls as one.
pub struct Loose {
    pub actor: usize,
    pub body: rigid::Rigid,
    pub pieces: Vec<(usize, Mat4)>,
    rest: u8,
    floor_cooldown: f64,
    structure_cooldown: f64,
}
impl Loose {
    fn sever(actor: usize, a: &Actor, j: usize, part: &Part, dir: Vec3, force: f32) -> Self {
        let pose = a.pose(part);
        let pos = pose.transform_point3(part.center);
        let mass = (part.size.element_product() * 3.6).max(0.22);
        let mut body = rigid::Rigid::new(pos, Quat::from_mat4(&pose), part.size * 0.5, mass, false);
        let launch = (1.2 + force * 0.48).min(7.);
        body.vel = (dir * launch + Vec3::Y * (1.4 + (force * 0.22).min(3.2))).as_dvec3();
        body.spin = (Vec3::Y.cross(dir) * (4.2 + launch * 0.32)).as_dvec3();
        body.spin.y = ((part.name.len() % 3) as f64 - 1.) * 0.9;
        Self {
            actor,
            body,
            pieces: vec![(j, Mat4::from_translation(-part.center))],
            rest: 0,
            floor_cooldown: 0.,
            structure_cooldown: 0.,
        }
    }
    fn topple(actor: usize, a: &Actor, spec: &ActorSpec, dir: Vec3, force: f32) -> Self {
        let mut min = Vec3::splat(f32::INFINITY);
        let mut max = -min;
        let mut pieces = vec![];
        for (j, part) in spec.parts.iter().enumerate() {
            if a.parts[j] <= 0. {
                continue;
            }
            let joint = a.joint(part);
            pieces.push((j, joint));
            for node in &part.model {
                let m = joint * node.matrix;
                for cell in &node.instances {
                    let p = m.transform_point3(Vec3::from_slice(&cell[12..]));
                    let pad = cell[0] * (0.58 / 0.92);
                    min = min.min(p - pad);
                    max = max.max(p + pad);
                }
            }
        }
        let center = (min + max) * 0.5;
        for (_, pose) in &mut pieces {
            *pose = Mat4::from_translation(-center) * *pose;
        }
        let pos = a.pos + a.facing() * center + Vec3::Y * 0.08;
        let mut body = rigid::Rigid::new(pos, a.facing(), (max - min) * 0.5, 4.8, false);
        let force = force as f64;
        body.vel = dir.as_dvec3() * (0.3 + force * 0.2).min(3.2);
        body.vel.y = 0.8 + (force * 0.04).min(0.6);
        body.spin = Vec3::Y.cross(dir).as_dvec3() * (8. + (force * 0.08).min(1.2));
        Self {
            actor,
            body,
            pieces,
            rest: 0,
            floor_cooldown: 0.,
            structure_cooldown: 0.,
        }
    }
    fn activate(mut self, world: &mut World, hit: Vec3) -> Self {
        // The original runs the generic chunk launch before overriding its
        // velocity and spin for a character. Keep that part of the seed stream.
        if self.body.pos.as_vec3().distance_squared(hit) <= 1e-6 {
            world.rng.unit();
            world.rng.unit();
        }
        for _ in 0..6 {
            world.rng.unit();
        }
        self.rest = 0;
        self
    }
    pub(crate) fn settled(&self) -> bool {
        self.rest >= 18
    }
    pub(crate) fn wake(&mut self) {
        self.rest = 0;
    }
    fn settle(&mut self, dt: f64) {
        if self.settled() {
            return;
        }
        let b = &mut self.body;
        if b.supported {
            if b.vel.length() < 1.4 {
                b.vel *= (-3. * dt).exp();
            }
            if b.spin.length() < 2.6 {
                b.spin *= (-3. * 0.72 * dt).exp();
            }
        }
        if b.supported && b.vel.length() <= 0.11 && b.spin.length() <= 0.1 {
            self.rest += 1;
            if self.rest == 18 {
                b.vel = Default::default();
                b.spin = Default::default();
            }
        } else {
            self.rest = 0;
        }
    }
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
    pub phase: f32,
    pub local: Vec3,
    pub normal: Vec3,
    pub pos: Vec3,
    pub out: Vec3,
}
pub struct Pickup {
    pub spec: PickupSpec,
    pub respawn: f32,
    pub yaw: f32,
}
impl Pickup {
    pub fn new(spec: PickupSpec) -> Self {
        Self {
            spec,
            respawn: 0.,
            yaw: 0.,
        }
    }
}
pub struct Combat {
    pub actors: Vec<Actor>,
    pub packs: Vec<Pickup>,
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
    pub kick_pitch: f32,
    pub kick_roll: f32,
    pub marker: f32,
    pub flash: Option<(Vec3, f32)>,
}
impl Combat {
    pub fn new(level: &Level) -> Self {
        Self {
            actors: level.actors.iter().map(Actor::new).collect(),
            packs: level.packs.iter().copied().map(Pickup::new).collect(),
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
            kick_pitch: 0.,
            kick_roll: 0.,
            marker: 0.,
            flash: None,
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
            .filter_map(|(i, pack)| {
                let q = pack.spec.pos;
                let d = p.distance(q);
                (pack.respawn <= 0. && d < 1.5 && {
                    let delta = q - p - Vec3::Y * 0.5;
                    self.ray(
                        p + Vec3::Y,
                        delta.normalize_or_zero(),
                        delta.length() - 0.08,
                        0,
                    )
                    .is_none()
                })
                .then_some((i, d))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map(|x| x.0)
    }
    pub fn pickup(&mut self) {
        let Some(i) = self.nearby_pack() else { return };
        if let Some(weapon) = self.combat.packs[i].spec.kind.weapon() {
            if self.combat.weapon == weapon {
                self.message("ALREADY EQUIPPED");
                return;
            }
            self.combat.weapon = weapon;
        } else {
            let amount = (100. - self.player.hp).min(40.);
            if amount <= 0. {
                self.message("HEALTH FULL");
                return;
            }
            self.player.hp += amount;
            self.message(format!("+{amount:.0} HEALTH"));
        }
        self.combat.packs[i].respawn = 12.;
        self.world.sound("pickup");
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
                            half * vec3(cell[0], cell[5], cell[10]),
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
    pub fn trigger_press(&mut self) {
        if self.player.mode == Mode::Free
            && self.player.recovery <= 0.
            && self.combat.cooldown <= 1e-10
        {
            self.combat.cooldown += ROF[self.combat.weapon];
            self.shoot();
        }
    }
    pub fn weapons(&mut self, dt: f32) {
        self.combat.marker -= dt;
        if let Some((_, timer)) = &mut self.combat.flash {
            *timer -= dt;
            if *timer <= 0. {
                self.combat.flash = None;
            }
        }
        self.combat.kick_pitch *= (-9.5 * dt).exp();
        self.combat.kick_roll *= (-11. * dt).exp();
        self.combat.recoil *= (-8.5 * dt).exp();
        self.combat.cooldown -= 1. / 120.;
        if self.input.fire && self.player.mode == Mode::Free && self.player.recovery <= 0. {
            self.trigger_press();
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
                let mut anchored = false;
                b.region(c.local, Vec3::splat(0.3), |_| anchored = true);
                if anchored {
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
                self.message(
                    self.input
                        .prompt("CHARGE LIMIT · F TO DETONATE", "CHARGE LIMIT · Tap BLAST"),
                );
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
                    phase: self.world.rng.unit() * std::f32::consts::TAU,
                    local: b.local(p),
                    normal: b.grid.rot.conjugate() * h.normal,
                    pos: p,
                    out: h.normal,
                });
                self.world.sound("pickup");
            } else {
                self.message("NO SURFACE IN REACH")
            }
            return;
        }
        let mut start = self.muzzle();
        let origin = self.player.pos + Vec3::Y * 1.3;
        let path = start - origin;
        if let Some(h) = self.ray(origin, path.normalize_or_zero(), path.length(), 0) {
            start = origin + path.normalize_or_zero() * (h.distance - 0.015).max(0.);
        }
        let base = if (aim - start).dot(forward) > 0. {
            (aim - start).normalize_or_zero()
        } else {
            forward
        };
        self.combat.recoil = (self.combat.recoil + [0.34, 0.24, 0.7, 0.95, 0.18][w]).min(1.35);
        self.combat.kick_pitch =
            (self.combat.kick_pitch + [0.045, 0.032, 0.105, 0.16, 0.022][w]).min(0.3);
        self.combat.kick_roll = (self.combat.kick_roll
            + (self.world.rng.unit() - 0.5) * [0.014, 0.011, 0.032, 0.05, 0.009][w])
            .clamp(-0.14, 0.14);
        self.combat.fired += 1;
        self.world.sound(SOUNDS[w]);
        let dir = if w == 3 {
            trajectory(aim - start)
        } else {
            base
        };
        self.combat.flash = Some((start + dir * 0.4, 0.05));
        for _ in 0..3 {
            let r = &mut self.world.rng;
            let scale = r.range(0.65, 1.1);
            let p = start + dir * r.range(0.35, 0.65);
            let v = vec3(r.range(-0.6, 0.6), r.range(-0.4, 0.8), r.range(-0.6, 0.6));
            let life = r.range(0.06, 0.11);
            self.world.particle(
                Kind::Flash,
                p,
                v,
                vec3(255., 196., 106.) / 255.,
                0.28 * scale,
                life,
            );
        }
        if w == 3 {
            if self.combat.shots.iter().filter(|s| s.rocket).count() >= 48 {
                let k = self.combat.shots.iter().position(|s| s.rocket).unwrap();
                self.combat.shots.remove(k);
            }
            self.combat.shots.push(Projectile {
                pos: start,
                vel: {
                    let launch = trajectory(aim - start);
                    (if launch.dot(base) > 0. { launch } else { base }) * 45.
                },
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
            if t.distance < 0.05 {
                continue;
            }
            let p = start + dir * t.distance;
            self.combat.lines.push(Line {
                a: start,
                b: p,
                life: 0.45,
                thick: if w == 4 { 0.248 } else { 0.16 },
            });
            if t.actor.is_some() || t.surface.is_some() {
                let color = if w == 4 {
                    vec3(255., 179., 77.)
                } else {
                    vec3(255., 217., 160.)
                } / 255.;
                for _ in 0..6 {
                    let r = &mut self.world.rng;
                    let scale = r.range(0.7, 1.35);
                    let vel = vec3(r.range(-2., 2.), r.range(0., 2.5), r.range(-2., 2.))
                        .normalize_or_zero()
                        * r.range(2., 5.);
                    let life = r.range(0.25, 0.45);
                    self.world
                        .particle(Kind::Flash, p, vel, color, 0.15 * scale, life);
                }
            }
            if let Some((actor, part)) = t.actor {
                self.combat.marker = 0.18;
                self.world.sound("hit");
                self.damage_actor(
                    actor,
                    Some(part),
                    DAMAGE[w],
                    p,
                    dir,
                    if self.level.actors[actor].path.is_empty() {
                        [2., 2.5, 4., 0., 15.][w]
                    } else {
                        [2.2, 2.7, 4.2, 0., 15.][w]
                    },
                );
            } else if let Some(hit) = t.surface {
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
                let mut removed = self.world.bore_count(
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
                );
                if w == 4 {
                    removed += self.world.blast(p + dir * 0.12, BURST, false);
                    for _ in 0..2 {
                        let size = self.world.rng.range(0.35, 0.6);
                        self.world.puff(Kind::Flame, p, 1, size);
                    }
                }
                if removed > 0 {
                    self.world.bullet_dust(p, removed)
                }
            }
        }
    }
    pub(crate) fn damage_actor(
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
        }
        let mut direction = flat(dir).normalize_or_zero();
        if direction == Vec3::ZERO {
            direction = if part.is_none() {
                Vec3::Z
            } else {
                a.facing() * Vec3::Z
            };
        }
        if let Some(arm) = detach
            .iter()
            .position(|&j| spec.parts[j].name == "rightArm")
            && let Some(gun) = spec.parts.iter().position(|p| p.name == "gun")
            && a.parts[gun] > 0.
            && !detach[..arm].contains(&gun)
        {
            detach.retain(|j| *j != gun);
            detach.insert(arm + 1, gun);
        }
        let mut dropped = false;
        for j in detach {
            let piece = &spec.parts[j];
            if matches!(piece.name.as_str(), "head" | "leftLeg" | "rightLeg") {
                a.hp = 0.;
            }
            if piece.name == "rightArm" {
                dropped = true;
            }
            let force = if dropped && piece.name == "gun" {
                (force * 0.7).max(0.8)
            } else {
                force
            };
            self.combat
                .loose
                .push(Loose::sever(i, a, j, piece, direction, force).activate(&mut self.world, p));
            a.parts[j] = 0.;
        }
        if a.hp <= 0. {
            self.combat
                .loose
                .push(Loose::topple(i, a, spec, direction, force).activate(&mut self.world, p));
            if dummy {
                a.respawn = 8.;
            } else {
                self.combat.kills += 1;
                if part.is_some() {
                    self.world.sound("kill");
                    self.combat.packs.push(Pickup::new(PickupSpec {
                        pos: a.pos,
                        kind: PickupKind::Health,
                    }));
                }
            }
        } else if dummy {
            a.tilt = (a.tilt
                + if part.is_some() {
                    0.4
                } else {
                    0.8 * ((force - 3.5) / 10.).max(0.)
                })
            .min(1.5);
        } else if part.is_none() {
            a.vel += dir * force;
        }
    }
    pub fn explode(&mut self, p: Vec3, blast: Blast) {
        // Affect only bodies present before this blast severs new parts.
        for v in &mut self.vehicles {
            v.blast(p);
        }
        for l in &mut self.combat.loose {
            if l.body.blast(p) {
                l.rest = 0;
            }
        }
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
                if self.level.actors[i].path.is_empty() {
                    (10. * fall + 3.5) * exposure
                } else {
                    (11. * fall + 4.) * exposure
                },
            );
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
                    if self.world.rng.chance(0.6) {
                        self.world.puff(Kind::Flame, s.pos, 1, 0.32)
                    }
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
        for pickup in &mut self.combat.packs {
            if pickup.respawn > 0. {
                pickup.respawn -= dt;
            } else {
                pickup.yaw += dt * 1.2;
            }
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
            a.cooldown = (a.cooldown - dt).max(0.);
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
            a.moving = walk != Vec3::ZERO;
            a.phase += dt * if a.moving { 10. } else { 2.2 };
            a.stride = a.phase.sin() * if a.moving { 0.62 } else { 0.035 };
            let mut vel = a.vel;
            let mut pos = a.pos;
            let steps = ((walk + vel).length() * dt / 0.14).ceil().clamp(1., 24.) as usize;
            let ds = dt / steps as f32;
            for _ in 0..steps {
                let old = pos;
                pos += (walk + vel) * ds - Vec3::Y * (4.905 * ds * ds);
                vel.y -= 9.81 * ds;
                let floor = self.floor(pos.with_y(old.y + 0.04));
                if pos.y <= floor {
                    pos.y = floor;
                    vel.y = 0.;
                }
                let corrected = self.push(pos, 0.3, 1.65, 0);
                let normal = flat(corrected - pos).normalize_or_zero();
                vel -= normal * vel.dot(normal).min(0.);
                pos = corrected;
            }
            let drag = (-dt * if vel.y == 0. { 5. } else { 0.12 }).exp();
            let a = &mut self.combat.actors[i];
            a.pos = pos;
            a.vel = vec3(vel.x * drag, vel.y, vel.z * drag);
        }
    }
    pub fn loose_bodies(&mut self, dt: f32) {
        let dt = if dt == STEP { rigid::DT } else { dt as f64 };
        let loose = &mut self.combat.loose;
        let mut events = vec![];
        for l in loose.iter_mut() {
            l.floor_cooldown -= dt;
            l.structure_cooldown -= dt;
            if !l.settled() {
                let start = l.body.pos;
                l.body.integrate(dt);
                l.body.sweep_world(&self.world, start);
            }
        }
        let mut pairs = vec![];
        for iteration in 0..4 {
            for l in loose.iter_mut() {
                if l.settled() {
                    continue;
                }
                if let Some(hit) = l.body.collide_world(&self.world, dt)
                    && l.structure_cooldown <= 0.
                {
                    events.push(hit);
                    l.structure_cooldown = 0.24;
                }
                if let Some((point, speed)) = l.body.floor(0., dt)
                    && l.floor_cooldown <= 0.
                {
                    self.world
                        .debris_dust(point, (0.32 + speed * 0.08).min(1.2));
                    l.floor_cooldown = 0.22;
                }
            }
            if iteration == 0 || iteration == 3 {
                for i in 1..loose.len() {
                    let (a, b) = loose.split_at_mut(i);
                    for (j, l) in a.iter_mut().enumerate() {
                        if (!l.settled() || !b[0].settled())
                            && l.body.collide_pair(&mut b[0].body, dt)
                        {
                            l.wake();
                            b[0].wake();
                            pairs.push((j, i));
                        }
                    }
                }
            } else {
                for &(j, i) in &pairs {
                    let (a, b) = loose.split_at_mut(i);
                    a[j].body.collide_pair(&mut b[0].body, dt);
                }
            }
        }
        for (id, point, normal, strength) in events {
            let power = (strength * 0.13).min(1.2);
            self.world.bore(
                id,
                point,
                normal,
                Tool {
                    power: 0.18 + power * 0.35,
                    radius: 0.08 + power * 0.1,
                    length: 0.3,
                    max: 6,
                    impulse: 0.,
                },
            );
        }
        for l in loose {
            l.settle(dt);
        }
    }
}
