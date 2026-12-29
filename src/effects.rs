//! Particle emission and fire, advanced in world time. Each emission samples
//! in the same order as the authored game, independent of draw frequency.
use crate::{random::Random, voxel::*, *};

impl Particle {
    pub fn new(kind: Kind, pos: Vec3, vel: Vec3, color: Vec3, size: f32, life: f32) -> Self {
        Self {
            kind,
            pos,
            vel,
            color,
            size,
            life,
            age: 0.,
            spin: Vec3::ZERO,
            rotation: Vec3::ZERO,
            alpha: 1.,
            growth: 0.,
            drag: 0.,
            lift: 0.,
        }
    }
    fn sprite(mut self, r: &mut Random, alpha: f32, growth: f32, drag: f32, lift: f32) -> Self {
        self.alpha = alpha;
        self.growth = growth;
        self.drag = drag;
        self.lift = lift;
        self.rotation.z = r.unit() * std::f32::consts::TAU;
        self.spin.z = r.range(-0.6, 0.6);
        self
    }
    pub fn dust(r: &mut Random, p: Vec3, size: f32, c: Vec3, alpha: f32) -> Self {
        let velocity = vec3(r.range(-0.7, 0.7), r.range(0.25, 0.85), r.range(-0.7, 0.7));
        Self::new(
            Kind::Dust,
            p,
            velocity,
            c,
            size * r.range(0.6, 1.1),
            r.range(1.6, 3.2),
        )
        .sprite(r, alpha, size * 0.9, 1.4, 0.15)
    }
    pub fn spark(r: &mut Random, p: Vec3, vel: Vec3) -> Self {
        Self::new(
            Kind::Spark,
            p,
            vel,
            vec3(1., 0.8, 0.42),
            r.range(0.07, 0.13),
            r.range(0.25, 0.6),
        )
        .sprite(r, 1., -0.05, 0.4, -9.81 * 0.35)
    }
    pub fn flame(r: &mut Random, p: Vec3, size: f32) -> Self {
        let hot = r.unit();
        let vel = vec3(r.range(-0.2, 0.2), r.range(1.1, 2.4), r.range(-0.2, 0.2));
        Self::new(
            Kind::Flame,
            p,
            vel,
            vec3(1., 0.45 + hot * 0.35, 0.1 + hot * 0.12),
            size * r.range(0.6, 1.2),
            r.range(0.35, 0.7),
        )
        .sprite(r, 0.85, -size * 0.6, 1.2, 1.6)
    }
    fn smoke(r: &mut Random, p: Vec3, size: f32, dark: bool, alpha: f32) -> Self {
        let value = if dark {
            r.range(0.12, 0.2)
        } else {
            r.range(0.42, 0.54)
        };
        let vel = vec3(r.range(-0.3, 0.3), r.range(0.9, 1.8), r.range(-0.3, 0.3));
        Self::new(
            Kind::Smoke,
            p,
            vel,
            vec3(1., 0.97, 0.94) * value,
            size * r.range(0.7, 1.2),
            r.range(2.6, 4.8),
        )
        .sprite(r, alpha, size * 0.75, 0.6, 0.55)
    }
}
impl World {
    pub fn puff(&mut self, kind: Kind, p: Vec3, n: usize, size: f32) {
        let r = &mut self.rng;
        for _ in 0..n {
            let sprite = match kind {
                Kind::Dust => Particle::dust(r, p, size, vec3(0.55, 0.52, 0.47), 0.55),
                Kind::Flame => Particle::flame(r, p, size),
                Kind::Smoke => Particle::smoke(r, p, size, true, 0.5),
                _ => unreachable!(),
            };
            self.particles.push(sprite);
        }
    }
    // A collapse at street level kicks out a ring. High breaks vent a
    // cloud in every direction around the contact instead.
    pub(crate) fn collapse_dust(&mut self, p: Vec3, scale: f32, color: Vec3) {
        let r = &mut self.rng;
        let count = (4. + scale * 2.2).min(26.) as usize;
        for i in 0..count {
            let (pos, vel, size, life, alpha) = if p.y > 2.5 {
                let (z, x) = (r.unit() * std::f32::consts::TAU).sin_cos();
                let y = r.range(-1., 1.);
                let h = (1. - y * y).sqrt();
                let speed = r.range(0.6, 2.2) * (1. + scale * 0.15);
                let radius = r.unit() * scale * 0.35;
                (
                    p + vec3(x * h, y * 0.5, z * h) * radius,
                    vec3(x * h * speed, y * speed * 0.4 - 0.3, z * h * speed),
                    1.2 + scale * 0.3 * r.unit(),
                    r.range(3., 7.),
                    0.45,
                )
            } else {
                let (z, x) =
                    (i as f32 / count as f32 * std::f32::consts::TAU + r.unit() * 0.5).sin_cos();
                let speed = r.range(2., 4.5) + scale * 0.4;
                (
                    vec3(p.x + x * 0.6, r.range(0.3, 0.9), p.z + z * 0.6),
                    vec3(x * speed, r.range(0.25, 0.85), z * speed),
                    1.2 + scale * 0.25,
                    r.range(4., 8.),
                    0.5,
                )
            };
            self.particles.push(
                Particle::new(Kind::Smoke, pos, vel, color * 0.95, size, life).sprite(
                    r,
                    alpha,
                    0.9 + scale * 0.15,
                    0.9,
                    0.05,
                ),
            );
        }
    }
    pub fn bullet_dust(&mut self, p: Vec3, removed: usize) {
        self.debris_dust(p, (0.3 + removed as f32 * 0.04).min(1.));
    }
    pub fn debris_dust(&mut self, p: Vec3, intensity: f32) {
        let r = &mut self.rng;
        for _ in 0..if intensity > 0.75 { 2 } else { 1 } {
            let size = 0.44 * r.range(1.8, 3.2) * intensity;
            let point = vec3(
                p.x + r.range(-0.16, 0.16),
                (p.y + 0.04).max(0.04),
                p.z + r.range(-0.16, 0.16),
            );
            let velocity = vec3(
                r.range(-0.65, 0.65) * intensity,
                0.45 + r.unit() * 0.8 * intensity,
                r.range(-0.65, 0.65) * intensity,
            );
            let mut dust = Particle::new(
                Kind::Smoke,
                point,
                velocity,
                vec3(119., 109., 97.) / 255.,
                size * 0.6,
                r.range(0.55, 0.85),
            );
            dust.growth = size * 1.2 / dust.life;
            dust.lift = -2.;
            dust.alpha = 0.34;
            self.particles.push(dust);
        }
    }
    pub fn explosion_effects(&mut self, p: Vec3, radius: f32, removed: usize) {
        self.particle(
            Kind::Light,
            p + Vec3::Y * 0.4,
            Vec3::ZERO,
            vec3(255., 176., 96.) / 255.,
            radius,
            0.3 + 0.04 * radius,
        );
        if p.y < radius * 0.9 {
            self.particle(
                Kind::Scorch,
                p.with_y(0.012),
                Vec3::ZERO,
                Vec3::splat(0.05),
                radius * 2.6 * (1. - p.y / (radius * 1.1)),
                90.,
            );
        }
        let r = &mut self.rng;
        let tau = std::f32::consts::TAU;
        for _ in 0..10 + (radius * 4.).min(14.) as usize {
            let angle = r.unit() * tau;
            let elevation = r.range(-0.2, 1.);
            let speed = radius * r.range(0.4, 1.) * 2.4;
            let vel = vec3(
                angle.cos() * elevation.cos(),
                elevation.sin(),
                angle.sin() * elevation.cos(),
            ) * speed
                + Vec3::Y;
            let size = radius * r.range(0.7, 1.3);
            let life = r.range(0.32, 0.62);
            let color = vec3(1., r.range(0.55, 0.85), 0.18);
            self.particles.push(
                Particle::new(Kind::Flame, p, vel, color, size, life).sprite(
                    r,
                    0.95,
                    0.8 * radius,
                    3.2,
                    1.5,
                ),
            );
        }
        for _ in 0..8 + (radius * 5. + removed as f32 * 0.02).min(18.) as usize {
            let a = r.unit() * tau;
            let point = p
                + vec3(a.cos(), 0., a.sin()) * radius * 0.9 * r.unit()
                + Vec3::Y * r.unit() * radius * 0.6;
            let vel = vec3(
                a.cos() * r.range(1., 3.),
                r.range(1.2, 3.4),
                a.sin() * r.range(1., 3.),
            );
            let size = radius * r.range(0.8, 1.5);
            let life = r.range(3.5, 7.);
            let color = vec3(
                r.range(0.18, 0.28),
                r.range(0.17, 0.26),
                r.range(0.16, 0.24),
            );
            self.particles.push(
                Particle::new(Kind::Smoke, point, vel, color, size, life).sprite(
                    r,
                    0.62,
                    0.55 * radius,
                    0.9,
                    0.7,
                ),
            );
        }
        if p.y < radius * 1.2 {
            for i in 0..12 {
                let a = i as f32 / 12. * tau + r.unit() * 0.4;
                let point = p.with_y(0.25) + vec3(a.cos(), 0., a.sin()) * radius * 0.6;
                let vel = vec3(
                    a.cos() * r.range(5., 9.),
                    r.range(0.4, 1.),
                    a.sin() * r.range(5., 9.),
                );
                self.particles.push(
                    Particle::new(
                        Kind::Smoke,
                        point,
                        vel,
                        vec3(0.5, 0.47, 0.42),
                        radius * 0.7,
                        r.range(2.2, 4.),
                    )
                    .sprite(r, 0.42, 0.9 * radius, 2.2, 0.12),
                );
            }
        }
        for _ in 0..26 {
            let a = r.unit() * tau;
            let e = r.range(-0.2, 1.2);
            let v = vec3(a.cos() * e.cos(), e.sin(), a.sin() * e.cos()) * r.range(8., 24.);
            self.particles.push(Particle::spark(r, p, v));
        }
    }
}

