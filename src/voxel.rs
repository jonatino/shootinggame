//! Body-local lattices use the original X, Z, Y storage order. A grid's
//! origin stays at its corner even when edits move its centre of mass.
use crate::random::Random;
use crate::*;
use level::{Blast, Grid};
use rustc_hash::{FxHashMap, FxHashSet};

pub const HARD: [f32; 12] = [
    0., 0.03, 0.02, 0.2, 0.18, 0.46, 0.6, 0.84, 0.94, 0.68, 0.26, 0.14,
];
pub const DENSITY: [f32; 12] = [
    0., 700., 120., 420., 800., 1050., 1200., 2400., 1500., 1300., 520., 1000.,
];
pub const BOND: [f32; 12] = [
    0., 52000., 16000., 150000., 110000., 380000., 520000., 2400000., 3500000., 900000., 120000.,
    70000.,
];
pub const BURN: [f32; 12] = [0., 0., 1., 0.8, 0., 0., 0., 0., 0., 0., 0.55, 0.];
pub const DIRS: [IVec3; 6] = [
    IVec3::X,
    IVec3::NEG_X,
    IVec3::Y,
    IVec3::NEG_Y,
    IVec3::Z,
    IVec3::NEG_Z,
];
pub const MAX_BODIES: usize = 420;
pub type Palette = Vec<[u8; 4]>;
pub fn rgb(c: [u8; 4]) -> Vec3 {
    vec3(c[1] as f32, c[2] as f32, c[3] as f32) / 255.
}
pub fn hash(i: usize) -> f32 {
    let h = (i as u32 ^ 0x9e3779b9).wrapping_mul(2654435761);
    let h = (h ^ (h >> 15)).wrapping_mul(2246822519);
    (h ^ (h >> 13)) as f32 / 4294967296.
}

#[derive(Clone, Copy, Debug)]
pub struct Hit {
    pub distance: f32,
    pub normal: Vec3,
    pub body: usize,
    pub cell: usize,
}
pub const GROUND: usize = usize::MAX;

