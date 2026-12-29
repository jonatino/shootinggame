//! Body-local lattices use the original X, Z, Y storage order. A grid's
//! origin stays at its corner even when edits move its centre of mass.
use crate::*;
use level::{Blast, Grid};
use rustc_hash::{FxHashMap, FxHashSet};
use volta::GameRng;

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
const BURN: [f32; 12] = [0., 0., 1., 0.8, 0., 0., 0., 0., 0., 0., 0.55, 0.];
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
    pub dirty: FxHashSet<IVec3>,
    pub points: Vec<Vec3>,
    pub fuse: f32,
    pub strike: f32,
    pub last_energy: f32,
    pub last_crush: Option<u64>,
    pub support_force: f32,
    pub check: f32,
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
            dirty: Default::default(),
            points: Vec::new(),
            fuse: f32::INFINITY,
            strike: 0.,
            last_energy: 0.,
            last_crush: None,
            support_force: 0.,
            check: f32::INFINITY,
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
        self.dirty.insert(c / 16);
        for d in DIRS {
            if self.index(c + d).is_some() {
                self.dirty.insert((c + d) / 16);
            }
        }
    }
    pub fn remove(&mut self, i: usize) {
        if self.grid.cells[i] != 0 {
            self.mark(i);
            self.grid.cells[i] = 0;
            self.tint[i] = 0;
            self.damage[i] = 0;
            self.alive -= 1;
        }
    }
    pub fn rebuild(&mut self, pal: &Palette) {
        self.alive = 0;
        self.mass = 0.;
        self.com = Vec3::ZERO;
        self.points.clear();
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
            types[kind] += 1;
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
                        let offset = vec3(
                            1. - 2. * (k & 1) as f32,
                            1. - 2. * ((k >> 1) & 1) as f32,
                            1. - 2. * ((k >> 2) & 1) as f32,
                        );
                        self.points.push(p + offset * s * 0.5);
                    }
                }
            }
        }
        self.material = (0..12).max_by_key(|&i| types[i]).unwrap();
        self.com /= self.mass.max(0.001);
        if !self.grid.fixed && self.alive > 0 {
            let m = moment - tensor(self.com, self.mass);
            if m.determinant() > 1e-12 {
                self.inertia = m.inverse()
            } else {
                self.inertia = Mat3::IDENTITY / (self.mass * s * s).max(0.0001)
            }
            let mut corners = FxHashSet::default();
            self.points
                .retain(|p| corners.insert((*p / s).round().as_ivec3()));
            if self.points.len() > 960 {
                let n = self.points.len();
                for i in 0..960 {
                    self.points[i] = self.points[i * n / 960]
                }
                self.points.truncate(960);
                for k in 0..8 {
                    let v = ivec3(k & 1, (k >> 1) & 1, (k >> 2) & 1);
                    let p = lo + (hi - lo) * v;
                    let inside = p - v;
                    if self.get(inside) != 0 {
                        // Include the centres of the feet. A corner on a grid
                        // boundary can round to the empty cell beside a post.
                        let mut foot = (inside.as_vec3() + 0.5) * s;
                        foot.y = p.y as f32 * s;
                        self.points.push(foot)
                    }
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
    Fracture { origin: Vec3, speed: f32 },
    Round { dir: Vec3, speed: f32 },
    Explosion { center: Vec3, radius: f32 },
}
pub struct Particle {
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
    pub bodies: Vec<Body>,
    pub palette: Palette,
    pub rng: GameRng,
    pub visual: GameRng,
    pub particles: Vec<Particle>,
    pub fires: Vec<Fire>,
    pub sounds: Vec<&'static str>,
    pub pending: Vec<(Vec3, Blast)>,
    pub next_id: usize,
    pub warm: FxHashMap<(usize, usize, usize), f32>,
}
impl World {
    pub fn new(level: &mut level::Level, seed: u64) -> Self {
        let palette = std::mem::take(&mut level.palette);
        let bodies: Vec<_> = level
            .grids
            .drain(..)
            .map(|g| Body::new(g, &palette))
            .collect();
        let next_id = bodies.iter().map(|b| b.grid.id).max().unwrap_or(0) + 1;
        let mut world = Self {
            bodies,
            palette,
            rng: GameRng::new(seed, 1),
            visual: GameRng::new(seed, 2),
            particles: vec![],
            fires: vec![],
            sounds: vec![],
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
            self.particles.push(Particle {
                rotation: Vec3::ZERO,
                spin: Vec3::ZERO,
                kind,
                pos,
                vel,
                color,
                size,
                life,
                age: 0.,
            })
        }
    }
    pub fn puff(&mut self, kind: Kind, p: Vec3, n: usize, size: f32) {
        for _ in 0..n {
            let r = &mut self.visual;
            let mut v = vec3(r.range(-1., 1.), r.range(0.2, 1.8), r.range(-1., 1.));
            let (c, t, s) = match kind {
                Kind::Flame => (
                    vec3(1., r.range(0.22, 0.77), 0.055),
                    r.range(0.18, 0.6),
                    0.5,
                ),
                Kind::Spark => {
                    v *= 6.;
                    (vec3(1., 0.72, 0.18), r.range(0.09, 0.36), 0.08)
                }
                Kind::Dust => (vec3(0.53, 0.46, 0.38), r.range(0.7, 2.3), 0.76),
                _ => (Vec3::splat(r.range(0.15, 0.39)), r.range(1.2, 3.2), 0.65),
            };
            let w = r.range(0.5, 1.3) * size * s;
            self.particle(kind, p, v * size.sqrt(), c, w, t);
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
        if !glass.is_empty() {
            self.sounds.push("glass");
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
        }
        let mut left = budget;
        for (k, i) in victims.into_iter().enumerate() {
            if b.grid.cells[i] == 0 {
                continue;
            }
            let pane = k >= direct;
            let r = &mut self.visual;
            let emit = if pane {
                shards.contains(&k)
            } else {
                left > 0
                    && match source {
                        BreakSource::Round { .. } => true,
                        BreakSource::Explosion { .. } => {
                            direct < 20 || r.unit() < 45. / direct as f32
                        }
                        BreakSource::Fracture { .. } => {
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
                    let nudge = if let BreakSource::Round { dir, .. } = source {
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
                        BreakSource::Round { dir, speed } => (
                            -dir * speed
                                + vec3(r.range(-1.5, 1.5), r.range(1., 3.5), r.range(-1.5, 1.5)),
                            0.8,
                            1,
                        ),
                        BreakSource::Explosion { center, radius } => {
                            let delta = p - center;
                            let falloff = (1. - delta.length() / (radius * 2.2)).max(0.);
                            let speed = (7. + radius * 3.5) * falloff * r.range(0.6, 1.4);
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
                    let mut jitter = || vec3(r.unit(), r.unit(), r.unit()) - 0.5;
                    self.particles.push(Particle {
                        kind: Kind::Chip,
                        pos: p + jitter() * b.grid.step * 0.6,
                        vel: base + vel + jitter() * 1.6,
                        rotation: jitter() * std::f32::consts::TAU,
                        spin: jitter() * 14.,
                        color,
                        size: (size * scale * r.range(0.55, 1.15)).max(0.025),
                        age: 0.,
                        life: r.range(7.2, 14.2),
                    });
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
        let Some(bi) = self.find(id) else {
            return false;
        };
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
                    b.damage[i] = n.min(254.) as u8;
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
        let broken = !victims.is_empty();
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
        self.bodies[bi].impulse(p, d * t.impulse);
        broken
    }
    pub fn carve(&mut self, p: Vec3, blast: Blast, mut budget: usize) -> Option<(usize, usize)> {
        let Blast {
            radius: r,
            power,
            fire,
            ..
        } = blast;
        let mut pressure = None;
        for bi in 0..self.bodies.len() {
            let b = &self.bodies[bi];
            if !b.near(p, r * 5.) {
                continue;
            }
            let local = b.local(p);
            let mut remove = vec![];
            let mut scorch = vec![];
            let mut ignite = vec![];
            b.region(local, Vec3::splat(r * 1.45), |i| {
                let dist = b.mid(i).distance(local);
                let k = self.palette[b.grid.cells[i] as usize][0] as usize;
                let jitter = 0.78 + 0.44 * hash(i * 31 + b.grid.id * 977);
                let reach = r * jitter * (1. - 0.92 * HARD[k] / power.max(0.04)).max(0.).powf(0.6);
                let gain = 191.25 * (power / HARD[k]).powi(2) * (1. - dist / (r * jitter)).max(0.);
                if dist <= reach || gain + b.damage[i] as f32 >= 255. {
                    remove.push(i)
                } else if dist <= r * 1.45 {
                    scorch.push((
                        i,
                        (60. + 175. * (1. - (dist - reach) / (r * 1.45 - reach).max(0.05))) as u8,
                        gain as u8,
                    ));
                    if dist <= r * 1.15
                        && BURN[k] > 0.
                        && self.rng.chance(fire * (1. - 0.5 * dist / (r * 1.15)))
                    {
                        ignite.push(i)
                    }
                }
            });
            let b = &mut self.bodies[bi];
            for (i, t, d) in scorch {
                b.tint[i] = b.tint[i].max(t);
                b.damage[i] = b.damage[i].saturating_add(d);
                b.mark(i);
            }
            for i in ignite.into_iter().take(12) {
                if self.fires.len() < 200 {
                    self.fires.push(Fire {
                        id: b.grid.id,
                        cell: i,
                        life: self.rng.range(2., 7.),
                        next: 0.,
                    });
                }
            }
            if b.grid.explosive.is_some() && b.near(p, r) {
                b.fuse = b.fuse.min(self.rng.range(0.05, 0.35))
            }
            budget -= self.fracture_cells(
                bi,
                remove,
                BreakSource::Explosion {
                    center: p,
                    radius: r,
                },
                budget,
            );
            let b = &self.bodies[bi];
            if b.grid.fixed
                && let Some(i) = b.index((local / b.grid.step).floor().as_ivec3())
                && b.grid.cells[i] == 0
            {
                pressure = Some((bi, i));
            }
        }
        pressure
    }
    pub fn blast(&mut self, p: Vec3, blast: Blast, full: bool) {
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
        let pressure = self.carve(p, blast, budget);
        if let Some((bi, i)) = pressure {
            self.pressure(bi, i, blast);
        }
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
        if full {
            self.sounds.push("explosion");
            self.particle(
                Kind::Light,
                p + Vec3::Y * 0.4,
                Vec3::ZERO,
                vec3(255., 176., 96.) / 255.,
                r,
                0.3 + r * 0.04,
            );
            if p.y < r {
                self.particle(
                    Kind::Scorch,
                    p.with_y(0.012),
                    Vec3::ZERO,
                    Vec3::splat(0.05),
                    r * 2.25,
                    90.,
                )
            }
            self.puff(Kind::Smoke, p, 32, r * 1.3);
            self.puff(Kind::Spark, p, 36, r);
            self.puff(Kind::Dust, p, 16, r);
        }
        self.puff(Kind::Flame, p, if full { 25 } else { 2 }, r);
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
                    rim.push(i)
                }
            });
            if rim.len() < 24 {
                continue;
            }
            for _ in 0..remaining.min(1 + rim.len() / 60) {
                let b = &self.bodies[bi];
                let seed = rim[self.rng.index(rim.len())];
                if b.grid.cells[seed] == 0 {
                    continue;
                }
                let at = b.cell(seed);
                let reach = (self.rng.range(0.28, 0.58) / b.grid.step).round().max(1.) as i32;
                let group: Vec<_> = rim
                    .iter()
                    .copied()
                    .filter(|&i| {
                        b.grid.cells[i] != 0 && (b.cell(i) - at).abs().max_element() <= reach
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
        for chip in &mut self.particles {
            if chip.kind != Kind::Chip {
                continue;
            }
            let offset = chip.pos - p;
            let scale = 1. - offset.length() / (r * 2.2);
            if scale > 0. {
                chip.vel +=
                    (offset.normalize_or_zero() + Vec3::Y * 0.6) * scale * impulse * (6. + r * 2.);
            }
        }
    }
    fn pressure(&mut self, bi: usize, start: usize, blast: Blast) {
        let b = &self.bodies[bi];
        let s = b.grid.step;
        let mut seen = vec![false; b.grid.cells.len()];
        seen[start] = true;
        let mut queue = vec![(start, 0.)];
        let mut boundary = vec![];
        let mut vent = false;
        let mut head = 0;
        while head < queue.len() {
            let (i, d) = queue[head];
            head += 1;
            for axis in DIRS {
                let Some(j) = b.index(b.cell(i) + axis) else {
                    vent |= axis.y >= 0;
                    continue;
                };
                if seen[j] {
                    continue;
                }
                seen[j] = true;
                if b.grid.cells[j] != 0 {
                    boundary.push((j, d + s))
                } else if queue.len() < 9000 && d + s <= blast.radius * 5. {
                    queue.push((j, d + s))
                }
            }
        }
        let energy = blast.power * 1.2e7;
        let confined =
            energy / (queue.len() as f32 * s.powi(3)).max(1.) * if vent { 0.5 } else { 1. };
        let mut cut = vec![];
        for (i, d) in boundary {
            let pressure = (energy / (std::f32::consts::TAU * d.powi(3) + 50.))
                .max(confined * (-d / (blast.radius * 2.)).exp());
            let h = HARD[self.palette[b.grid.cells[i] as usize][0] as usize];
            if pressure >= (6000. + 1.2e6 * h * h) * (0.85 + 0.3 * hash(i * 7 + b.grid.id)) {
                cut.push(i)
            }
        }
        self.break_cells(bi, cut, b.pos(start), 10., 80);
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
            self.break_cells(bi, indices.to_vec(), b.pos(indices[0]), 2., 24);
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
            self.sounds.push("crumble");
            self.puff(Kind::Dust, center, 12, 2.);
        }
    }
    fn process_edits(&mut self, dt: f32) {
        for bi in 0..self.bodies.len() {
            let b = &mut self.bodies[bi];
            b.check -= dt;
            if b.check > 0. {
                continue;
            }
            b.check = f32::INFINITY;
            let (c, h) = b.bounds;
            let fixed = b.grid.fixed;
            if b.grid.loads && b.alive > 0 {
                let victims = self.integrity(bi, false).1;
                if !victims.is_empty() {
                    self.break_cells(bi, victims, c, 2., 35);
                    self.bodies[bi].check = self.rng.range(0.18, 0.28);
                }
            }
            if self.bodies[bi].alive > 0 {
                self.connectivity(bi)
            }
            let b = &mut self.bodies[bi];
            let old = b.center();
            b.rebuild(&self.palette);
            b.vel += b.spin.cross(b.center() - old);
            if fixed {
                for (j, a) in self.bodies.iter_mut().enumerate() {
                    if j == bi
                        || a.alive == 0
                        || ((c - a.bounds.0).abs() - h - a.bounds.1).max_element() > 0.14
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
    pub fn step(&mut self, dt: f32) {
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
        self.update_fire(dt);
        self.process_edits(dt);
        self.bodies.retain(|b| b.alive > 0);
        self.physics(dt);
        self.update_particles(dt);
    }
    fn update_fire(&mut self, dt: f32) {
        let mut fires = std::mem::take(&mut self.fires);
        fires.retain_mut(|f| {
            let Some(bi) = self.find(f.id) else {
                return false;
            };
            let b = &mut self.bodies[bi];
            if b.grid.cells[f.cell] == 0 {
                return false;
            }
            f.life -= dt;
            f.next -= dt;
            if f.next <= 0. {
                f.next = 0.15;
                let p = b.pos(f.cell);
                let s = b.grid.step;
                b.tint[f.cell] = b.tint[f.cell].saturating_add(14);
                b.mark(f.cell);
                if b.grid.explosive.is_some() {
                    b.fuse = b.fuse.min(0.4)
                }
                self.puff(Kind::Flame, p, 2, s * 2.);
                self.puff(Kind::Smoke, p, 1, s * 2.);
                if self.rng.chance(0.22) && self.fires.len() + 1 < 200 {
                    let d = if self.rng.chance(0.5) {
                        IVec3::Y
                    } else {
                        DIRS[self.rng.index(6)]
                    };
                    let target = p + d.as_vec3() * s;
                    for b in &self.bodies {
                        if !b.near(target, 0.) {
                            continue;
                        }
                        if let Some(j) = b.at(target)
                            && b.tint[j] < 160
                            && self
                                .rng
                                .chance(BURN[self.palette[b.grid.cells[j] as usize][0] as usize])
                        {
                            self.fires.push(Fire {
                                id: b.grid.id,
                                cell: j,
                                life: self.rng.range(2., 7.),
                                next: 0.,
                            });
                            break;
                        }
                    }
                }
                if f.life <= 0. {
                    self.break_cells(bi, vec![f.cell], p, 1., 2);
                    return false;
                }
            }
            true
        });
        fires.append(&mut self.fires);
        fires.truncate(200);
        self.fires = fires;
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
            if p.kind == Kind::Spark {
                p.vel.y -= 9.81 * dt;
            }
            p.pos += p.vel * dt;
            true
        });
        self.particles = particles;
    }
}
