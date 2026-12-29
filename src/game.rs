use crate::combat::Combat;
use crate::vehicle::Vehicle;
use crate::*;
use level::*;
use voxel::*;
pub const STEP: f32 = 1. / 120.;
pub const SPAWN: Vec3 = vec3(8., 0., 16.);
pub const JUMP: f32 = 7.899367;
pub const WALK: f32 = 6.75;
pub const SPRINT: f32 = 8.4375;
pub const RADIUS: f32 = 0.32;
pub const HEIGHT: f32 = 1.7;
pub const VEHICLE: usize = 1 << 20;

#[derive(Default, Clone, Copy)]
pub struct Controls {
    pub forward: f32,
    pub side: f32,
    pub sprint: bool,
    pub space: bool,
    pub ctrl: bool,
    pub fire: bool,
    pub jump: bool,
    pub descend: bool,
    pub interact: bool,
    pub detonate: bool,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mode {
    Free,
    Transfer {
        from: Vec3,
        source: Option<usize>,
        to: usize,
        t: f32,
        duration: f32,
    },
    Hang(usize),
    Vault {
        from: Vec3,
        to: Vec3,
        t: f32,
        duration: f32,
        peak: f32,
        exit: f32,
    },
    Drive(usize),
}
pub struct Player {
    pub pos: Vec3,
    pub prev: Vec3,
    pub vel: Vec3,
    pub mode: Mode,
    pub grounded: bool,
    pub hp: f32,
    pub grace: f32,
    pub jump_buffer: f32,
    pub shield: f32,
    pub cooldown: f32,
    pub recovery: f32,
    pub launch: f32,
    pub phase: f32,
    pub run: bool,
    pub heading: f32,
    pub hurt: f32,
    pub landing: f32,
}
impl Default for Player {
    fn default() -> Self {
        Self {
            pos: SPAWN,
            prev: SPAWN,
            vel: Vec3::ZERO,
            mode: Mode::Free,
            grounded: true,
            hp: 100.,
            grace: 0.,
            jump_buffer: 0.,
            shield: 0.,
            cooldown: 0.,
            recovery: 0.,
            launch: f32::INFINITY,
            phase: 0.,
            run: false,
            heading: 0.72,
            hurt: 0.,
            landing: 0.,
        }
    }
}
pub struct Camera {
    pub pos: Vec3,
    pub dir: Vec3,
    pub yaw: f32,
    pub pitch: f32,
    pub zoom: f32,
    pub distance: f32,
    pub shake: f32,
    pub fov: f32,
    pub faded: Vec<usize>,
}
impl Camera {
    pub fn forward(&self) -> Vec3 {
        vec3(-self.yaw.sin(), 0., -self.yaw.cos())
    }
    pub fn right(&self) -> Vec3 {
        vec3(self.yaw.cos(), 0., -self.yaw.sin())
    }
}
pub struct Sim {
    pub level: Level,
    pub world: World,
    pub player: Player,
    pub camera: Camera,
    pub input: Controls,
    pub vehicles: Vec<Vehicle>,
    pub combat: Combat,
    pub ticks: u64,
    pub time: f32,
    pub hint: String,
    pub hint_time: f32,
    pub auto_jump: bool,
    pub motion: f32,
    pub presented: Vec3,
    pub alpha: f32,
}
pub fn blend(rate: f32, dt: f32) -> f32 {
    1. - (-rate * dt).exp()
}
pub fn smooth(t: f32) -> f32 {
    let t = t.clamp(0., 1.);
    t * t * (3. - 2. * t)
}
pub fn heading(v: Vec3) -> f32 {
    (-v.x).atan2(-v.z)
}
pub fn flat(v: Vec3) -> Vec3 {
    v.with_y(0.)
}

impl Sim {
    pub fn new(mut level: Level, seed: u64) -> Self {
        let world = World::new(&mut level, seed);
        let vehicles = level.fleet.iter().map(Vehicle::new).collect();
        let combat = Combat::new(&level);
        let mut sim = Self {
            level,
            world,
            player: Player::default(),
            camera: Camera {
                pos: SPAWN,
                dir: -Vec3::Z,
                yaw: 0.72,
                pitch: 0.27,
                zoom: 1.,
                distance: 5.6,
                shake: 0.,
                fov: 75.,
                faded: Vec::with_capacity(8),
            },
            input: Controls::default(),
            vehicles,
            combat,
            ticks: 0,
            time: 0.,
            hint: String::new(),
            hint_time: 0.,
            auto_jump: true,
            motion: 1.,
            presented: SPAWN,
            alpha: 0.,
        };
        sim.present(1. / 60., 1.);
        sim
    }
    pub fn message(&mut self, s: impl Into<String>) {
        self.hint = s.into();
        self.hint_time = 1.4;
    }
    pub fn hurt(&mut self, hp: f32) {
        if self.player.shield > 0. || hp <= 0. {
            return;
        }
        self.player.hp -= hp;
        self.player.hurt = 0.33;
        self.world.sounds.push("hurt");
        if self.player.hp <= 0. {
            self.player = Player {
                shield: 1.5,
                ..Default::default()
            };
            self.input = Controls::default();
            self.camera.shake = 0.;
            self.message("RESPAWNED — back in the fight");
        }
    }
    pub fn ray(&self, o: Vec3, d: Vec3, far: f32, skip: usize) -> Option<Hit> {
        self.vehicle_ray(o, d, far, skip, self.world.ray(o, d, far, skip))
    }
    fn vehicle_ray(
        &self,
        o: Vec3,
        d: Vec3,
        far: f32,
        skip: usize,
        mut hit: Option<Hit>,
    ) -> Option<Hit> {
        for (i, v) in self.vehicles.iter().enumerate() {
            if VEHICLE + i == skip {
                continue;
            }
            let inv = v.rot.conjugate();
            if let Some((distance, n)) = ray_box(
                inv * (o - v.pos),
                inv * d,
                self.level.fleet[i].half,
                hit.map_or(far, |h| h.distance),
            ) {
                hit = Some(Hit {
                    distance,
                    normal: v.rot * n,
                    body: VEHICLE + i,
                    cell: 0,
                });
            }
        }
        hit
    }
    pub fn visible(&self, a: Vec3, b: Vec3, skip: usize) -> bool {
        let d = b - a;
        self.ray(a, d.normalize_or_zero(), d.length() - 0.05, skip)
            .is_none()
    }
    pub fn floor(&self, p: Vec3) -> f32 {
        self.ray(p, -Vec3::Y, p.y, 0)
            .filter(|h| h.normal.y >= 0.6428)
            .map_or(0., |h| p.y - h.distance)
    }
    pub fn tick(&mut self) {
        let dt = STEP;
        self.time += dt;
        self.ticks += 1;
        self.hint_time -= dt;
        let old = self.player.mode;
        let p = &mut self.player;
        p.prev = p.pos;
        p.shield -= dt;
        p.hurt -= dt;
        p.cooldown -= dt;
        p.recovery -= dt;
        p.jump_buffer -= dt;
        p.grace -= dt;
        p.landing *= (-7.5 * dt).exp();
        if self.input.interact && !self.interact_vehicle() {
            self.pickup()
        }
        self.weapons(dt);
        self.drive(dt);
        self.move_player(dt);
        self.actors(dt);
        self.projectiles(dt);
        if self.ticks % 2 == 0 {
            self.world.step(dt * 2.);
            for (at, blast) in std::mem::take(&mut self.world.pending) {
                self.explode(at, blast)
            }
            for (at, mass, speed) in std::mem::take(&mut self.world.impacts) {
                if at.distance(self.player.pos + Vec3::Y) < 1.2 && mass > 50. {
                    self.hurt((speed * mass / 400.).min(100.))
                }
            }
        }
        if std::mem::discriminant(&old) != std::mem::discriminant(&self.player.mode)
            || self.player.pos.distance_squared(self.player.prev) > 4.
        {
            self.player.prev = self.player.pos
        }
        self.input.jump = false;
        self.input.interact = false;
        self.input.descend = false;
        self.input.detonate = false;
    }
    pub fn present(&mut self, dt: f32, alpha: f32) {
        self.alpha = alpha;
        let p = &self.player;
        self.presented = p.prev.lerp(p.pos, alpha);
        let (dist, skip) = match p.mode {
            Mode::Free => (5.6, 0),
            Mode::Drive(i) => (
                if self.level.fleet[i].flight { 18. } else { 10. },
                VEHICLE + i,
            ),
            _ => (5.6 * 0.84, 0),
        };
        let c = &self.camera;
        let focus = self.presented + Vec3::Y * 1.55;
        let shoulder = c.right() * 0.55 + Vec3::Y * 0.25;
        let offset =
            shoulder + (-c.forward() * c.pitch.cos() + Vec3::Y * c.pitch.sin()) * dist * c.zoom;
        let dir = offset.normalize();
        // Solid walls shorten the boom immediately. Fade loose pieces between
        // the focus and camera while keeping room for the character silhouette.
        let far = offset.length();
        let active_wall = match p.mode {
            Mode::Hang(i) | Mode::Transfer { to: i, .. } => self.level.holds[i].grid,
            Mode::Vault { to, .. } => self
                .world
                .ray(to + Vec3::Y * 0.2, -Vec3::Y, 0.45, 0)
                .map_or(0, |hit| hit.body),
            _ => 0,
        };
        let hard = World::trace(
            self.world.bodies.iter().filter(|b| b.grid.fixed),
            focus,
            dir,
            far,
            active_wall,
        );
        let hard = self.vehicle_ray(focus, dir, far, skip, hard);
        self.camera.faded.clear();
        let mut soft = far;
        for b in &self.world.bodies {
            if b.grid.fixed && b.grid.id != active_wall {
                continue;
            }
            if let Some(hit) = b.ray(focus, dir, far) {
                if self.camera.faded.len() < 8 {
                    self.camera.faded.push(hit.body)
                }
                if hit.body != active_wall {
                    soft = soft.min(hit.distance)
                }
            }
        }
        let distance = if let Some(hit) = hard {
            (hit.distance - 0.35).max(0.08)
        } else if soft < far {
            (soft - 0.42).max(2.15).min(far)
        } else {
            far
        };
        let c = &mut self.camera;
        c.distance = distance.min(c.distance + (distance - c.distance) * blend(10., dt));
        let t = self.time;
        c.pos = focus
            + dir * c.distance
            + vec3(
                (113. * t).sin(),
                (127. * t + 1.7).sin(),
                (97. * t + 0.4).sin(),
            ) * c.shake
                * 0.5
                * self.motion;
        c.dir = (focus + shoulder - c.pos).normalize_or_zero();
        c.shake = (c.shake - 2.5 * dt).max(0.);
        let sprint = if p.run {
            (flat(p.vel).length() / SPRINT).min(1.)
        } else {
            0.
        };
        c.fov += (75. + 8. * sprint * self.motion - c.fov) * blend(8., dt);
        if self.hint_time <= 0. {
            self.hint = self.prompt()
        }
    }
    fn prompt(&self) -> String {
        match self.player.mode {
            Mode::Drive(i) => {
                let spec = &self.level.fleet[i];
                let controls = if spec.flight {
                    "W/S forward/back · A/D yaw · SPACE rise · CTRL descend · E exit after landing"
                } else {
                    "W/S drive · A/D steer · SPACE brake · E exit"
                };
                format!(
                    "{} · {:.0} km/h · {controls}",
                    spec.name,
                    self.vehicles[i].vel.length() * 3.6
                )
            }
            Mode::Hang(i) => if self.level.holds[i].vault.is_some() {
                "SPACE  Climb on top"
            } else {
                "SHIFT + W  Climb   A / D  Traverse   C  Descend   S  Drop"
            }
            .into(),
            Mode::Free => {
                if let Some(i) = self.nearby_vehicle() {
                    let spec = &self.level.fleet[i];
                    return format!(
                        "E — {} {}",
                        if spec.flight { "pilot" } else { "drive" },
                        spec.name
                    );
                }
                if self.nearby_pack().is_some() {
                    return if self.player.hp >= 100. {
                        "HEALTH FULL"
                    } else {
                        "E — Pick up health"
                    }
                    .into();
                }
                if self.player.grounded
                    && let Some(Mode::Vault { exit, .. }) = self.vault_target()
                {
                    return if exit > 0. {
                        "SPACE  Vault"
                    } else {
                        "SPACE  Climb on top"
                    }
                    .into();
                }
                if self.grab(false).is_some() {
                    return "SHIFT + W  Climb".into();
                }
                String::new()
            }
            _ => String::new(),
        }
    }
    // Push the capsule out of solid cells in the horizontal plane. Top and
    // bottom crossings are resolved separately so stairs don't become walls.
    pub fn push(&self, mut p: Vec3, r: f32, height: f32, skip: usize) -> Vec3 {
        let center = p + Vec3::Y * (height * 0.5);
        let mut push_box = |center: Vec3, rot: Quat, h: Vec3| {
            let q = rot.conjugate() * (p + Vec3::Y * (height * 0.5) - center);
            if q.y.abs() >= h.y + height * 0.5 - 0.015 {
                return;
            }
            let d = flat(q - q.clamp(-h, h));
            let len = d.length();
            if len < r {
                let correction = if len > 1e-6 {
                    d * (r / len - 1.)
                } else {
                    let gap = h - q.abs();
                    let a = if gap.x < gap.z { 0 } else { 2 };
                    Vec3::AXES[a] * q[a].signum() * (gap[a] + r)
                };
                p += flat(rot * correction);
            }
        };
        for b in &self.world.bodies {
            if b.grid.id == skip || !b.near(center, height * 0.5 + r) {
                continue;
            }
            let ext = Mat3::from_quat(b.grid.rot.conjugate()).abs() * vec3(r, height * 0.5, r);
            b.region(b.local(center), ext, |i| {
                push_box(b.pos(i), b.grid.rot, Vec3::splat(b.grid.step * 0.5))
            });
        }
        for (i, v) in self.vehicles.iter().enumerate() {
            if VEHICLE + i != skip {
                push_box(v.pos, v.rot, self.level.fleet[i].half)
            }
        }
        p
    }
    pub fn clear(&self, p: Vec3, skip: usize) -> bool {
        self.push(p, RADIUS, HEIGHT, skip).distance_squared(p) < 0.0001
            && self
                .ray(p + Vec3::Y * 0.04, Vec3::Y, HEIGHT - 0.04, skip)
                .is_none()
    }
    fn vault_target(&self) -> Option<Mode> {
        let p = self.player.pos;
        let d = self.camera.forward();
        let h = [0.55, 0.82, 1.12, 1.4, 1.75, 2.]
            .into_iter()
            .find_map(|y| self.ray(p + Vec3::Y * y, d, 1.08, 0))?;
        let edge = p + d * (h.distance + 0.06);
        let top = self.floor(edge + Vec3::Y * 2.4);
        let rise = top - p.y;
        if !(0.475..=2.15).contains(&rise)
            || self
                .ray(edge.with_y(top + 0.03), Vec3::Y, HEIGHT, 0)
                .is_some()
        {
            return None;
        }
        if rise <= 1.32 {
            for k in 1..=13 {
                let a = edge + d * (0.12 * k as f32);
                if self.floor(a.with_y(top + 0.2)) > top - 0.22 {
                    continue;
                }
                let mut to = a + d * 0.54;
                to.y = self.floor(to.with_y(top + 0.2));
                if (to.y - p.y).abs() <= 0.55 && self.clear(to, 0) {
                    let speed = flat(self.player.vel).length().max(WALK * 0.7);
                    return Some(Mode::Vault {
                        from: p,
                        to,
                        t: 0.,
                        duration: (p.distance(to) / speed).clamp(0.32, 0.62),
                        peak: top + 0.48,
                        exit: speed * 0.88,
                    });
                }
                break;
            }
        }
        if h.distance > 0.96 {
            return None;
        }
        for depth in [0.42, 0.54, 0.68, 0.84, 1.02] {
            let mut to = edge + d * depth;
            to.y = self.floor(to.with_y(top + 0.2));
            if (to.y - top).abs() < 0.1 && self.clear(to, 0) {
                return Some(Mode::Vault {
                    from: p,
                    to,
                    t: 0.,
                    duration: 0.46 + rise * 0.13,
                    peak: top + 0.17,
                    exit: 0.,
                });
            }
        }
        None
    }
    fn live_hold(&self, i: usize) -> bool {
        let h = &self.level.holds[i];
        if h.grid == 0 {
            return self
                .world
                .ray(h.point + h.normal * 0.15, -h.normal, 0.42, 0)
                .is_some();
        }
        self.world.find(h.grid).is_some_and(|j| {
            let b = &self.world.bodies[j];
            b.ray(h.point + h.normal * 0.12, -h.normal, 0.4).is_some()
        })
    }
    fn grab(&self, down: bool) -> Option<usize> {
        let p = self.player.pos;
        let d = self.camera.forward();
        let mut best = None;
        let mut score = f32::MAX;
        for (i, h) in self.level.holds.iter().enumerate() {
            let delta = h.point - p;
            if delta.y < if down { -1.6 } else { 0.65 }
                || delta.y > 2.38
                || flat(delta).length_squared() > if down { 4.41 } else { 2.56 }
            {
                continue;
            }
            let facing = flat(delta).normalize_or_zero().dot(d);
            if !down && (facing < 0.4 || h.normal.dot(d) > -0.15) {
                continue;
            }
            if (p - h.point).dot(h.normal) < -0.7 {
                continue;
            }
            let cost = flat(delta).length()
                + (delta.y - if down { 0. } else { 1.7 }).abs() * 0.6
                + (1. - facing) * 0.5;
            if cost < score
                && self.live_hold(i)
                && self.visible(p + Vec3::Y * 1.25, h.point + h.normal * 0.07, h.grid)
            {
                best = Some(i);
                score = cost
            }
        }
        best
    }
    fn transfer(&mut self, i: usize) {
        let h = &self.level.holds[i];
        let distance = self.player.pos.distance(h.root);
        let (source, duration) = match self.player.mode {
            Mode::Hang(j) => (Some(j), (distance / 2.2).max(0.26)),
            _ => (None, (distance / 5.).clamp(0.32, 0.46)),
        };
        self.player.heading = heading(-h.normal);
        self.player.mode = Mode::Transfer {
            from: self.player.pos,
            source,
            to: i,
            t: 0.,
            duration,
        };
        self.player.vel = Vec3::ZERO;
        self.player.grounded = false;
        self.player.run = false;
    }
    fn drop_hold(&mut self, n: Vec3, jump: bool) {
        let p = &mut self.player;
        p.mode = Mode::Free;
        p.cooldown = 0.4;
        p.grounded = false;
        p.vel = flat(n).normalize_or_zero() * 1.4 + Vec3::Y * if jump { JUMP } else { 1. };
        p.pos += p.vel * 0.04;
    }
    fn mantle(&self, h: &Hold) -> Option<Vec3> {
        let normal = flat(h.normal).normalize_or_zero();
        let side = Vec3::Y.cross(normal);
        let landing = |point: Vec3| {
            for (a, b) in [
                (0., 0.),
                (-0.08, 0.),
                (0., -0.08),
                (0., 0.08),
                (-0.08, -0.08),
                (-0.08, 0.08),
                (0.08, 0.),
                (0.08, -0.08),
                (0.08, 0.08),
                (-0.16, 0.),
                (0., -0.18),
                (0., 0.18),
                (0.16, 0.),
            ] {
                let mut to = point + normal * a + side * b;
                to.y = self.floor(to + Vec3::Y * 1.2) + 0.02;
                if (to.y - point.y).abs() < 0.5
                    && to.y > self.player.pos.y + 0.38
                    && self.clear(to, 0)
                {
                    return Some(to);
                }
            }
            None
        };
        if let Some(p) = h.vault.and_then(landing) {
            return Some(p);
        }
        // Probe the lip and a second, inset footprint so losing the cached
        // landing voxel doesn't strand the climber on an otherwise sound roof.
        for depth in [-0.4, -0.2, 0.1, 0.35, 0.6, 0.85] {
            for lateral in [0., -0.08, 0.08, -0.18, 0.18] {
                let mut lip = h.point + normal * depth + side * lateral;
                lip.y = self.floor(lip + Vec3::Y * 2.2);
                if (0.27..2.2).contains(&(lip.y - h.point.y))
                    && let Some(p) = landing(lip - normal * 0.38)
                {
                    return Some(p);
                }
            }
        }
        None
    }
    fn hang(&mut self, i: usize) {
        let h = &self.level.holds[i];
        let input = self.input;
        if !self.live_hold(i) {
            self.drop_hold(h.normal, false);
            return;
        }
        let up = input.sprint && input.forward > 0.;
        if (up && h.vault.is_some() || input.jump)
            && let Some(to) = self.mantle(h)
        {
            self.player.mode = Mode::Vault {
                from: self.player.pos,
                to,
                t: 0.,
                duration: 0.68,
                peak: to.y + 0.22,
                exit: 0.,
            };
            return;
        }
        let down = input.descend || input.forward < 0.;
        if up || down || input.side != 0. {
            let side = Vec3::Y.cross(h.normal) * input.side;
            // After a cut, also consider live neighbouring holds on the same
            // surface. Some changes in elevation cross a seam in the graph.
            let next = self
                .level
                .holds
                .iter()
                .enumerate()
                .filter_map(|(j, to)| {
                    let delta = to.point - h.point;
                    let horizontal = flat(delta).length();
                    let score = if up {
                        let near = to.grid == h.grid
                            && delta.y > 0.25
                            && delta.y <= 1.85
                            && horizontal <= 1.2
                            && to.normal.dot(h.normal) > -0.15;
                        if !near && !h.up.contains(&j) {
                            return None;
                        }
                        horizontal + delta.y.abs() * 0.35
                    } else if down {
                        if !h.down.contains(&j) {
                            return None;
                        }
                        horizontal
                    } else {
                        if !h.side.contains(&j) || delta.dot(side) <= 0. {
                            return None;
                        }
                        -delta.dot(side)
                    };
                    (self.live_hold(j)
                        && self.visible(self.player.pos + Vec3::Y, to.root + Vec3::Y, h.grid))
                    .then_some((j, score))
                })
                .min_by(|a, b| a.1.total_cmp(&b.1));
            if let Some((j, _)) = next {
                self.transfer(j);
                return;
            }
        }
        if up && let Some(to) = self.mantle(h) {
            self.player.mode = Mode::Vault {
                from: self.player.pos,
                to,
                t: 0.,
                duration: 0.68,
                peak: to.y + 0.22,
                exit: 0.,
            };
            return;
        }
        if down || input.jump {
            self.drop_hold(h.normal, input.jump)
        }
    }
    fn move_player(&mut self, dt: f32) {
        let input = self.input;
        match self.player.mode {
            Mode::Drive(i) => {
                self.player.pos = self.vehicles[i].pos + Vec3::Y * 0.15;
                self.player.vel = self.vehicles[i].vel;
            }
            Mode::Hang(i) => self.hang(i),
            Mode::Transfer {
                from,
                source,
                to,
                t,
                duration,
            } => {
                let h = &self.level.holds[to];
                let t = (t + dt / duration).min(1.);
                if !self.live_hold(to) || source.is_some_and(|i| !self.live_hold(i)) {
                    self.drop_hold(h.normal, false);
                    return;
                }
                let mut root = from.lerp(h.root, smooth(t));
                if let Some(i) = source {
                    let normal = self.level.holds[i]
                        .normal
                        .lerp(h.normal, smooth(t))
                        .normalize_or_zero();
                    root += normal * (t * std::f32::consts::PI).sin() * 0.18;
                    self.player.heading = heading(-normal);
                }
                self.player.pos = self.push(root, RADIUS, HEIGHT, h.grid);
                self.player.mode = if t >= 1. {
                    Mode::Hang(to)
                } else {
                    Mode::Transfer {
                        from,
                        source,
                        to,
                        t,
                        duration,
                    }
                };
            }
            Mode::Vault {
                from,
                to,
                t,
                duration,
                peak,
                exit,
            } => {
                let t = (t + dt / duration).min(1.);
                let f = if exit > 0. {
                    t
                } else {
                    smooth((t - 0.42) / 0.58)
                };
                let mut p = from.lerp(to, f);
                let lift = if exit > 0. { 0.46 } else { 0.72 };
                p.y = if t < lift {
                    from.y + (peak - from.y) * smooth(t / lift)
                } else {
                    peak + (to.y - peak) * smooth((t - lift) / (1. - lift))
                };
                self.player.pos = p;
                self.player.mode = Mode::Vault {
                    from,
                    to,
                    t,
                    duration,
                    peak,
                    exit,
                };
                if t >= 1. {
                    self.player.mode = Mode::Free;
                    self.player.recovery = if exit > 0. { 0.15 } else { 0.28 };
                    self.player.vel = flat(to - from).normalize_or_zero() * exit;
                    self.player.grounded = (self.floor(to + Vec3::Y * 0.15) - to.y).abs() < 0.08;
                    self.player.cooldown = 0.25;
                }
            }
            Mode::Free => {
                let dir = (self.camera.forward() * input.forward
                    + self.camera.right() * input.side)
                    .normalize_or_zero();
                if input.jump || input.space && self.auto_jump {
                    self.player.jump_buffer = 0.14
                }
                if self.player.jump_buffer > 0.
                    && self.player.grounded
                    && self.player.recovery <= 0.
                    && let Some(vault) = self.vault_target()
                {
                    self.player.mode = vault;
                    self.player.jump_buffer = 0.;
                    self.player.vel = Vec3::ZERO;
                    self.player.run = false;
                    return;
                }
                self.ground(dt, dir, input.sprint);
                let p = &self.player;
                if p.cooldown <= 0.
                    && (input.descend
                        || input.sprint
                            && input.forward > 0.
                            && (p.grounded || p.pos.y > p.launch + 0.3))
                    && let Some(i) = self.grab(input.descend)
                {
                    self.transfer(i)
                }
            }
        }
    }
    fn ground(&mut self, dt: f32, dir: Vec3, run: bool) {
        let p = &self.player;
        let was = p.grounded;
        let rate = match (was, dir == Vec3::ZERO) {
            (true, true) => 44.,
            (true, false) => 32.,
            (false, true) => 0.12,
            _ => 5.,
        };
        let target = dir * if run { SPRINT } else { WALK };
        let mut vel = p.vel.lerp(target.with_y(p.vel.y), blend(rate, dt));
        let mut pos = p.pos;
        let steps = (vel.length() * dt / 0.14).ceil().clamp(1., 32.) as usize;
        let ds = dt / steps as f32;
        let mut grounded = false;
        for _ in 0..steps {
            let prev = pos;
            pos += vel * ds;
            pos.y -= 12. * ds * ds;
            vel.y -= 24. * ds;
            if pos.y > prev.y
                && let Some(hit) = self.ray(
                    prev + Vec3::Y * (HEIGHT - 0.01),
                    Vec3::Y,
                    pos.y - prev.y + 0.01,
                    0,
                )
            {
                pos.y = prev.y + hit.distance - 0.01;
                vel.y = 0.
            }
            let floor = self.floor(pos.with_y(prev.y + 0.04));
            grounded = vel.y <= 0. && pos.y <= floor + if was { 0.08 } else { 0. };
            if grounded {
                pos.y = floor;
                vel.y = 0.
            }
            let corrected = self.push(pos, RADIUS, HEIGHT, 0);
            let change = corrected - pos;
            if change.length_squared() > 1e-7 {
                let step = self.floor(pos + Vec3::Y * 0.44);
                if was
                    && (0.035..=0.42).contains(&(step - pos.y))
                    && self.clear(pos.with_y(step), 0)
                {
                    pos.y = step;
                } else {
                    let n = change.normalize();
                    pos = corrected;
                    vel -= n * vel.dot(n).min(0.);
                }
            }
        }
        let p = &mut self.player;
        if was {
            p.grace = 0.12
        }
        if grounded {
            p.launch = f32::INFINITY;
            if !was {
                p.landing = (-p.vel.y / 7.6).clamp(0., 1.15)
            }
        }
        if p.jump_buffer > 0. && (grounded || p.grace > 0.) {
            p.jump_buffer = 0.;
            p.grace = 0.;
            vel.y = JUMP;
            grounded = false;
            p.launch = pos.y;
            self.world.sounds.push("jump")
        }
        p.run = grounded && run && flat(vel).length() > 0.08;
        p.pos = pos;
        p.vel = vel;
        p.grounded = grounded;
        p.heading = self.camera.yaw;
        if grounded && flat(vel).length() > 0.01 {
            p.phase = (p.phase + dt * (if p.run { 21.4 } else { 14.2 })) % std::f32::consts::TAU
        }
    }
}