pub fn ray_box(o: Vec3, d: Vec3, half: Vec3, far: f32) -> Option<(f32, Vec3)> {
    let mut near = 0.;
    let mut end = far;
    let mut n = Vec3::ZERO;
    for i in 0..3 {
        if d[i].abs() < 1e-7 {
            if o[i].abs() > half[i] {
                return None;
            }
        } else {
            let a = (-half[i] - o[i]) / d[i];
            let b = (half[i] - o[i]) / d[i];
            if a.min(b) > near {
                near = a.min(b);
                n = -Vec3::AXES[i] * d[i].signum();
            }
            end = end.min(a.max(b));
            if near > end {
                return None;
            }
        }
    }
    Some((near, n))
}
#[derive(Clone, Copy)]
pub struct Tool {
    pub power: f32,
    pub radius: f32,
    pub length: f32,
    pub max: usize,
    pub impulse: f32,
}
pub struct Collider {
    pub center: Vec3,
    pub half: Vec3,
    pub added: bool,
}
pub struct Body {
    pub grid: Grid,
    pub alive: usize,
    pub com: Vec3,
    pub mass: f32,
    pub inertia: Mat3,
    pub vel: Vec3,
    pub spin: Vec3,
    pub sleeping: bool,
    pub quiet: f32,
    pub damage: Vec<u8>,
    pub tint: Vec<u8>,
    pub revision: u64,
    pub chunk_revisions: FxHashMap<IVec3, u64>,
    pub points: Vec<Vec3>,
    pub boxes: Vec<Collider>,
    box_slots: Vec<usize>,
    pub fuse: f32,
    pub strike: f32,
    pub fracture_cooldown: f32,
    pub last_energy: f32,
    pub last_crush: Option<u64>,
    pub support_force: f32,
    pub check: f32,
    integrity_delay: f32,
    removed: Option<(IVec3, IVec3)>,
    local_bounds: (Vec3, Vec3),
    pub prev_origin: Vec3,
    pub prev_rot: Quat,
    pub bounds: (Vec3, Vec3),
    pub design: Vec<Vec3>,
    pub material: usize,
}
impl Body {
    pub fn new(mut grid: Grid, pal: &Palette) -> Self {
        grid.rot = grid.rot.normalize();
        let n = grid.cells.len();
        let mut b = Self {
            prev_origin: grid.origin,
            prev_rot: grid.rot,
            grid,
            alive: 0,
            com: Vec3::ZERO,
            mass: 0.,
            inertia: Mat3::ZERO,
            vel: Vec3::ZERO,
            spin: Vec3::ZERO,
            sleeping: true,
            quiet: 0.,
            damage: vec![0; n],
            tint: vec![0; n],
            revision: 1,
            chunk_revisions: Default::default(),
            points: Vec::new(),
            boxes: Vec::new(),
            box_slots: Vec::new(),
            fuse: f32::INFINITY,
            strike: 0.,
            fracture_cooldown: 0.,
            last_energy: 0.,
            last_crush: None,
            support_force: 0.,
            check: f32::INFINITY,
            integrity_delay: f32::INFINITY,
            removed: None,
            bounds: Default::default(),
            local_bounds: Default::default(),
            design: vec![],
            material: 0,
        };
        b.rebuild(pal);
        b
    }
    pub fn world(&self, p: Vec3) -> Vec3 {
        self.grid.origin + self.grid.rot * p
    }
    pub fn local(&self, p: Vec3) -> Vec3 {
        self.grid.rot.conjugate() * (p - self.grid.origin)
    }
    pub fn center(&self) -> Vec3 {
        self.world(self.com)
    }
    pub fn cell(&self, i: usize) -> IVec3 {
        let n = self.grid.size;
        let i = i as i32;
        ivec3(i % n.x, i / (n.x * n.z), i / n.x % n.z)
    }
    pub fn index(&self, c: IVec3) -> Option<usize> {
        let n = self.grid.size;
        if c.cmplt(IVec3::ZERO).any() || c.cmpge(n).any() {
            None
        } else {
            Some(((c.y * n.z + c.z) * n.x + c.x) as usize)
        }
    }
    pub fn at(&self, p: Vec3) -> Option<usize> {
        self.index((self.local(p) / self.grid.step).floor().as_ivec3())
            .filter(|i| self.grid.cells[*i] != 0)
    }
    pub fn get(&self, c: IVec3) -> u8 {
        self.index(c).map_or(0, |i| self.grid.cells[i])
    }
    pub fn mid(&self, i: usize) -> Vec3 {
        (self.cell(i).as_vec3() + 0.5) * self.grid.step
    }
    pub fn pos(&self, i: usize) -> Vec3 {
        self.world(self.mid(i))
    }
    pub fn near(&self, p: Vec3, r: f32) -> bool {
        let (c, h) = self.bounds;
        self.alive != 0 && ((p - c).abs() - h).max_element() <= r
    }
    pub fn update_bounds(&mut self) {
        let (center, half) = self.local_bounds;
        self.bounds = (
            self.world(center),
            Mat3::from_quat(self.grid.rot).abs() * half,
        );
    }
    pub fn region(&self, local: Vec3, extent: Vec3, mut f: impl FnMut(usize)) {
        let a = ((local - extent) / self.grid.step)
            .floor()
            .as_ivec3()
            .max(IVec3::ZERO);
        let b = ((local + extent) / self.grid.step)
            .floor()
            .as_ivec3()
            .min(self.grid.size - 1);
        for y in a.y..=b.y {
            for z in a.z..=b.z {
                for x in a.x..=b.x {
                    let i = self.index(ivec3(x, y, z)).unwrap();
                    if self.grid.cells[i] != 0 {
                        f(i)
                    }
                }
            }
        }
    }
    pub fn ray(&self, o: Vec3, d: Vec3, far: f32) -> Option<Hit> {
        let (center, half) = self.bounds;
        ray_box(o - center, d, half, far)?;
        let s = self.grid.step;
        let local = self.local(o);
        let dir = self.grid.rot.conjugate() * d;
        let h = self.grid.size.as_vec3() * s * 0.5;
        let (mut t, mut normal) = ray_box(local - h, dir, h, far)?;
        let mut cell = ((local + dir * (t + 0.00005)) / s).floor().as_ivec3();
        let step = dir.signum().as_ivec3();
        let mut next = Vec3::splat(f32::INFINITY);
        let mut delta = next;
        for a in 0..3 {
            if dir[a].abs() > 1e-7 {
                next[a] = ((cell[a] + i32::from(step[a] > 0)) as f32 * s - local[a]) / dir[a];
                delta[a] = s / dir[a].abs();
            }
        }
        while t <= far {
            let i = self.index(cell)?;
            if self.grid.cells[i] != 0 {
                if normal == Vec3::ZERO {
                    normal = -dir
                }
                return Some(Hit {
                    distance: t.max(0.),
                    normal: self.grid.rot * normal,
                    body: self.grid.id,
                    cell: i,
                });
            }
            let a = next.min_position();
            t = next[a];
            next[a] += delta[a];
            cell[a] += step[a];
            normal = -Vec3::AXES[a] * step[a] as f32;
        }
        None
    }
    pub fn mark(&mut self, i: usize) {
        self.revision += 1;
        let c = self.cell(i);
        self.chunk_revisions.insert(c / 16, self.revision);
        for d in DIRS {
            if self.index(c + d).is_some() {
                self.chunk_revisions.insert((c + d) / 16, self.revision);
            }
        }
    }
    fn damage_cell(&mut self, i: usize, damage: u8) {
        let end = damage.min(254);
        if end <= self.damage[i] {
            return;
        }
        let c = self.cell(i);
        if self.grid.loads
            && DIRS.into_iter().any(|d| {
                let p = c + d;
                p / 4 != c / 4
                    && self
                        .index(p)
                        .is_some_and(|j| self.grid.cells[j] != 0 && self.damage[j] < end)
            })
        {
            self.integrity_delay = self.integrity_delay.min(0.08);
        }
        self.damage[i] = end;
    }
    pub fn remove(&mut self, i: usize) {
        if self.grid.cells[i] != 0 {
            self.mark(i);
            let p = self.cell(i);
            let (lo, hi) = self.removed.get_or_insert((p, p));
            *lo = lo.min(p);
            *hi = hi.max(p);
            self.grid.cells[i] = 0;
            self.tint[i] = 0;
            self.damage[i] = 0;
            self.alive -= 1;
        }
    }
    // Match the authored static collider partition. Faces within each
    // 8-cell chunk grow in X, Z, then Y, including across material seams.
    fn rebuild_boxes(&mut self) {
        self.boxes.clear();
        let scale = self.grid.step * 0.5;
        let dims = (self.grid.size + 7) / 8;
        let mut used = [false; 512];
        let initial = self.box_slots.is_empty();
        for cy in 0..dims.y {
            for cz in 0..dims.z {
                for cx in 0..dims.x {
                    let chunk = ((cy * dims.z + cz) * dims.x + cx) as usize;
                    let start = self.boxes.len();
                    let base = ivec3(cx, cy, cz) * 8;
                    let end = (self.grid.size - base).min(IVec3::splat(8));
                    used.fill(false);
                    let index = |x: i32, y: i32, z: i32| ((y * 8 + z) * 8 + x) as usize;
                    for y in 0..end.y {
                        for z in 0..end.z {
                            for x in 0..end.x {
                                let open = |x, y, z| {
                                    !used[index(x, y, z)] && self.get(base + ivec3(x, y, z)) != 0
                                };
                                if !open(x, y, z) {
                                    continue;
                                }
                                let mut xe = x + 1;
                                while xe < end.x && open(xe, y, z) {
                                    xe += 1;
                                }
                                let mut ze = z + 1;
                                while ze < end.z && (x..xe).all(|u| open(u, y, ze)) {
                                    ze += 1;
                                }
                                let mut ye = y + 1;
                                while ye < end.y && (z..ze).all(|w| (x..xe).all(|u| open(u, ye, w)))
                                {
                                    ye += 1;
                                }
                                for v in y..ye {
                                    for w in z..ze {
                                        used[index(x, v, w)..index(xe, v, w)].fill(true);
                                    }
                                }
                                let lo = base + ivec3(x, y, z);
                                let hi = base + ivec3(xe, ye, ze);
                                let added =
                                    !initial && self.boxes.len() - start >= self.box_slots[chunk];
                                self.boxes.push(Collider {
                                    center: (lo + hi).as_vec3() * scale,
                                    half: (hi - lo).as_vec3() * scale,
                                    added,
                                });
                            }
                        }
                    }
                    if initial {
                        self.box_slots.push(self.boxes.len() - start);
                    }
                }
            }
        }
    }
    pub fn rebuild(&mut self, pal: &Palette) {
        self.alive = 0;
        self.mass = 0.;
        self.com = Vec3::ZERO;
        self.points.clear();
        if self.grid.fixed {
            self.rebuild_boxes();
        }
        let dims = self.grid.size + 1;
        let mut masks = if self.grid.fixed {
            Vec::new()
        } else {
            vec![0u8; dims.element_product() as usize]
        };
        let s = self.grid.step;
        let mut lo = self.grid.size;
        let mut hi = IVec3::ZERO;
        let mut types = [0usize; 12];
        let mut moment = Mat3::ZERO;
        for (i, &c) in self.grid.cells.iter().enumerate() {
            if c == 0 {
                continue;
            }
            self.alive += 1;
            let kind = pal[c as usize][0] as usize;
            // The material fallback samples up to roughly 512 cells
            // in storage order, including the empty space between solids.
            if i.is_multiple_of((self.grid.cells.len() / 512).max(1)) {
                types[kind] += 1;
            }
            let m = DENSITY[kind] * s.powi(3);
            self.mass += m;
            let p = self.mid(i);
            self.com += p * m;
            if !self.grid.fixed {
                moment += tensor(p, m) + Mat3::IDENTITY * (s * s * m / 6.);
                let cell = self.cell(i);
                lo = lo.min(cell);
                hi = hi.max(cell + 1);
                let mut open = 0u8;
                for (j, d) in DIRS.iter().enumerate() {
                    if self.get(cell + *d) == 0 {
                        open |= 1 << j
                    }
                }
                if open != 0 {
                    for k in 0..8 {
                        let mask = (1 << (k & 1)) | (4 << ((k >> 1) & 1)) | (16 << ((k >> 2) & 1));
                        if open & mask == 0 {
                            continue;
                        }
                        let corner = cell + IVec3::ONE - ivec3(k & 1, (k >> 1) & 1, (k >> 2) & 1);
                        let at = (corner.z * dims.y + corner.y) * dims.x + corner.x;
                        masks[at as usize] |= open & mask;
                    }
                }
            }
        }
        self.material = (1..12).rev().max_by_key(|&i| types[i]).unwrap();
        self.com /= self.mass.max(0.001);
        if !self.grid.fixed && self.alive > 0 {
            let m = moment - tensor(self.com, self.mass);
            if m.determinant() > 1e-12 {
                self.inertia = m.inverse()
            } else {
                self.inertia = Mat3::IDENTITY / (self.mass * s * s).max(0.0001)
            }
            // Keep corners first, then edges, then flat faces. Blast impulses
            // and collision patches both sample this ordered surface.
            let mut classes: [Vec<i32>; 3] = Default::default();
            for (i, mask) in masks.into_iter().enumerate() {
                if mask != 0 {
                    classes[mask.count_ones().min(3) as usize - 1].push(i as i32);
                }
            }
            for class in classes.iter().rev() {
                let count = class.len().min(960 - self.points.len());
                for j in 0..count {
                    let i = class[j * class.len() / count];
                    self.points.push(
                        ivec3(i % dims.x, i / dims.x % dims.y, i / (dims.x * dims.y)).as_vec3() * s,
                    );
                }
            }
        }
        if self.grid.fixed || self.alive == 0 {
            lo = IVec3::ZERO;
            hi = self.grid.size;
        }
        self.local_bounds = (
            (hi + lo).as_vec3() * (s * 0.5),
            (hi - lo).as_vec3() * (s * 0.5),
        );
        self.update_bounds();
    }
    pub fn inv_inertia(&self) -> Mat3 {
        let r = Mat3::from_quat(self.grid.rot);
        r * self.inertia * r.transpose()
    }
    pub fn impulse(&mut self, p: Vec3, j: Vec3) {
        if self.grid.fixed || self.alive == 0 {
            return;
        }
        self.sleeping = false;
        self.vel += j / self.mass.max(0.001);
        self.spin += self.inv_inertia() * (p - self.center()).cross(j);
    }
}
fn tensor(p: Vec3, m: f32) -> Mat3 {
    (Mat3::IDENTITY * p.length_squared() - Mat3::from_cols(p * p.x, p * p.y, p * p.z)) * m
}