impl World {
    pub fn ignite(&mut self, center: Vec3, radius: f32, chance: f32) {
        for bi in 0..self.bodies.len() {
            let b = &self.bodies[bi];
            if !b.near(center, radius + 0.5) {
                continue;
            }
            let local = b.local(center);
            let mut cells = vec![];
            b.region(local, Vec3::splat(radius), |i| {
                let d = b.mid(i).distance(local);
                if d <= radius {
                    cells.push((i, d))
                }
            });
            for (i, d) in cells {
                if self.rng.chance(chance * (1. - 0.5 * d / radius)) {
                    self.ignite_cell(bi, i);
                }
            }
        }
    }
    fn ignite_cell(&mut self, bi: usize, i: usize) {
        let b = &mut self.bodies[bi];
        let fuel = if b.grid.explosive.is_some() {
            0.6
        } else {
            BURN[self.palette[b.grid.cells[i] as usize][0] as usize]
        };
        if fuel == 0.
            || self.fires.len() >= 200
            || self.fires.iter().any(|f| f.id == b.grid.id && f.cell == i)
        {
            return;
        }
        if b.grid.explosive.is_some() && !b.fuse.is_finite() {
            b.fuse = self.rng.range(2.2, 4.7)
        }
        self.fires.push(Fire {
            id: b.grid.id,
            cell: i,
            age: 0.,
            life: self.rng.range(3.2, 7.) / fuel.max(0.35),
            spread: self.rng.range(0.4, 1.),
            next: self.rng.range(0., 0.2),
        });
    }
    fn spread(&mut self, bi: usize, cell: usize) {
        let c = self.bodies[bi].cell(cell);
        for _ in 0..3 {
            let dx = self.rng.index(3) as i32 - 1;
            let dz = self.rng.index(3) as i32 - 1;
            let dy = if self.rng.chance(0.55) {
                1
            } else if self.rng.chance(0.5) {
                0
            } else {
                -1
            };
            let b = &self.bodies[bi];
            if let Some(j) = b.index(c + ivec3(dx, dy, dz))
                && b.grid.cells[j] != 0
                && self
                    .rng
                    .chance(0.8 * BURN[self.palette[b.grid.cells[j] as usize][0] as usize])
            {
                self.ignite_cell(bi, j)
            }
        }
        if self.rng.chance(0.15) {
            let b = &self.bodies[bi];
            let r = &mut self.rng;
            let target = b.pos(cell)
                + vec3(
                    r.range(-1.5, 1.5),
                    0.45 + r.range(-0.4, 1.6),
                    r.range(-1.5, 1.5),
                ) * b.grid.step;
            for k in 0..self.bodies.len() {
                if k != bi
                    && let Some(j) = self.bodies[k].at(target)
                {
                    self.ignite_cell(k, j)
                }
            }
        }
    }
    pub fn update_fire(&mut self, dt: f32) {
        self.fire_clock += dt;
        for n in 0..self.fires.len() {
            let Some(bi) = self.find(self.fires[n].id) else {
                continue;
            };
            let f = &mut self.fires[n];
            let b = &self.bodies[bi];
            if b.grid.cells[f.cell] == 0 {
                continue;
            }
            f.next -= dt;
            if f.next > 0. {
                continue;
            }
            let r = &mut self.rng;
            f.next = r.range(0.09, 0.21);
            let step = b.grid.step;
            let size = step * (1.5 + (f.age * 0.6).min(1.));
            let p = b.pos(f.cell) + Vec3::Y * step * 0.45;
            let at = p + vec3(r.unit() - 0.5, 0., r.unit() - 0.5) * step;
            self.particles.push(Particle::flame(r, at, size));
            if r.chance(0.3) {
                self.particles.push(Particle::smoke(
                    r,
                    p + Vec3::Y * step,
                    size * 1.6,
                    true,
                    0.42,
                ))
            }
            if r.chance(0.08) {
                let vel = vec3(
                    r.range(-0.75, 0.75),
                    r.range(1.5, 3.5),
                    r.range(-0.75, 0.75),
                );
                self.particles.push(Particle::spark(r, p, vel));
            }
        }
        if self.fire_clock < 0.1 {
            return;
        }
        let interval = std::mem::take(&mut self.fire_clock);
        for n in (0..self.fires.len()).rev() {
            let Some(bi) = self.find(self.fires[n].id) else {
                self.fires.swap_remove(n);
                continue;
            };
            let f = &mut self.fires[n];
            let cell = f.cell;
            let b = &mut self.bodies[bi];
            if b.grid.cells[cell] == 0 {
                self.fires.swap_remove(n);
                continue;
            }
            f.age += interval;
            f.spread -= interval;
            let t = f.age / f.life;
            let darkness = if t > 0.75 {
                235
            } else if t > 0.45 {
                170
            } else if t > 0.15 {
                90
            } else {
                0
            };
            if b.tint[cell] < darkness {
                b.tint[cell] = darkness;
                b.mark(cell)
            }
            if f.spread <= 0. {
                f.spread = self.rng.range(0.55, 1.3);
                self.spread(bi, cell);
            }
            if t >= 1. {
                let b = &mut self.bodies[bi];
                let p = b.pos(cell);
                let r = &mut self.rng;
                let vel = vec3(r.range(-0.2, 0.2), -0.2, r.range(-0.2, 0.2));
                let mut ash = Particle::new(
                    Kind::Chip,
                    p,
                    vel,
                    vec3(0.08, 0.07, 0.06),
                    b.grid.step * 0.3,
                    r.range(5.2, 9.2),
                );
                ash.rotation = vec3(r.unit(), r.unit(), r.unit()) * std::f32::consts::TAU;
                ash.spin = (vec3(r.unit(), r.unit(), r.unit()) - 0.5) * 14.;
                self.particles.push(ash);
                self.particles
                    .push(Particle::smoke(r, p, b.grid.step * 3., true, 0.5));
                b.remove(cell);
                b.check = 0.;
                self.fires.swap_remove(n);
            }
        }
    }
}
