//! Structural loading on a four-voxel lattice. Each shared face belongs to
//! its lower-index block, so chips on both sides weaken a bond only once.
use crate::{voxel::*, *};
use std::{cmp::Reverse, collections::BinaryHeap};
const B: i32 = 4;
#[derive(Clone)]
struct Block {
    force: f32,
    bond: Vec3,
    dist: usize,
}
#[derive(Copy, Clone)]
struct Edge {
    to: usize,
    offset: IVec3,
    cost: usize,
    slot: usize,
    axis: usize,
}
impl Edge {
    fn weight(&self) -> f32 {
        match self.offset.y {
            -1 => 1.,
            1 => 0.25,
            _ => 0.55,
        }
    }
    fn capacity(&self) -> f32 {
        match self.offset.y {
            -1 => 1.,
            1 => 0.16,
            _ => 0.32,
        }
    }
}
struct Lattice {
    dims: IVec3,
    blocks: Vec<Block>,
}
impl Lattice {
    fn index(&self, c: IVec3) -> usize {
        ((c.y * self.dims.z + c.z) * self.dims.x + c.x) as usize
    }
    fn cell(&self, i: usize) -> IVec3 {
        let i = i as i32;
        let d = self.dims;
        ivec3(i % d.x, i / (d.x * d.z), (i / d.x) % d.z)
    }
    fn neighbours(&self, i: usize) -> impl Iterator<Item = Edge> + use<> {
        let c = self.cell(i);
        let dims = self.dims;
        [
            IVec3::NEG_Y,
            IVec3::Y,
            IVec3::NEG_X,
            IVec3::X,
            IVec3::NEG_Z,
            IVec3::Z,
        ]
        .into_iter()
        .filter_map(move |offset| {
            let p = c + offset;
            if p.min_element() < 0 || p.cmpge(dims).any() {
                return None;
            }
            let to = ((p.y * dims.z + p.z) * dims.x + p.x) as usize;
            Some(Edge {
                to,
                offset,
                cost: match offset.y {
                    1 => 1,
                    -1 => 4,
                    _ => 2,
                },
                slot: i.min(to),
                axis: offset.abs().max_position(),
            })
        })
    }
    fn new(body: &Body, pal: &Palette, world: &World) -> Self {
        let dims = (body.grid.size + B - 1) / B;
        let mut g = Self {
            dims,
            blocks: vec![
                Block {
                    force: 0.,
                    bond: Vec3::ZERO,
                    dist: usize::MAX
                };
                dims.element_product() as usize
            ],
        };
        let step = body.grid.step;
        for (i, &v) in body.grid.cells.iter().enumerate() {
            if v == 0 {
                continue;
            }
            let c = body.cell(i);
            let slot = g.index(c / B);
            let block = &mut g.blocks[slot];
            let k = pal[v as usize][0] as usize;
            block.force += 9.81 * DENSITY[k] * step.powi(3);
            if c.y == 0 && block.dist != 0 {
                let below = body.pos(i) - Vec3::Y * (step * 0.5 + 0.04);
                if body.grid.anchor
                    || below.y <= 0.
                    || world.bodies.iter().any(|s| {
                        s.grid.fixed
                            && s.grid.id != body.grid.id
                            && s.near(below, 0.)
                            && s.at(below).is_some()
                    })
                {
                    block.dist = 0;
                }
            }
            for axis in 0..3 {
                if c[axis] % B != B - 1 {
                    continue;
                }
                let Some(j) = body.index(c + IVec3::AXES[axis]) else {
                    continue;
                };
                let u = body.grid.cells[j];
                if u == 0 {
                    continue;
                }
                let strength = BOND[k].min(BOND[pal[u as usize][0] as usize]);
                let lost = body.damage[i].max(body.damage[j]) as f32 / 255.;
                block.bond[axis] += strength * (1. - lost) * step * step;
            }
        }
        g
    }
    // A path may reach the footing through columns, lateral ties or hangers.
    fn routes(&mut self) -> Vec<usize> {
        let mut queue = BinaryHeap::new();
        for (i, b) in self.blocks.iter().enumerate() {
            if b.dist == 0 {
                queue.push(Reverse((0, i)))
            }
        }
        let mut order = Vec::with_capacity(self.blocks.len());
        while let Some(Reverse((distance, i))) = queue.pop() {
            if distance != self.blocks[i].dist {
                continue;
            }
            order.push(i);
            for e in self.neighbours(i) {
                let next = distance + e.cost;
                if self.blocks[e.slot].bond[e.axis] > 0. && next < self.blocks[e.to].dist {
                    self.blocks[e.to].dist = next;
                    queue.push(Reverse((next, e.to)));
                }
            }
        }
        order
    }
    fn distribute(&mut self, force: f32, indices: &[usize]) {
        if indices.is_empty() {
            return;
        }
        let share = force / indices.len() as f32;
        for &i in indices {
            self.blocks[i].force += share
        }
    }
    fn external(&mut self, world: &World, b: &Body) {
        let mut contacts = vec![];
        for upper in world.supported(b) {
            let lo = ((upper.grid.origin - b.grid.origin) / (B as f32 * b.grid.step))
                .floor()
                .as_ivec3();
            let hi = ((upper.grid.origin + upper.grid.size.as_vec3() * upper.grid.step
                - b.grid.origin)
                / (B as f32 * b.grid.step))
                .floor()
                .as_ivec3();
            contacts.clear();
            for z in lo.z.max(0)..=hi.z.min(self.dims.z - 1) {
                for x in lo.x.max(0)..=hi.x.min(self.dims.x - 1) {
                    let i = self.index(ivec3(x, self.dims.y - 1, z));
                    if self.blocks[i].dist != usize::MAX {
                        contacts.push(i)
                    }
                }
            }
            self.distribute(world.weight(upper, 0), &contacts);
        }
        for other in &world.bodies {
            if other.grid.fixed || other.vel.length_squared() > 4. || other.alive == 0 {
                continue;
            }
            let (c, h) = other.bounds;
            if ((c - b.bounds.0).abs() - h - b.bounds.1).max_element() > 0.1 {
                continue;
            }
            contacts.clear();
            for &corner in &other.points {
                let p = other.world(corner);
                if p.y > c.y - h.y + other.grid.step.max(0.15) {
                    continue;
                }
                if let Some(k) = b.at(p - Vec3::Y * 0.03) {
                    let slot = self.index(b.cell(k) / B);
                    if !contacts.contains(&slot) {
                        contacts.push(slot)
                    }
                }
            }
            self.distribute(other.mass * 9.81, &contacts);
        }
    }
}
impl World {
    fn supported<'a>(&'a self, b: &'a Body) -> impl Iterator<Item = &'a Body> {
        let top = b.grid.origin.y + b.grid.size.y as f32 * b.grid.step;
        self.bodies.iter().filter(move |a| {
            if !a.grid.fixed || a.grid.anchor || a.grid.id == b.grid.id || a.alive == 0 {
                return false;
            }
            let sep = (a.bounds.0 - b.bounds.0).abs() - a.bounds.1 - b.bounds.1;
            sep.x.max(sep.z) < 0.
                && (a.grid.origin.y - top).abs() < 0.75 * b.grid.step.max(a.grid.step)
        })
    }
    fn weight(&self, b: &Body, depth: usize) -> f32 {
        if depth > 6 {
            return 0.;
        }
        b.mass * 9.81
            + self
                .supported(b)
                .map(|s| self.weight(s, depth + 1))
                .sum::<f32>()
    }
    // Design and damage use the same path solver. The original safety margin
    // is fixed at construction, before holes redistribute the building's load.
    pub fn integrity(&self, bi: usize, designing: bool) -> (Vec<Vec3>, Vec<usize>) {
        let body = &self.bodies[bi];
        let mut g = Lattice::new(body, &self.palette, self);
        let order = g.routes();
        g.external(self, body);
        let mut design = if designing {
            vec![Vec3::ONE; g.blocks.len()]
        } else {
            vec![]
        };
        let mut failures = vec![];
        let mut worst = 0f32;
        for &i in order.iter().rev() {
            let dist = g.blocks[i].dist;
            if dist == 0 {
                continue;
            }
            let parents = || {
                g.neighbours(i)
                    .filter(|e| g.blocks[e.to].dist < dist && g.blocks[e.slot].bond[e.axis] > 0.)
            };
            let total = parents()
                .map(|e| e.weight() * g.blocks[e.slot].bond[e.axis])
                .sum::<f32>();
            if total <= 0. {
                continue;
            }
            for e in g.neighbours(i) {
                let bond = g.blocks[e.slot].bond[e.axis];
                if bond <= 0. || g.blocks[e.to].dist >= dist {
                    continue;
                }
                let load = g.blocks[i].force * e.weight() * bond / total;
                g.blocks[e.to].force += load;
                let capacity = bond * e.capacity() * body.grid.strength;
                if designing {
                    design[e.slot][e.axis] = (load * 2.6 / capacity).max(1.);
                    continue;
                }
                let scale = body.design.get(e.slot).map_or(1., |d| d[e.axis]);
                let ratio = load / (capacity * scale);
                if ratio > 1. {
                    worst = worst.max(ratio);
                    failures.push((g.blocks[e.to].dist, ratio, i, e))
                }
            }
        }
        failures.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.total_cmp(&a.1)));
        let rounds = if worst > 8. {
            10
        } else if worst > 3. {
            6
        } else {
            3
        };
        let mut cells = vec![];
        for (_, _, i, e) in failures.into_iter().take(rounds) {
            let mut origin = g.cell(i) * B;
            if e.offset[e.axis] > 0 {
                origin[e.axis] += B - 1;
            }
            for x in 0..B {
                for y in 0..B {
                    let p = origin
                        + IVec3::AXES[(e.axis + 1) % 3] * x
                        + IVec3::AXES[(e.axis + 2) % 3] * y;
                    if body.get(p) != 0 && body.get(p + e.offset) != 0 {
                        cells.push(body.index(p).unwrap())
                    }
                }
            }
        }
        (design, cells)
    }
}