pub struct Fire {
    pub age: f32,
    pub spread: f32,
    pub id: usize,
    pub cell: usize,
    pub life: f32,
    pub next: f32,
}
#[derive(Clone, Copy, PartialEq)]
pub enum Kind {
    Flash,
    Chip,
    Smoke,
    Flame,
    Spark,
    Dust,
    Light,
    Scorch,
}
#[derive(Clone, Copy)]
enum BreakSource {
    Shatter,
    Stress,
    Island,
    Pressure {
        dir: Vec3,
        velocity: Vec3,
    },
    Fracture {
        origin: Vec3,
        speed: f32,
    },
    Round {
        dir: Vec3,
        speed: f32,
    },
    Explosion {
        center: Vec3,
        radius: f32,
        speed: f32,
    },
}
pub struct Particle {
    pub alpha: f32,
    pub drag: f32,
    pub growth: f32,
    pub lift: f32,
    pub rotation: Vec3,
    pub spin: Vec3,
    pub kind: Kind,
    pub pos: Vec3,
    pub vel: Vec3,
    pub color: Vec3,
    pub size: f32,
    pub age: f32,
    pub life: f32,
}
impl Particle {
    fn step_chip(&mut self, dt: f32, terrain: &[&Body]) {
        let drag = (-0.25 * dt).exp();
        self.vel *= vec3(drag, 1., drag);
        self.vel.y -= 9.81 * dt;
        let travel = self.vel * dt;
        let mut next = self.pos + travel;
        let mut supported = false;
        // Fast chips sweep the segment. Slow chips need only the bottom
        // point and fall back to the previous coordinate along each axis.
        if travel.length_squared() > 0.0144 {
            let dir = travel.normalize();
            if let Some(hit) =
                World::trace(terrain.iter().copied(), self.pos, dir, travel.length(), 0)
                && hit.body != GROUND
            {
                next = self.pos + dir * (hit.distance - 0.002).max(0.) + hit.normal * 0.003;
                let vn = self.vel.dot(hit.normal);
                if vn < 0. {
                    self.vel -= 1.3 * vn * hit.normal;
                    self.vel *= vec3(0.6, if hit.normal.y > 0. { 0.6 } else { 1. }, 0.6);
                }
                supported = hit.normal.y > 0.5;
            }
        }
        let half = self.size * 0.5;
        let blocked =
            |at: Vec3| at.y < half || terrain.iter().any(|b| b.at(at - Vec3::Y * half).is_some());
        if next.y < half {
            next.y = half;
            if self.vel.y < 0. {
                self.vel *= vec3(0.62, -0.28, 0.62);
                self.spin *= 0.5;
            }
            supported = true;
        } else if blocked(next) {
            if !blocked(next.with_y(self.pos.y)) {
                next.y = self.pos.y;
                if self.vel.y < 0. {
                    self.vel.x *= 0.6;
                    self.vel.z *= 0.6;
                    supported = true;
                }
                self.vel.y *= -0.25;
            } else if !blocked(next.with_x(self.pos.x)) {
                next.x = self.pos.x;
                self.vel.x *= -0.3;
            } else if !blocked(next.with_z(self.pos.z)) {
                next.z = self.pos.z;
                self.vel.z *= -0.3;
            } else {
                next = self.pos;
                self.vel *= vec3(-0.3, 0.2, -0.3);
                self.vel.y = self.vel.y.abs();
                supported = true;
            }
            self.spin *= 0.6;
        }
        self.pos = next;
        self.rotation += self.spin * dt;
        if supported && self.vel.length_squared() < 0.18 {
            self.vel = Vec3::ZERO;
            self.spin = Vec3::ZERO;
            let q = std::f32::consts::FRAC_PI_2;
            self.rotation.x = (self.rotation.x / q).round() * q;
            self.rotation.z = (self.rotation.z / q).round() * q;
        }
    }
}

