use crate::climbing::{Anchor, Climb, Vault};
use crate::combat::Combat;
use crate::vehicle::Vehicle;
use crate::*;
use level::*;
use volta::{Prompt, actions::Device};
use voxel::*;
pub const HZ: u32 = 120;
pub const STEP: f32 = 1. / HZ as f32;
pub const SPAWN: Vec3 = vec3(8., 0., 16.);
pub const JUMP: f32 = 7.899367;
pub const WALK: f32 = 6.75;
pub const SPRINT: f32 = 8.4375;
pub const RADIUS: f32 = 0.32;
pub const HEIGHT: f32 = 1.7;
pub const VEHICLE: usize = 1 << 20;

#[derive(Default, Clone, Copy)]
pub struct Controls {
    pub touch: bool,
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
impl Controls {
    pub fn clear(&mut self) {
        *self = Self {
            touch: self.touch,
            ..Self::default()
        };
    }
}

pub struct Prompts {
    pub gamepad: bool,
    pub jump: Prompt,
    pub interact: Prompt,
    pub descend: Prompt,
    pub detonate: Prompt,
    pub crouch: Prompt,
    pub sprint: Prompt,
    pub fire: Prompt,
    pub movement: Prompt,
}
impl Prompts {
    pub fn new(device: Device, prompt: impl Fn(&str) -> Prompt) -> Self {
        let label = |name, caption| prompt(name).touch_label(caption);
        Self {
            gamepad: device == Device::Gamepad,
            jump: label("jump", "JUMP"),
            interact: label("interact", "USE"),
            descend: label("descend", "DOWN"),
            detonate: label("detonate", "BLAST"),
            crouch: label("crouch", "DOWN"),
            sprint: label("sprint", "SPRINT"),
            fire: label("fire", "FIRE"),
            movement: label("move", "STICK"),
        }
    }
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mode {
    Free,
    Climb(Climb),
    Vault(Vault),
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
    pub footing: Option<Anchor>,
    pub boost: f32,
    pub wait_space: bool,
    pub climb_dir: Vec3,
    pub climb_phase: f32,
    pub climb_weight: f32,
    pub phase: f32,
    pub run: bool,
    pub speed: f32,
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
            footing: None,
            boost: 0.,
            wait_space: false,
            climb_dir: Vec3::Y,
            climb_phase: 0.,
            climb_weight: 0.,
            phase: 0.,
            run: false,
            speed: 0.,
            heading: 0.,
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
    shake_phase: f32,
    pub fov: f32,
    wall_view: f32,
    focus_y: f32,
    pub faded: Vec<usize>,
}
impl Camera {
    pub fn projection(&self, eye: Vec3, aspect: f32) -> Mat4 {
        use volta::glam::camera::rh::{proj::directx, view};
        directx::perspective(self.fov.to_radians(), aspect, 0.1, 500.)
            * view::look_to_mat4(eye, self.dir, Vec3::Y)
    }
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
    pub pose: animation::WeaponPose,
    pub camera: Camera,
    pub input: Controls,
    pub vehicles: Vec<Vehicle>,
    pub combat: Combat,
    pub ticks: u64,
    pub time: f32,
    pub prompts: Prompts,
    pub hint: String,
    pub hint_time: f32,
    pub target: Option<Vec3>,
    pub auto_jump: bool,
    pub motion: f32,
    pub presented: Vec3,
}
pub use volta::math::damping as blend;
pub fn heading(v: Vec3) -> f32 {
    (-v.x).atan2(-v.z)
}
pub fn flat(v: Vec3) -> Vec3 {
    v.with_y(0.)
}

impl Sim {
    pub fn new(mut level: Level, seed: u64, prompts: Prompts) -> Self {
        let mut world = World::new(&mut level, seed);
        let vehicles = level.fleet.iter().map(Vehicle::new).collect();
        let mut combat = Combat::new(&level);
        for (a, spec) in combat.actors.iter_mut().zip(&level.actors) {
            if !spec.path.is_empty() {
                a.phase = world.rng.unit() * std::f32::consts::TAU;
            }
        }
        let mut sim = Self {
            level,
            world,
            player: Player::default(),
            pose: Default::default(),
            camera: Camera {
                pos: SPAWN,
                dir: -Vec3::Z,
                yaw: 0.72,
                pitch: 0.27,
                zoom: 1.,
                distance: 5.6,
                shake: 0.,
                shake_phase: 0.,
                fov: 75.,
                wall_view: 0.,
                focus_y: SPAWN.y + 1.55,
                faded: Vec::with_capacity(8),
            },
            input: Controls::default(),
            vehicles,
            combat,
            ticks: 0,
            time: 0.,
            prompts,
            hint: String::new(),
            hint_time: 0.,
            target: None,
            auto_jump: true,
            motion: 1.,
            presented: SPAWN,
        };
        sim.present(1. / 60.);
        sim
    }
    pub fn message(&mut self, s: impl Into<String>) {
        self.hint = s.into();
        self.hint_time = 1.4;
    }
    pub fn hurt(&mut self, hp: f32) {
        if self.player.shield > 0. || hp <= 0. || !hp.is_finite() {
            return;
        }
        self.player.hp -= hp;
        self.player.hurt = 0.25;
        self.world.sound("hurt");
        if self.player.hp <= 0. {
            self.player = Player {
                shield: 1.5,
                ..Default::default()
            };
            self.input.clear();
            let spawn = SPAWN.with_y(self.floor(SPAWN.with_y(12.)));
            self.player.pos = self.push(spawn, RADIUS, HEIGHT, 0);
            self.player.prev = self.player.pos;
            self.combat.recoil = 0.;
            self.combat.kick_pitch = 0.;
            self.combat.kick_roll = 0.;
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
    // Sample relative motion at the points touched by the player. A crash
    // nearby should not hurt someone who is clear of the moving rubble.
    pub fn rubble_damage(&mut self) {
        if !matches!(self.player.mode, Mode::Free) {
            return;
        }
        let pos = self.player.pos;
        let mut damage = 0.;
        for b in &mut self.world.bodies {
            if b.grid.fixed
                || b.mass <= 30.
                || b.sleeping
                || !b.near(pos + Vec3::Y, 1.2)
                || b.last_crush
                    .is_some_and(|t| self.ticks.saturating_sub(t) <= 36)
            {
                continue;
            }
            for h in [0.45, 0.95, 1.4] {
                let point = pos + Vec3::Y * h;
                let speed = (b.vel + b.spin.cross(point - b.center())).length();
                if speed <= 4.5 {
                    continue;
                }
                let local = b.local(point);
                let mut touching = false;
                b.region(local, Vec3::splat(RADIUS), |i| {
                    let d = ((b.mid(i) - local).abs() - b.grid.step * 0.5).max(Vec3::ZERO);
                    touching |= d.length_squared() < RADIUS * RADIUS;
                });
                if touching {
                    b.last_crush = Some(self.ticks);
                    let hit = ((speed - 4.5) * b.mass.cbrt() * 1.1).min(100.).round();
                    if hit > 3. {
                        damage += hit;
                    }
                    break;
                }
            }
        }
        if damage > 0. {
            self.hurt(damage);
            self.camera.shake = (self.camera.shake + 0.25).min(0.6);
        }
    }
    pub fn tick(&mut self) {
        let dt = STEP;
        self.time += dt;
        self.ticks += 1;
        self.hint_time -= dt;
        self.player.prev = self.player.pos;
        let mode = std::mem::discriminant(&self.player.mode);
        self.follow_footing();
        let p = &mut self.player;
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
        self.rubble_damage();
        self.move_player(dt);
        self.actors(dt);
        self.projectiles(dt);
        if self.ticks % 2 == 0 {
            self.world.step_with_actors(dt * 2., &mut self.combat.loose);
            for (at, blast) in std::mem::take(&mut self.world.pending) {
                self.explode(at, blast)
            }
        }
        self.loose_bodies(dt);
        if mode != std::mem::discriminant(&self.player.mode)
            || self.player.pos.distance_squared(self.player.prev) >= 4.
        {
            self.player.prev = self.player.pos
        }
        self.input.jump = false;
        self.input.interact = false;
        self.input.descend = false;
        self.input.detonate = false;
    }
    pub fn render_positions(&self, alpha: f32) -> (Vec3, Vec3) {
        let player = self.player.prev.lerp(self.player.pos, alpha);
        (player, self.camera.pos + (player - self.presented))
    }
    pub fn present(&mut self, dt: f32) {
        self.present_at(dt, self.player.pos);
    }
    pub(crate) fn present_at(&mut self, dt: f32, position: Vec3) {
        let p = &self.player;
        self.presented = position;
        // Ease into a higher view so the next ledge stays in sight. Limit
        // vertical lag on fast pull-ups and never damp the player's aim.
        let c = &mut self.camera;
        let wall = matches!(p.mode, Mode::Climb(_) | Mode::Vault(_));
        c.wall_view = volta::math::damp(c.wall_view, f32::from(wall), 12., dt);
        let (dist, skip) = match p.mode {
            Mode::Drive(i) => (
                if self.level.fleet[i].flight { 18. } else { 10. },
                VEHICLE + i,
            ),
            _ => (5.6 - c.wall_view * 0.7, 0),
        };
        let target = self.presented.y + 1.55 + c.wall_view * 0.38;
        c.focus_y = if (target - c.focus_y).abs() < 1. && (wall || p.grounded) {
            (volta::math::damp(c.focus_y, target, 20., dt)).clamp(target - 0.27, target + 0.27)
        } else {
            target
        };
        let focus = self.presented.with_y(c.focus_y);
        let shoulder = c.right() * 0.55 + Vec3::Y * 0.25;
        let offset =
            shoulder + (-c.forward() * c.pitch.cos() + Vec3::Y * c.pitch.sin()) * dist * c.zoom;
        let dir = offset.normalize();
        // Solid walls shorten the boom immediately. Fade loose pieces between
        // the focus and camera while keeping room for the character silhouette.
        let far = offset.length();
        let active_wall = match p.mode {
            Mode::Climb(climb) => climb.anchor.body,
            Mode::Vault(vault) => vault.landing.body,
            _ => 0,
        };
        let hard = World::trace(
            // The wall and the rooms behind it often share one voxel body.
            // Retract at that body so a mantle cannot fade the whole building.
            self.world
                .bodies
                .iter()
                .filter(|b| b.grid.fixed || b.grid.id == active_wall),
            focus,
            dir,
            far,
            0,
        );
        let hard = self.vehicle_ray(focus, dir, far, skip, hard);
        self.camera.faded.clear();
        let mut soft = far;
        for b in &self.world.bodies {
            if b.grid.fixed || b.grid.id == active_wall {
                continue;
            }
            if let Some(hit) = b.ray(focus, dir, far) {
                if self.camera.faded.len() < 8 {
                    self.camera.faded.push(hit.body)
                }
                soft = soft.min(hit.distance)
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
        c.distance = distance.min(volta::math::damp(c.distance, distance, 10., dt));
        c.shake_phase += dt;
        let t = c.shake_phase;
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
            (p.speed / SPRINT).min(1.)
        } else {
            0.
        };
        c.fov = volta::math::damp(c.fov, 75. + 8. * sprint * self.motion, 8., dt);
        self.world.listener = c.pos;
        self.update_pose(dt);
        self.target = None;
        if self.hint_time <= 0. {
            self.hint = self.prompt()
        }
    }
    fn prompt(&mut self) -> String {
        match self.player.mode {
            Mode::Drive(i) => {
                let spec = &self.level.fleet[i];
                if self.input.touch {
                    let help = if spec.flight {
                        "Land before exiting"
                    } else {
                        "Stick to steer and drive"
                    };
                    return format!("{} · {help}", spec.name);
                }
                let movement = self.prompts.movement.label();
                let jump = self.prompts.jump.label();
                let exit = self.prompts.interact.label();
                let controls = if spec.flight {
                    format!(
                        "{movement} fly / yaw · {jump} rise · {} descend · {exit} exit after landing",
                        self.prompts.crouch.label()
                    )
                } else {
                    format!("{movement} drive / steer · {jump} brake · {exit} exit")
                };
                format!(
                    "{} · {:.0} km/h · {controls}",
                    spec.name,
                    self.vehicles[i].vel.length() * 3.6
                )
            }
            Mode::Climb(climb) => self.climb_prompt(climb),
            Mode::Free => {
                let use_key = self.prompts.interact.label();
                if let Some(i) = self.nearby_vehicle() {
                    let spec = &self.level.fleet[i];
                    return format!(
                        "{use_key} — {} {}",
                        if spec.flight { "pilot" } else { "drive" },
                        spec.name
                    );
                }
                if let Some(i) = self.nearby_pack() {
                    if let Some(w) = self.combat.packs[i].spec.kind.weapon() {
                        return format!("{use_key} — equip {}", combat::NAMES[w]);
                    }
                    return if self.player.hp >= 100. {
                        "HEALTH FULL".into()
                    } else {
                        format!("{use_key} — restore health")
                    };
                }
                self.approach_prompt()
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
            // On a tilted chunk the player's axis is no longer local Y.
            // Minimise distance from the upright capsule segment to the
            // box. Leave walkable contacts to the vertical floor probes.
            let up = rot.conjugate() * Vec3::Y;
            if up.y.abs() < 0.99999 {
                let mut hi = (height * 0.5 - r).max(0.);
                let mut lo = -hi;
                let separation = |t| {
                    let x: Vec3 = q + up * t;
                    x - x.clamp(-h, h)
                };
                for _ in 0..8 {
                    let mid = (hi + lo) * 0.5;
                    if separation(mid).dot(up) < 0. {
                        lo = mid;
                    } else {
                        hi = mid;
                    }
                }
                let d = rot * separation((hi + lo) * 0.5);
                let len = d.length();
                if len < r && d.y < len * 0.643 {
                    p += flat(d).normalize_or_zero() * (r - len);
                }
                return;
            }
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
            // Resolve the closest face before neighboring cells. Otherwise
            // their internal edges deflect the capsule along a flat wall.
            let mut surfaces = Vec::new();
            let local = b.local(center);
            b.region(local, ext, |i| {
                let offset = flat(b.mid(i) - local);
                surfaces.push((offset.length_squared(), i));
            });
            surfaces.sort_unstable_by(|a, b| a.0.total_cmp(&b.0));
            for (_, i) in surfaces {
                push_box(b.pos(i), b.grid.rot, Vec3::splat(b.grid.step * 0.5));
            }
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
    pub(super) fn ground(&mut self, dt: f32, dir: Vec3, run: bool) {
        let p = &self.player;
        let was = p.grounded;
        let rate = match (was, dir == Vec3::ZERO) {
            (true, true) => 44.,
            (true, false) => 32.,
            (false, true) => 0.12,
            _ => 5.,
        };
        // Keep the unit vector for step and footing probes, but allow the
        // thumbstick to creep along a ledge at less than walking speed.
        let speed = if self.input.touch {
            self.input.forward.hypot(self.input.side).min(1.)
        } else {
            1.
        };
        let target = dir * speed * if run { SPRINT } else { WALK };
        let mut vel = p.vel.lerp(target.with_y(p.vel.y), blend(rate, dt));
        let accel = (flat(vel - p.vel) / (dt * 12.)).clamp(Vec3::NEG_ONE, Vec3::ONE);
        self.pose.acceleration = self.pose.acceleration.lerp(accel, blend(18., dt));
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
            let mut floor = self.floor(pos.with_y(prev.y + 0.08));
            if was && vel.y <= 0. && floor < prev.y - 0.08 {
                // Keep the edge of the boot supported while the capsule
                // centre crosses a stair edge or a small crack in rubble.
                for offset in [Vec3::X, -Vec3::X, Vec3::Z, -Vec3::Z, dir] {
                    let foot = pos.with_y(prev.y + 0.08) + offset * RADIUS;
                    floor = floor.max(self.floor(foot));
                }
            }
            grounded = vel.y <= 0. && pos.y <= floor + if was { 0.08 } else { 0. };
            if grounded {
                pos.y = floor;
                vel.y = 0.
            }
            let corrected = self.push(pos, RADIUS, HEIGHT, 0);
            let change = corrected - pos;
            if change.length_squared() > 1e-7 {
                let n = change.normalize();
                let step = self.floor(pos - n * (RADIUS + 0.005) + Vec3::Y * 0.44);
                if was
                    && dir.dot(n) < -0.15
                    && (0.035..=0.42).contains(&(step - pos.y))
                    && self.clear(pos.with_y(step), 0)
                {
                    pos.y = step;
                    grounded = true;
                    vel.y = 0.;
                } else {
                    pos = corrected;
                    vel -= n * vel.dot(n).min(0.);
                }
            }
        }
        let p = &mut self.player;
        if was {
            p.grace = 0.12
        }
        if grounded && !was && p.vel.y < -1.8 {
            p.landing = (-p.vel.y / 7.6).clamp(0., 1.15)
        }
        if p.jump_buffer > 0. && (grounded || p.grace > 0.) {
            p.jump_buffer = 0.;
            p.grace = 0.;
            vel.y = JUMP;
            grounded = false;
            self.world.sound("jump")
        }
        let speed = flat(pos - p.pos).length() / dt;
        self.pose.load += (((speed - self.pose.speed) / (dt * 12.)).clamp(-1., 1.)
            - self.pose.load)
            * blend(18., dt);
        self.pose.speed = speed;
        self.pose.target_heading = self.camera.yaw;
        p.speed += (speed - p.speed) * (dt * 8.).min(1.);
        p.run = grounded && run && speed > 0.08;
        p.pos = pos;
        p.vel = vel;
        p.grounded = grounded;
    }
}