pub struct World {
    dust_left: usize,
    pub fire_clock: f32,
    pub bodies: Vec<Body>,
    pub palette: Palette,
    pub rng: Random,
    pub particles: Vec<Particle>,
    pub fires: Vec<Fire>,
    pub sounds: Vec<(&'static str, f32)>,
    pub listener: Vec3,
    glass_delay: f32,
    crash_delay: f32,
    pub pending: Vec<(Vec3, Blast)>,
    pub next_id: usize,
    pub warm: physics::WarmCache,
}
impl World {
    pub fn sound(&mut self, key: &'static str) {
        self.sounds.push((key, 1.));
    }
    pub fn impact_sound(&mut self, point: Vec3, energy: f32) {
        if self.crash_delay > 0. || energy < 9000. {
            return;
        }
        let level = (energy / 1e6).cbrt() * (1. - self.listener.distance(point) / 90.).max(0.);
        if level < 0.06 {
            return;
        }
        self.crash_delay = 0.07;
        // Volta preloads immutable clips. Select the nearest envelope and
        // filter sweep, then apply the exact gain for the listener.
        const CRASH: [&str; 10] = [
            "crash-10", "crash-20", "crash-30", "crash-40", "crash-50", "crash-60", "crash-70",
            "crash-80", "crash-90", "crash",
        ];
        const CRUMBLE: [&str; 8] = [
            "crumble-30",
            "crumble-40",
            "crumble-50",
            "crumble-60",
            "crumble-70",
            "crumble-80",
            "crumble-90",
            "crumble",
        ];
        let gain = level.min(1.);
        let band = (gain * 10.).round() as usize;
        self.sounds
            .push((CRASH[band - 1], (0.18 + gain * 0.5) / 0.68));
        if level > 0.25 {
            self.sounds
                .push((CRUMBLE[band - 3], (0.12 + gain * 0.25) / 0.37));
        }
    }
    pub fn new(level: &mut level::Level, seed: u64) -> Self {
        let palette = std::mem::take(&mut level.palette);
        let bodies: Vec<_> = level
            .grids
            .drain(..)
            .map(|g| Body::new(g, &palette))
            .collect();
        let next_id = bodies.iter().map(|b| b.grid.id).max().unwrap_or(0) + 1;
        let mut world = Self {
            dust_left: 0,
            fire_clock: 0.,
            bodies,
            palette,
            rng: Random::new(seed),
            particles: vec![],
            fires: vec![],
            sounds: vec![],
            listener: Vec3::ZERO,
            glass_delay: 0.,
            crash_delay: 0.,
            pending: vec![],
            next_id,
            warm: Default::default(),
        };
        for i in 0..world.bodies.len() {
            if world.bodies[i].grid.loads {
                world.bodies[i].design = world.integrity(i, true).0
            }
        }
        world
    }
    pub fn find(&self, id: usize) -> Option<usize> {
        self.bodies
            .iter()
            .position(|b| b.grid.id == id && b.alive > 0)
    }
    pub fn ray(&self, o: Vec3, d: Vec3, far: f32, skip: usize) -> Option<Hit> {
        Self::trace(self.bodies.iter(), o, d, far, skip)
    }
    pub fn trace<'a>(
        bodies: impl Iterator<Item = &'a Body>,
        o: Vec3,
        d: Vec3,
        mut far: f32,
        skip: usize,
    ) -> Option<Hit> {
        let mut hit = None;
        if d.y < 0. && o.y >= 0. && -o.y / d.y <= far {
            far = -o.y / d.y;
            hit = Some(Hit {
                distance: far,
                normal: Vec3::Y,
                body: GROUND,
                cell: 0,
            });
        }
        for b in bodies {
            if b.grid.id == skip || b.alive == 0 {
                continue;
            }
            if let Some(h) = b.ray(o, d, far) {
                far = h.distance;
                hit = Some(h);
            }
        }
        hit
    }
    pub fn floor(&self, p: Vec3) -> f32 {
        self.ray(p, -Vec3::Y, p.y, 0)
            .filter(|h| h.normal.y >= 0.6428)
            .map_or(0., |h| p.y - h.distance)
    }
    pub fn particle(
        &mut self,
        kind: Kind,
        pos: Vec3,
        vel: Vec3,
        color: Vec3,
        size: f32,
        life: f32,
    ) {
        if self.particles.len() < 7400 {
            self.particles
                .push(Particle::new(kind, pos, vel, color, size, life));
        }
    }
    pub fn break_cells(
        &mut self,
        bi: usize,
        victims: Vec<usize>,
        origin: Vec3,
        speed: f32,
        budget: usize,
    ) {
        self.fracture_cells(bi, victims, BreakSource::Fracture { origin, speed }, budget);
    }
    pub(crate) fn shatter_body(&mut self, bi: usize, cells: Vec<usize>) {
        self.fracture_cells(bi, cells, BreakSource::Shatter, 400);
    }
    fn fracture_cells(
        &mut self,
        bi: usize,
        mut victims: Vec<usize>,
        source: BreakSource,
        budget: usize,
    ) -> usize {
        if victims.is_empty() {
            return 0;
        }
        let b = &mut self.bodies[bi];
        let mut glass = Vec::new();
        for &i in &victims {
            if self.palette[b.grid.cells[i] as usize][0] == 1 {
                glass.push(i)
            }
        }
        // The round leaves holes first. Each newly separated pane touching
        // those holes then has its own bounded flood, even across a frame.
        let direct = victims.len();
        let mut shards = FxHashSet::default();
        if !glass.is_empty()
            && !matches!(
                source,
                BreakSource::Island | BreakSource::Stress | BreakSource::Shatter
            )
        {
            let point = b.pos(glass[0]);
            let count = glass.len();
            let mut seen: FxHashSet<_> = glass.iter().copied().collect();
            let mut stack = vec![];
            for removed in glass {
                for dir in [
                    -IVec3::X,
                    IVec3::X,
                    -IVec3::Z,
                    IVec3::Z,
                    -IVec3::Y,
                    IVec3::Y,
                ] {
                    let Some(start) = b.index(b.cell(removed) + dir) else {
                        continue;
                    };
                    if self.palette[b.grid.cells[start] as usize][0] != 1 || !seen.insert(start) {
                        continue;
                    }
                    stack.clear();
                    stack.push(start);
                    let first = victims.len();
                    let end = first + 700;
                    while victims.len() < end {
                        let Some(i) = stack.pop() else { break };
                        victims.push(i);
                        for side in [
                            -IVec3::X,
                            IVec3::X,
                            -IVec3::Z,
                            IVec3::Z,
                            -IVec3::Y,
                            IVec3::Y,
                        ] {
                            if let Some(j) = b.index(b.cell(i) + side)
                                && self.palette[b.grid.cells[j] as usize][0] == 1
                                && seen.insert(j)
                            {
                                stack.push(j)
                            }
                        }
                    }
                    // Each connected pane has its own sampling interval.
                    let every = ((victims.len() - first) / 40).max(1);
                    shards.extend((first..victims.len()).step_by(every));
                }
            }
            if self.glass_delay <= 0. {
                let count = (victims.len() - direct).max(count);
                let level = (0.25 + count as f32 * 0.08).min(1.)
                    * (1. - point.distance(self.listener) / 70.).max(0.15);
                const GLASS: [&str; 4] = ["glass-25", "glass-50", "glass-75", "glass"];
                let band = (level * 4.).round().max(1.) as usize;
                self.sounds
                    .push((GLASS[band - 1], (0.08 + level.max(0.1) * 0.16) / 0.24));
                self.glass_delay = 0.045;
            }
        }
        let mut left = budget;
        for (k, i) in victims.into_iter().enumerate() {
            if b.grid.cells[i] == 0 {
                continue;
            }
            let pane = k >= direct;
            let r = &mut self.rng;
            let emit = if pane {
                shards.contains(&k)
            } else {
                left > 0
                    && match source {
                        BreakSource::Island
                        | BreakSource::Stress
                        | BreakSource::Round { .. }
                        | BreakSource::Pressure { .. } => true,
                        BreakSource::Explosion { .. } => {
                            direct < 20 || r.unit() < 45. / direct as f32
                        }
                        BreakSource::Shatter | BreakSource::Fracture { .. } => {
                            k.is_multiple_of((direct / budget.max(1)).max(1))
                        }
                    }
            };
            if emit && self.particles.len() < 7400 {
                let pal = self.palette[b.grid.cells[i] as usize];
                let color = rgb(pal) * (1. - 0.86 * b.tint[i] as f32 / 255.);
                let p = b.pos(i);
                let base = b.vel + b.spin.cross(p - b.center());
                let (vel, scale, pieces) = if pane {
                    let nudge = if let BreakSource::Round { dir, .. }
                    | BreakSource::Pressure { dir, .. } = source
                    {
                        dir * vec3(r.range(1.5, 3.5), r.range(1.5, 3.5), r.range(1.5, 3.5))
                    } else {
                        Vec3::ZERO
                    };
                    (
                        nudge + vec3(r.range(-0.6, 0.6), 0., r.range(-0.6, 0.6)),
                        0.9,
                        2,
                    )
                } else {
                    left -= 1;
                    match source {
                        BreakSource::Island => (Vec3::ZERO, 1., 1),
                        BreakSource::Shatter => (
                            vec3(r.range(-1., 1.), r.range(0., 2.), r.range(-1., 1.)),
                            1.6,
                            1,
                        ),
                        BreakSource::Stress => (
                            vec3(r.range(-0.6, 0.6), -0.6 - r.unit(), r.range(-0.6, 0.6)),
                            0.85,
                            2,
                        ),
                        BreakSource::Pressure { velocity, .. } => {
                            (velocity, 1., if pal[0] == 1 { 2 } else { 1 })
                        }
                        BreakSource::Round { dir, speed } => (
                            -dir * speed
                                + vec3(r.range(-1.5, 1.5), r.range(1., 3.5), r.range(-1.5, 1.5)),
                            0.8,
                            1,
                        ),
                        BreakSource::Explosion {
                            center,
                            radius,
                            speed,
                        } => {
                            let delta = p - center;
                            let falloff = (1. - delta.length() / (radius * 2.2)).max(0.);
                            let speed = speed * falloff * r.range(0.6, 1.4);
                            ((delta.normalize_or_zero() + Vec3::Y * 0.45) * speed, 1., 2)
                        }
                        BreakSource::Fracture { origin, speed } => (
                            (p - origin).normalize_or_zero() * speed * r.unit()
                                + vec3(r.range(-1., 1.), r.range(0., 2.), r.range(-1., 1.)),
                            1.,
                            1,
                        ),
                    }
                };
                let size = b.grid.step * if pal[0] == 1 { 0.28 } else { 0.42 };
                for _ in 0..pieces {
                    let side = (size * scale * r.range(0.55, 1.15)).max(0.025);
                    let mut jitter = || vec3(r.unit(), r.unit(), r.unit()) - 0.5;
                    self.particles.push(Particle {
                        kind: Kind::Chip,
                        pos: p + jitter() * b.grid.step * 0.6,
                        vel: base + vel + jitter() * 1.6,
                        rotation: (jitter() + 0.5) * (628. / 100.),
                        alpha: 1.,
                        growth: 0.,
                        lift: 0.,
                        drag: 0.,
                        spin: jitter() * 14.,
                        color,
                        size: side,
                        age: 0.,
                        life: r.range(7.2, 14.2),
                    });
                }
            }
            if !pane {
                let pal = self.palette[b.grid.cells[i] as usize];
                match source {
                    BreakSource::Round { dir, .. }
                        if HARD[pal[0] as usize] > 0.7 && r.chance(0.5) =>
                    {
                        for _ in 0..3 {
                            let vel = -dir * 4.
                                + vec3(r.range(-2., 2.), r.range(0., 3.), r.range(-2., 2.));
                            self.particles.push(Particle::spark(r, b.pos(i), vel));
                        }
                    }
                    BreakSource::Stress if r.chance(0.35) => {
                        let c = vec3(0.35, 0.33, 0.31) + rgb(pal) * 0.45;
                        let size = r.range(0.9, 1.7);
                        self.particles
                            .push(Particle::dust(r, b.pos(i), size, c, 0.5));
                    }
                    BreakSource::Explosion { radius, .. }
                        if self.dust_left > 0 && r.chance(0.08) =>
                    {
                        let c = vec3(0.35, 0.33, 0.31) + rgb(pal) * 0.45;
                        self.particles.push(Particle::dust(
                            r,
                            b.pos(i),
                            0.8 + radius * 0.7,
                            c,
                            0.5,
                        ));
                        self.dust_left -= 1;
                    }
                    _ => {}
                }
            }
            b.remove(i);
        }
        b.check = 0.;
        if b.grid.explosive.is_some() {
            b.fuse = b.fuse.min(self.rng.range(0.05, 0.35))
        }
        budget - left
    }
    pub fn bore(&mut self, id: usize, p: Vec3, d: Vec3, t: Tool) -> bool {
        self.bore_count(id, p, d, t) > 0
    }
    pub fn bore_count(&mut self, id: usize, p: Vec3, d: Vec3, t: Tool) -> usize {
        let Some(bi) = self.find(id) else { return 0 };
        let b = &mut self.bodies[bi];
        let s = b.grid.step;
        let dir = (b.grid.rot.conjugate() * d).normalize_or_zero();
        let start = b.local(p) - dir * s * 0.5;
        let length = t.length + 0.5 * s;
        let half = dir * (length * 0.5);
        let rr = t.radius + s * 0.42;
        let mut hits = vec![];
        b.region(start + half, half.abs() + t.radius + s, |i| {
            let v = b.mid(i) - start;
            let a = v.dot(dir);
            let r = (v - dir * a.clamp(0., length)).length();
            if r <= rr && a >= -s * 0.5 && a <= length + s * 0.5 {
                hits.push((a, r / rr, i))
            }
        });
        hits.sort_unstable_by(|a, b| a.partial_cmp(b).unwrap());
        if !hits.is_empty() && b.grid.explosive.is_some() {
            b.fuse = b.fuse.min(self.rng.range(0.12, 0.42))
        }
        let first = hits.first().map(|x| x.2);
        let ram = t.radius > 1.;
        let mut energy = if ram { t.max as f32 } else { t.power * 1.6 };
        let mut stop = f32::INFINITY;
        let mut victims = vec![];
        for (a, edge, i) in hits {
            if a > stop + s * 0.6 {
                break;
            }
            let h = HARD[self.palette[b.grid.cells[i] as usize][0] as usize];
            if h < t.power * (1. - edge * 0.35) && energy > 0. && victims.len() < t.max {
                victims.push(i);
                energy -= h * 0.45 + 0.04;
            } else {
                let chip = if ram { 0.5 } else { 0.24 };
                let gain = 255. * chip * (t.power / h).min(1.6).powi(2) * (1. - edge * 0.6);
                let n = b.damage[i] as f32 + gain;
                if n >= 255. && victims.len() < t.max {
                    victims.push(i);
                    energy -= h * 0.4;
                } else {
                    b.damage_cell(i, n as u8);
                    if n > 140. {
                        b.tint[i] = b.tint[i].max((n - 130.).min(120.) as u8);
                    }
                    b.mark(i);
                    b.check = 0.;
                }
                if edge * rr <= s * 0.55 || edge < 0.7 {
                    stop = stop.min(a);
                }
            }
        }
        let broken = victims.len();
        let chips = if ram {
            (t.max / 4).min(40)
        } else if t.max == 30 {
            5
        } else {
            6
        };
        self.fracture_cells(
            bi,
            victims,
            BreakSource::Round {
                dir: d,
                speed: 2. + t.power * 5.,
            },
            chips,
        );
        if let Some(first) = first {
            let pal = self.bodies[bi].grid.cells[first];
            let c = if pal == 0 {
                vec3(0.55, 0.52, 0.47)
            } else {
                vec3(0.35, 0.33, 0.31) + rgb(self.palette[pal as usize]) * 0.45
            };
            self.particles.push(Particle::dust(
                &mut self.rng,
                p - d * 0.08,
                0.25 + t.radius * 1.4 + broken as f32 * 0.02,
                c,
                0.45,
            ));
        }
        self.bodies[bi].impulse(p, d * t.impulse);
        broken
    }
    pub fn impact_cut(
        &mut self,
        bi: usize,
        p: Vec3,
        energy: f32,
        power: f32,
        speed: f32,
        own: bool,
    ) {
        let b = &self.bodies[bi];
        let kind = if b.grid.fixed {
            b.at(p).map_or(b.material, |i| {
                self.palette[b.grid.cells[i] as usize][0] as usize
            })
        } else {
            b.material
        };
        let s = b.grid.step;
        let count = energy / (2e6 * HARD[kind].powi(2) * s.powi(3)).max(60.);
        let reach = (1. - 0.92 * HARD[kind] / power).max(0.).powf(0.6);
        if count < 0.6 || reach <= 0. {
            return;
        }
        let r = (s * ((count / std::f32::consts::PI).sqrt() + 0.3)).min(if count > 2000. {
            3.2
        } else {
            1.8
        }) / reach.max(0.25);
        let (budget, speed, chip, dust) = if own {
            (8, (speed * 0.3).min(6.), 0.4, 1)
        } else {
            (12, (speed * 0.4).min(8.), 0.5, 2)
        };
        self.dust_left = dust;
        let cells = self.cut_sphere(bi, p, r, power, chip, false);
        self.fracture_cells(
            bi,
            cells,
            BreakSource::Explosion {
                center: p,
                radius: r,
                speed,
            },
            budget,
        );
        if self.bodies[bi].grid.loads {
            self.bodies[bi].integrity_delay = self.bodies[bi].integrity_delay.min(0.05);
        }
    }
    fn cut_sphere(
        &mut self,
        bi: usize,
        p: Vec3,
        r: f32,
        power: f32,
        chip: f32,
        burn: bool,
    ) -> Vec<usize> {
        let b = &self.bodies[bi];
        let local = b.local(p);
        let mut remove = vec![];
        let mut scorch = vec![];

        b.region(local, Vec3::splat(r * 1.45), |i| {
            let dist = b.mid(i).distance(local);
            let k = self.palette[b.grid.cells[i] as usize][0] as usize;
            let jitter = 0.78 + 0.44 * hash(i * 31 + b.grid.id * 977);
            let reach = r * jitter * (1. - 0.92 * HARD[k] / power.max(0.04)).max(0.).powf(0.6);
            let gain = 255. * chip * (power / HARD[k]).powi(2) * (1. - dist / (r * jitter)).max(0.);
            if dist <= reach || gain + b.damage[i] as f32 >= 255. {
                remove.push(i)
            } else if dist <= r * 1.45 {
                scorch.push((
                    i,
                    (60. + 175. * (1. - (dist - reach) / (r * 1.45 - reach).max(0.05))) as u8,
                    gain as u8,
                ));
            }
        });
        let b = &mut self.bodies[bi];
        for (i, t, d) in scorch {
            let damage = b.damage[i].saturating_add(d);
            if damage > 120 {
                b.tint[i] = b.tint[i].max((damage - 100).min(150));
            }
            if burn {
                b.tint[i] = b.tint[i].max(t);
            }
            b.damage_cell(i, damage);
            b.mark(i);
        }
        if b.grid.explosive.is_some() && b.near(p, r) {
            b.fuse = b.fuse.min(self.rng.range(0.05, 0.35))
        }

        remove
    }
    pub fn carve(
        &mut self,
        p: Vec3,
        blast: Blast,
        mut budget: usize,
    ) -> (Option<(usize, usize)>, usize) {
        let Blast {
            radius: r, power, ..
        } = blast;
        let mut removed = 0;
        let mut pressure: Option<(usize, usize)> = None;
        for bi in 0..self.bodies.len() {
            let b = &self.bodies[bi];
            if !b.near(p, r * 5.) {
                continue;
            }
            let local = b.local(p);
            let remove = self.cut_sphere(bi, p, r, power, 0.75, true);
            removed += remove.len();
            budget -= self.fracture_cells(
                bi,
                remove,
                BreakSource::Explosion {
                    center: p,
                    radius: r,
                    speed: 7. + r * 3.5,
                },
                budget,
            );
            let b = &self.bodies[bi];
            if b.grid.fixed
                && let Some(i) = b.index((local / b.grid.step).floor().as_ivec3())
                && b.grid.cells[i] == 0
                && pressure
                    .is_none_or(|(j, _)| b.grid.cells.len() < self.bodies[j].grid.cells.len())
            {
                pressure = Some((bi, i));
            }
        }
        (pressure, removed)
    }
    pub fn blast(&mut self, p: Vec3, blast: Blast, full: bool) -> usize {
        let Blast {
            radius: r,
            power,
            impulse,
            ..
        } = blast;
        let budget = if !full {
            14
        } else if blast.power == 1.45 {
            120
        } else {
            240
        };
        self.dust_left = if full { 10 } else { 2 };
        let (pressure, removed) = self.carve(p, blast, budget);
        let blown = pressure.map_or(0, |(bi, i)| self.pressure(bi, i, p, blast));
        self.rip_fragments(p, r, power);
        if impulse > 0. {
            self.blast_impulse(p, r, impulse);
            let reach = 2.2 * r;
            for chip in self.particles.iter_mut().filter(|p| p.kind == Kind::Chip) {
                let delta = chip.pos - p;
                let d = delta.length();
                if d >= 0.0001 && d < reach {
                    chip.vel +=
                        (delta / d + Vec3::Y * 0.6) * ((1. - d / reach) * impulse * (6. + 2. * r));
                }
            }
        }
        if blast.fire > 0. {
            self.ignite(p, r * 1.15, blast.fire);
        }
        if full {
            self.sound("explosion");
            self.explosion_effects(p, r, removed);
        }
        removed + blown
    }
    fn rip_fragments(&mut self, p: Vec3, r: f32, power: f32) {
        let mut remaining = 6;
        for bi in 0..self.bodies.len() {
            let b = &self.bodies[bi];
            if !b.grid.fixed || !b.near(p, 1.6 * r) {
                continue;
            }
            let mut rim = vec![];
            let local = b.local(p);
            b.region(local, Vec3::splat(1.5 * r), |i| {
                let d = b.mid(i).distance(local);
                let k = self.palette[b.grid.cells[i] as usize][0] as usize;
                if d >= r * 0.55
                    && d <= r * 1.5
                    && matches!(k, 4 | 5 | 6 | 9)
                    && HARD[k] <= power * 1.05
                {
                    rim.push(Some(i))
                }
            });
            if rim.len() < 24 {
                continue;
            }
            for _ in 0..remaining.min(1 + rim.len() / 60) {
                let b = &self.bodies[bi];
                let Some(seed) = rim[self.rng.index(rim.len())] else {
                    continue;
                };
                let at = b.cell(seed);
                let reach = (self.rng.range(0.28, 0.58) / b.grid.step).round().max(1.) as i32;
                // Keep the seed distribution unchanged. Once examined, a
                // cluster is consumed even if too small to release.
                let group: Vec<_> = rim
                    .iter_mut()
                    .filter_map(|slot| {
                        slot.take_if(|&mut i| (b.cell(i) - at).abs().max_element() <= reach)
                    })
                    .collect();
                if group.len() < 4 {
                    continue;
                }
                self.bodies[bi].check = 0.;
                let total = self.bodies.len();
                self.split(bi, &group);
                if total < self.bodies.len() {
                    self.bodies[total].check = 0.;
                    remaining -= 1;
                }
            }
            if remaining == 0 {
                break;
            }
        }
    }
    fn blast_impulse(&mut self, p: Vec3, r: f32, impulse: f32) {
        let reach = r * 2.4;
        let cover: Vec<_> = self
            .bodies
            .iter()
            .enumerate()
            .filter_map(|(i, b)| (b.grid.fixed && b.near(p, reach)).then_some(i))
            .collect();
        for bi in 0..self.bodies.len() {
            let b = &self.bodies[bi];
            if b.grid.fixed || !b.near(p, reach) || b.points.is_empty() {
                continue;
            }
            let stride = (b.points.len() / 48).max(1);
            let area = 0.5 * b.grid.step.powi(2) * b.points.len() as f32
                / b.points.len().div_ceil(stride) as f32;
            for k in (0..b.points.len()).step_by(stride) {
                let b = &self.bodies[bi];
                let point = b.world(b.points[k]);
                let delta = point - p;
                let d = delta.length();
                if d >= reach {
                    continue;
                }
                let dir = delta.try_normalize().unwrap_or(Vec3::Y);
                if d > 0.01
                    && cover
                        .iter()
                        .any(|&i| self.bodies[i].ray(p, dir, d - 0.01).is_some())
                {
                    continue;
                }
                let push =
                    (dir + Vec3::Y * 0.25) * (impulse * 2600. * area * (1. - d / reach).powi(2));
                self.bodies[bi].impulse(point, push);
            }
            let b = &mut self.bodies[bi];
            b.vel = b.vel.clamp_length_max(34.);
            b.spin = b.spin.clamp_length_max(20.);
        }
    }
    fn pressure(&mut self, bi: usize, start: usize, center: Vec3, blast: Blast) -> usize {
        let b = &self.bodies[bi];
        let step = b.grid.step;
        let mut seen = vec![false; b.grid.cells.len()];
        seen[start] = true;
        let mut queue = vec![(start, 0.)];
        let mut boundary = vec![];
        let mut vent = false;
        let mut head = 0;
        while head < queue.len() {
            let (i, d) = queue[head];
            head += 1;
            for axis in [
                -IVec3::X,
                IVec3::X,
                -IVec3::Z,
                IVec3::Z,
                -IVec3::Y,
                IVec3::Y,
            ] {
                let Some(j) = b.index(b.cell(i) + axis) else {
                    vent |= axis.y >= 0;
                    continue;
                };
                if seen[j] {
                    continue;
                }
                seen[j] = true;
                if b.grid.cells[j] != 0 {
                    boundary.push((j, d + step, axis.as_vec3()))
                } else if queue.len() < 9000 && d + step <= blast.radius * 5. {
                    queue.push((j, d + step))
                }
            }
        }
        let energy = blast.power * 1.2e7;
        let confined =
            energy / (queue.len() as f32 * step.powi(3)).max(1.) * if vent { 0.5 } else { 1. };
        let mut blown = 0;
        for (i, d, dir) in boundary {
            let b = &self.bodies[bi];
            if b.grid.cells[i] == 0 {
                continue;
            }
            let pressure = (energy / (std::f32::consts::TAU * d.powi(3) + 50.))
                .max(confined * (-d / (blast.radius * 2.)).exp());
            let h = HARD[self.palette[b.grid.cells[i] as usize][0] as usize];
            let strength = 6000. + 1.2e6 * h * h;
            if pressure < strength * (0.85 + 0.3 * hash(i * 7 + b.grid.id)) {
                continue;
            }
            // Shatter immediately. Later cells on the same pane may have
            // vanished by the time the wave reaches their boundary entry.
            let speed = (3. + pressure / strength * 2.5).min(22.);
            let r = &mut self.rng;
            let velocity = dir * speed + vec3(r.range(-1., 1.), r.range(0., 2.), r.range(-1., 1.));
            let emit = blown < 220 || r.chance(0.25);
            self.fracture_cells(
                bi,
                vec![i],
                BreakSource::Pressure { dir, velocity },
                usize::from(emit),
            );
            blown += 1;
        }
        if blast.impulse > 0. && confined > 2000. {
            let (fixed, loose) = self.bodies.split_at_mut(bi + 1);
            let b = &fixed[bi];
            for body in loose.iter_mut().filter(|b| !b.grid.fixed && b.alive > 0) {
                let p = body.center();
                if b.index((b.local(p) / step).floor().as_ivec3())
                    .is_some_and(|i| seen[i])
                {
                    let delta = p - center;
                    let push = blast.impulse * confined.min(2e5) * 0.004 * body.mass.cbrt();
                    body.impulse(p, (delta / delta.length().max(0.5) + Vec3::Y * 0.3) * push);
                    body.vel = body.vel.clamp_length_max(30.);
                    body.spin = body.spin.clamp_length_max(15.);
                }
            }
        }
        blown
    }
    // Copy each detached island into its tight local bounds. Preserve the
    // rigid velocity field, including the offset from the parent's centre.
    pub fn split(&mut self, bi: usize, indices: &[usize]) {
        if indices.is_empty() {
            return;
        }
        let b = &self.bodies[bi];
        if indices.len() <= 3
            || self
                .bodies
                .iter()
                .filter(|b| !b.grid.fixed && b.alive > 0)
                .count()
                >= MAX_BODIES
        {
            self.fracture_cells(bi, indices.to_vec(), BreakSource::Island, 24);
            return;
        }
        let mut lo = b.grid.size;
        let mut hi = IVec3::ZERO;
        for &i in indices {
            let c = b.cell(i);
            lo = lo.min(c);
            hi = hi.max(c);
        }
        let size = hi - lo + 1;
        let offset = lo.as_vec3() * b.grid.step;
        let mut grid = Grid {
            surface: Default::default(),
            id: self.next_id,
            size,
            step: b.grid.step,
            origin: b.world(offset),
            rot: b.grid.rot,
            fixed: false,
            anchor: false,
            loads: false,
            strength: 1.,
            explosive: None,
            #[cfg(test)]
            name: String::new(),
            cells: vec![0; size.element_product() as usize],
        };
        self.next_id += 1;
        let mut remap = Vec::with_capacity(indices.len());
        for &i in indices {
            let c = b.cell(i) - lo;
            let j = ((c.y * size.z + c.z) * size.x + c.x) as usize;
            grid.cells[j] = b.grid.cells[i];
            remap.push((i, j));
        }
        let mut child = Body::new(grid, &self.palette);
        child.vel = b.vel + b.spin.cross(child.center() - b.center());
        child.spin = b.spin;
        child.sleeping = false;
        child.strike = b.strike;
        child.fracture_cooldown = b.fracture_cooldown;
        child.last_energy = b.last_energy;
        let b = &mut self.bodies[bi];
        for (i, j) in remap {
            child.tint[j] = b.tint[i];
            child.damage[j] = b.damage[i];
            b.remove(i);
        }
        self.bodies.push(child);
    }
    fn connectivity(&mut self, bi: usize) {
        let b = &self.bodies[bi];
        let mut marked = vec![false; b.grid.cells.len()];
        let mut groups = vec![];
        let s = b.grid.step;
        let supporting: Vec<_> = self
            .bodies
            .iter()
            .filter(|a| {
                a.grid.fixed
                    && a.alive > 0
                    && a.grid.id != b.grid.id
                    && (a.bounds.0.y + a.bounds.1.y - b.grid.origin.y).abs() < s * 0.6
            })
            .collect();
        for (start, &v) in b.grid.cells.iter().enumerate() {
            if marked[start] || v == 0 {
                continue;
            }
            let mut cells = vec![start];
            marked[start] = true;
            let mut head = 0;
            let mut anchor = false;
            while head < cells.len() {
                let i = cells[head];
                head += 1;
                let c = b.cell(i);
                if !anchor && b.grid.fixed && c.y == 0 {
                    let p = b.pos(i) - Vec3::Y * (s * 0.5 + 0.04);
                    anchor =
                        b.grid.anchor || p.y <= 0. || supporting.iter().any(|a| a.at(p).is_some());
                }
                for d in DIRS {
                    if let Some(j) = b.index(c + d)
                        && !marked[j]
                        && b.grid.cells[j] != 0
                    {
                        marked[j] = true;
                        cells.push(j);
                    }
                }
            }
            if !anchor {
                groups.push(cells)
            }
        }
        if !b.grid.fixed {
            groups.sort_unstable_by_key(Vec::len);
            groups.pop();
        }
        let center = b.center();
        let mut released = false;
        for group in groups {
            released |= group.len() > 12;
            self.split(bi, &group);
        }
        if released {
            self.puff(Kind::Dust, center, 12, 2.);
        }
    }
    pub(crate) fn process_edits(&mut self, dt: f32) {
        for bi in 0..self.bodies.len() {
            let b = &mut self.bodies[bi];
            b.check -= dt;
            if b.check > 0. {
                continue;
            }
            b.check = f32::INFINITY;
            let fixed = b.grid.fixed;
            if b.grid.loads && b.alive > 0 {
                b.integrity_delay = b.integrity_delay.min(0.08);
            }
            if self.bodies[bi].alive > 0 {
                self.connectivity(bi)
            }
            let b = &mut self.bodies[bi];
            let old = b.center();
            b.rebuild(&self.palette);
            b.vel += b.spin.cross(b.center() - old);
            let removed = b.removed.take();
            if fixed && let Some((lo, hi)) = removed {
                let c = b.world((lo + hi + 1).as_vec3() * (0.5 * b.grid.step));
                let h = Mat3::from_quat(b.grid.rot).abs()
                    * (hi - lo + 1).as_vec3()
                    * (0.5 * b.grid.step);
                for chip in &mut self.particles {
                    if chip.kind == Kind::Chip
                        && chip.vel == Vec3::ZERO
                        && ((chip.pos - c).abs() - h).max_element() < 0.2
                    {
                        chip.vel.y = -0.001;
                    }
                }
                for (j, a) in self.bodies.iter_mut().enumerate() {
                    if j == bi
                        || a.alive == 0
                        || ((c - a.bounds.0).abs() - h - a.bounds.1).max_element() > 0.24
                    {
                        continue;
                    }
                    if a.grid.fixed {
                        if !a.grid.anchor && (a.grid.origin.y - c.y - h.y).abs() < 0.12 {
                            a.check = a.check.min(dt * 2.)
                        }
                    } else {
                        a.sleeping = false;
                        a.quiet = 0.;
                    }
                }
            }
        }
    }
    // Let connected debris detach immediately. The original schedules a
    // separate load pass 80 ms later, with at most two solves per tick.
    fn process_integrity(&mut self, dt: f32) {
        let mut budget = 2;
        for bi in 0..self.bodies.len() {
            let b = &mut self.bodies[bi];
            b.integrity_delay -= dt;
            if b.integrity_delay > 0. || b.alive == 0 || budget == 0 {
                continue;
            }
            b.integrity_delay = f32::INFINITY;
            budget -= 1;
            let victims = self.integrity(bi, false).1;
            if !victims.is_empty() {
                self.fracture_cells(bi, victims, BreakSource::Stress, usize::MAX);
                self.process_edits(0.);
                self.bodies[bi].integrity_delay = self.bodies[bi]
                    .integrity_delay
                    .min(self.rng.range(0.18, 0.28));
            }
        }
    }
    #[cfg(test)]
    pub fn step(&mut self, dt: f32) {
        self.step_with_actors(dt, &mut []);
    }
    pub fn step_with_actors(&mut self, dt: f32, actors: &mut [combat::Loose]) {
        self.glass_delay -= dt;
        self.crash_delay -= dt;
        for b in &mut self.bodies {
            b.fuse -= dt;
            if b.fuse <= 0.
                && let Some(blast) = b.grid.explosive.take()
            {
                self.pending.push((b.center(), blast));
                b.alive = 0;
                b.check = 0.;
                b.grid.cells.fill(0);
            }
        }
        self.process_edits(dt);
        self.bodies.retain(|b| b.alive > 0);
        self.physics(dt, actors);
        self.process_edits(0.);
        self.update_fire(dt);
        self.process_integrity(dt);
        self.update_particles(dt);
    }
    fn update_particles(&mut self, dt: f32) {
        // Nearby chips share a list of static collision candidates.
        // Rebuild on demand each step so fractured surfaces disappear.
        let mut bins = FxHashMap::<IVec3, Vec<&Body>>::default();
        let mut counts = [0; 5];
        let mut particles = std::mem::take(&mut self.particles);
        particles.retain_mut(|p| {
            p.age += dt;
            if p.age >= p.life {
                return false;
            }
            let (k, cap) = match p.kind {
                Kind::Chip => (0, 4500),
                Kind::Smoke | Kind::Dust => (1, 1800),
                Kind::Spark | Kind::Flame | Kind::Flash => (2, 1100),
                Kind::Light => (3, 4),
                Kind::Scorch => (4, 96),
            };
            counts[k] += 1;
            if counts[k] > cap {
                return false;
            }
            if p.kind == Kind::Flash {
                p.vel.y -= 2. * dt;
                p.pos += p.vel * dt;
                return p.pos.y >= 0.;
            }
            if p.kind == Kind::Chip {
                if p.vel != Vec3::ZERO {
                    if p.vel.length() * dt > 0.9 {
                        let all: Vec<_> = self.bodies.iter().filter(|b| b.grid.fixed).collect();
                        p.step_chip(dt, &all);
                    } else {
                        let bin = (p.pos / 4.).floor().as_ivec3();
                        let nearby = bins.entry(bin).or_insert_with(|| {
                            let center = bin.as_vec3() * 4. + 2.;
                            self.bodies
                                .iter()
                                .filter(|b| b.grid.fixed && b.near(center, 3.5))
                                .collect()
                        });
                        p.step_chip(dt, nearby);
                    }
                }
                return true;
            }
            p.vel *= (-p.drag * dt).exp();
            p.vel.y += p.lift * dt;
            p.size = (p.size + p.growth * dt).max(0.01);
            p.rotation += p.spin * dt;
            p.pos += p.vel * dt;
            true
        });
        self.particles = particles;
    }
}
