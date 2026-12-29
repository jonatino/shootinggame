//! 60 Hz corner contacts for moving voxel grids.
use crate::*;
use voxel::*;

struct Contact {
    a: usize,
    b: Option<usize>,
    point: Vec3,
    normal: Vec3,
    depth: f32,
    target: f32,
    normal_j: f32,
    tangent_j: Vec3,
    key: (usize, usize, usize),
    closing: f32,
}
fn velocity(b: &Body, p: Vec3) -> Vec3 {
    b.vel + b.spin.cross(p - b.center())
}
fn inverse(b: &Body) -> f32 {
    if b.grid.fixed { 0. } else { b.mass.recip() }
}
fn effective(b: &Body, p: Vec3, n: Vec3) -> f32 {
    let a = (p - b.center()).cross(n);
    inverse(b) + a.dot(b.inv_inertia() * a)
}
fn apply(bodies: &mut [Body], c: &Contact, j: Vec3) {
    bodies[c.a].impulse(c.point, j);
    if let Some(i) = c.b {
        bodies[i].impulse(c.point, -j)
    }
}
fn relative(bodies: &[Body], c: &Contact) -> Vec3 {
    velocity(&bodies[c.a], c.point) - c.b.map_or(Vec3::ZERO, |i| velocity(&bodies[i], c.point))
}
fn mass(bodies: &[Body], c: &Contact, n: Vec3) -> f32 {
    (effective(&bodies[c.a], c.point, n) + c.b.map_or(0., |i| effective(&bodies[i], c.point, n)))
        .recip()
}
fn contacts(bodies: &[Body], a: usize, other: Option<usize>, out: &mut Vec<Contact>) {
    let body = &bodies[a];
    let start = out.len();
    let b = other.map(|j| &bodies[j]);
    let rest = [
        0., 0.12, 0.05, 0.14, 0.06, 0.05, 0.05, 0.18, 0.04, 0.05, 0.02, 0.02,
    ];
    for (index, &corner) in body.points.iter().enumerate() {
        let p = body.world(corner);
        let (n, depth) = if let Some(surface) = b {
            let prev = body.prev_origin + body.prev_rot * corner;
            let delta = p - prev;
            let len = delta.length();
            if !surface.near(p, len + 0.01) {
                continue;
            }
            if len > 0.01
                && let Some(hit) = surface.ray(prev, delta / len, len)
                && hit.distance > 0.00001
            {
                (
                    hit.normal,
                    (len - hit.distance) * (-delta / len).dot(hit.normal),
                )
            } else if let Some(i) = surface.at(p) {
                let local = surface.local(p) - surface.mid(i);
                let mut normal = Vec3::ZERO;
                let mut gap = f32::MAX;
                for d in DIRS {
                    if surface.get(surface.cell(i) + d) != 0 {
                        continue;
                    }
                    let x = surface.grid.step * 0.5 - local.dot(d.as_vec3());
                    if x < gap {
                        gap = x;
                        normal = d.as_vec3()
                    }
                }
                if gap == f32::MAX {
                    continue;
                }
                (surface.grid.rot * normal, gap)
            } else {
                continue;
            }
        } else if p.y <= 0.001 {
            (Vec3::Y, -p.y)
        } else {
            continue;
        };
        let v = velocity(body, p) - b.map_or(Vec3::ZERO, |b| velocity(b, p));
        let closing = -n.dot(v);
        let key = (body.grid.id, b.map_or(0, |b| b.grid.id), index);
        let target = if closing > 1.6 {
            closing * rest[body.material]
        } else {
            0.
        };
        out.push(Contact {
            a,
            b: other,
            point: p,
            normal: n,
            depth,
            target,
            normal_j: 0.,
            tangent_j: Vec3::ZERO,
            key,
            closing,
        });
    }
    // Keep the deepest contact, then spread the remainder across the patch.
    let end = (start + 8).min(out.len());
    for i in start..end {
        let mut best = i;
        let mut score = f32::NEG_INFINITY;
        for k in i..out.len() {
            let c = &out[k];
            let separation = out[start..i]
                .iter()
                .map(|s| s.point.distance_squared(c.point))
                .reduce(f32::min)
                .unwrap_or(0.);
            let value = c.depth + separation.sqrt();
            if value > score {
                best = k;
                score = value
            }
        }
        out.swap(i, best);
    }
    out.truncate(end);
}
impl World {
    pub fn physics(&mut self, dt: f32) {
        for b in &mut self.bodies {
            if b.grid.fixed || b.sleeping {
                continue;
            }
            b.prev_origin = b.grid.origin;
            b.prev_rot = b.grid.rot;
            b.strike = (b.strike - dt).max(0.);
            b.vel = b.vel.clamp_length_max(90.);
            b.spin = b.spin.clamp_length_max(24.);
            let center = b.center() + b.vel * dt - Vec3::Y * 4.905 * dt * dt;
            b.vel.y -= 9.81 * dt;
            b.grid.rot = (Quat::from_scaled_axis(b.spin * dt) * b.grid.rot).normalize();
            b.grid.origin = center - b.grid.rot * b.com;
            b.update_bounds();
        }
        let mut patches = vec![];
        let bodies = &mut self.bodies;
        for (i, a) in bodies.iter().enumerate() {
            if a.sleeping || a.grid.fixed {
                continue;
            }
            let (c, h) = a.bounds;
            let pad = a.vel.length() * dt + 0.02;
            if c.y <= h.y + pad {
                contacts(bodies, i, None, &mut patches)
            }
            for (j, b) in bodies.iter().enumerate() {
                if i == j || ((c - b.bounds.0).abs() - h - b.bounds.1).max_element() > pad {
                    continue;
                }
                contacts(bodies, i, Some(j), &mut patches);
            }
        }
        let pre: Vec<_> = bodies.iter().map(|b| b.vel).collect();
        let mut grounded = vec![false; bodies.len()];
        let mut correction = vec![Vec3::ZERO; bodies.len()];
        for c in &mut patches {
            if c.normal.y > 0.35 {
                grounded[c.a] = true
            }
            if let Some(j) = c.b
                && c.normal.y < -0.35
            {
                grounded[j] = true
            }
            let delta = c.normal * ((c.depth - 0.006) * 0.24).clamp(0., 3. * dt);
            if delta.length_squared() > correction[c.a].length_squared() {
                correction[c.a] = delta
            }
            c.normal_j = self.warm.get(&c.key).copied().unwrap_or(0.) * 0.8;
            apply(bodies, c, c.normal * c.normal_j);
        }
        for _ in 0..10 {
            for c in &mut patches {
                let speed = relative(bodies, c).dot(c.normal);
                let j = (c.target - speed) * mass(bodies, c, c.normal);
                let old = c.normal_j;
                c.normal_j = (old + j).max(0.);
                apply(bodies, c, c.normal * (c.normal_j - old));
                let tangent = relative(bodies, c).reject_from_normalized(c.normal);
                let dir = tangent.normalize_or_zero();
                if dir == Vec3::ZERO {
                    continue;
                }
                let mu = [
                    0., 0.32, 0.8, 0.62, 0.7, 0.78, 0.8, 0.5, 0.8, 0.85, 0.9, 0.9,
                ][bodies[c.a].material];
                let next = (c.tangent_j - tangent * mass(bodies, c, dir))
                    .clamp_length_max(mu * c.normal_j);
                apply(bodies, c, next - c.tangent_j);
                c.tangent_j = next;
            }
        }
        self.crush_supports(&mut patches, dt);
        let bodies = &mut self.bodies;
        self.warm.clear();
        for c in &patches {
            self.warm.insert(c.key, c.normal_j);
        }
        for (i, b) in bodies.iter_mut().enumerate() {
            if b.sleeping || b.grid.fixed {
                continue;
            }
            b.grid.origin += correction[i];
            b.update_bounds();
            b.quiet = if grounded[i] && b.vel.length() < 0.1 && b.spin.length() < 0.14 {
                b.quiet + dt
            } else {
                0.
            };
            if b.quiet >= 0.5 {
                b.sleeping = true;
                b.vel = Vec3::ZERO;
                b.spin = Vec3::ZERO
            }
        }
        // A fast chip should never mask the landing of an entire floor.
        let energy = |c: &Contact| {
            0.5 * c.closing.powi(2)
                / (inverse(&self.bodies[c.a]) + c.b.map_or(0., |j| inverse(&self.bodies[j])))
        };
        patches.retain(|c| c.closing >= 3.4 && energy(c) >= 1500.);
        patches.sort_by(|a, b| energy(b).total_cmp(&energy(a)));
        let mut strikes = 0;
        for c in &patches {
            let other = c.b.filter(|&j| !self.bodies[j].grid.fixed);
            let inv = other.map_or(0., |j| inverse(&self.bodies[j]));
            let a = &mut self.bodies[c.a];
            if a.alive == 0 {
                continue;
            }
            let energy = 0.5 * c.closing.powi(2) / (inverse(a) + inv);
            if a.strike > 0. && energy < a.last_energy * 4. {
                continue;
            }
            a.last_energy = energy;
            a.strike = 0.15;
            if a.grid.explosive.is_some() {
                a.fuse = a.fuse.min(0.1)
            }
            self.impacts.push((c.point, a.mass, c.closing));
            self.sounds.push("crash");
            if let Some(j) = c.b {
                let b = &self.bodies[j];
                let s = b.grid.step;
                let cost = 2e6 * s.powi(3) * HARD[b.material].powi(2);
                if energy > cost {
                    self.bore(
                        b.grid.id,
                        c.point,
                        -c.normal,
                        Tool {
                            power: (energy / 1000.).cbrt() * 0.14,
                            radius: s * 1.5,
                            length: s * 2.,
                            max: ((energy / cost) as usize).min(150),
                            impulse: 0.,
                        },
                    );
                }
            }
            if energy > 1.5e6 {
                let share = if other.is_some() {
                    energy * 0.5
                } else {
                    energy
                };
                self.crush(c.a, c.normal, share, pre[c.a]);
                if let Some(j) = other {
                    self.crush(j, -c.normal, share, pre[j])
                }
            }
            self.fracture(c.a, energy);
            self.puff(Kind::Dust, c.point, 8, 1.8);
            strikes += 1;
            if strikes >= 6 {
                break;
            }
        }
    }
    // A sustained load can punch through a narrow support. Spread weight
    // across the connected top surface rather than just the contact samples.
    fn crush_supports(&mut self, patches: &mut [Contact], dt: f32) {
        let mut contacts = rustc_hash::FxHashMap::<usize, Vec<(usize, usize, usize)>>::default();
        for (index, c) in patches.iter().enumerate() {
            let Some(j) = c.b else { continue };
            let base = &self.bodies[j];
            if !base.grid.fixed || self.bodies[c.a].mass < 2000. || c.normal.y <= 0.5 {
                continue;
            }
            if let Some(cell) = base.at(c.point + c.normal * (c.depth - 0.001)) {
                contacts.entry(c.a).or_default().push((index, j, cell));
            }
        }
        let mut budget = 200;
        for (i, patch) in contacts {
            let force = patch
                .iter()
                .map(|&(k, _, _)| patches[k].normal_j)
                .sum::<f32>()
                / dt;
            let b = &mut self.bodies[i];
            b.support_force += (force - b.support_force) * (1. - (-dt / 0.08).exp());
            let (center, half) = b.bounds;
            let mut seen = rustc_hash::FxHashSet::default();
            for &(_, j, cell) in &patch {
                let base = &self.bodies[j];
                if base.grid.cells[cell] == 0 || !seen.insert((j, cell)) {
                    continue;
                }
                let mut queue = vec![cell];
                let mut head = 0;
                while head < queue.len() && queue.len() < 64 {
                    let c = base.cell(queue[head]);
                    head += 1;
                    for offset in [IVec3::X, IVec3::NEG_X, IVec3::Z, IVec3::NEG_Z] {
                        let next = c + offset;
                        if base.get(next) == 0 || base.get(next + IVec3::Y) != 0 {
                            continue;
                        }
                        let idx = base.index(next).unwrap();
                        let edge = (base.pos(idx) - center).abs() - half;
                        if edge.x.max(edge.z) > base.grid.step * 0.5 || !seen.insert((j, idx)) {
                            continue;
                        }
                        queue.push(idx);
                    }
                }
            }
            let share = self.bodies[i].support_force / seen.len().max(1) as f32;
            for (k, j, cell) in patch {
                let base = &self.bodies[j];
                let c = &mut patches[k];
                if base.grid.cells[cell] != 0 {
                    if base.grid.anchor && base.cell(cell).y == 0 {
                        continue;
                    }
                    let kind = self.palette[base.grid.cells[cell] as usize][0] as usize;
                    let capacity = BOND[kind] * base.grid.step.powi(2) * 30. * base.grid.strength;
                    if share < capacity * (1. - base.damage[cell] as f32 / 255.) || budget == 0 {
                        continue;
                    }
                    budget -= 1;
                    self.break_cells(j, vec![cell], c.point, 1., 1);
                }
                // A failed post cannot arrest the load.
                apply(&mut self.bodies, c, -c.normal * c.normal_j - c.tangent_j);
                c.normal_j = 0.;
                c.tangent_j = Vec3::ZERO;
            }
        }
    }
    // Project occupied cells onto the impact normal. A slab supported by
    // a few columns shears away more readily than a solid block.
    fn crush(&mut self, bi: usize, normal: Vec3, energy: f32, pre: Vec3) {
        let b = &self.bodies[bi];
        if b.alive <= 300 {
            return;
        }
        let s = b.grid.step;
        let n = b.grid.rot.conjugate() * normal;
        let mut cells = Vec::with_capacity(b.alive);
        let mut lo = f32::INFINITY;
        for (i, &v) in b.grid.cells.iter().enumerate() {
            if v == 0 {
                continue;
            }
            let depth = (b.cell(i).as_vec3() + 0.5).dot(n);
            lo = lo.min(depth);
            cells.push((i, depth));
        }
        let mut layers = vec![(0usize, 0f32); b.grid.size.element_sum() as usize + 2];
        for &(i, d) in &cells {
            let row = &mut layers[(d - lo) as usize];
            let k = self.palette[b.grid.cells[i] as usize][0] as usize;
            row.0 += 1;
            row.1 += (2e6 * HARD[k].powi(2) * s.powi(3)).max(60.);
        }
        let fill = b.alive as f32 / b.grid.cells.len() as f32;
        let resistance = 0.3 * (1. + 8. * fill * fill);
        let mut work = 0.;
        let mut count = 0;
        let mut cutoff = 0;
        for pair in layers.windows(2) {
            let (num, cost) = pair[0];
            let bearing = (pair[1].0 as f32 / num.max(1) as f32).min(1.);
            let cost = cost * resistance * (0.2 + 0.8 * bearing);
            if work + cost > energy || count + num > 4500.min(b.alive - 8) {
                break;
            }
            work += cost;
            count += num;
            cutoff += 1;
        }
        if count < 40 {
            return;
        }
        let victims: Vec<_> = cells
            .into_iter()
            .filter_map(|(i, d)| (d - lo < cutoff as f32).then_some(i))
            .collect();
        let center = b.center();
        if self.bodies.iter().filter(|b| !b.grid.fixed).count() < MAX_BODIES - 60 {
            let reach = (0.45 / s).round().max(1.) as i32;
            for _ in 0..5 {
                let b = &self.bodies[bi];
                let seed = victims[self.rng.index(victims.len())];
                if b.grid.cells[seed] == 0 {
                    continue;
                }
                let c = b.cell(seed);
                let group: Vec<_> = victims
                    .iter()
                    .copied()
                    .filter(|&i| {
                        b.grid.cells[i] != 0 && (b.cell(i) - c).abs().max_element() <= reach
                    })
                    .collect();
                if group.len() < 4 {
                    continue;
                }
                self.split(bi, &group);
                let piece = self.bodies.last_mut().unwrap();
                let out = (piece.center() - center).reject_from_normalized(normal);
                piece.vel += out.normalize_or_zero() * self.rng.range(2., 6.);
                piece.spin = vec3(
                    self.rng.range(-2., 2.),
                    self.rng.range(-2., 2.),
                    self.rng.range(-2., 2.),
                );
                piece.strike = 0.3;
            }
        }
        self.break_cells(bi, victims, center, 5., 160);
        let b = &mut self.bodies[bi];
        let approach = -pre.dot(normal);
        if approach > 0.5 {
            b.vel -= normal * (b.vel.dot(normal) + approach * (1. - work / energy).max(0.).sqrt());
        }
        b.strike = 0.02;
        b.sleeping = false;
    }
    fn fracture(&mut self, bi: usize, energy: f32) {
        let b = &self.bodies[bi];
        if b.alive < 8 {
            return;
        }
        let work = 2e6 * HARD[b.material].powi(2) * b.grid.step.powi(3);
        if b.alive > 300 || b.alive < 48 {
            return;
        }
        let cells: Vec<_> = b
            .grid
            .cells
            .iter()
            .enumerate()
            .filter_map(|(i, &v)| (v != 0).then_some(i))
            .collect();
        if matches!(b.material, 1 | 4 | 5 | 6 | 9) && energy > work * b.alive as f32 * 0.08 {
            let n = (2. + (1. + energy / (0.08 * work * b.alive as f32)).log2())
                .round()
                .clamp(2., 7.) as usize;
            let seeds: Vec<_> = (0..n)
                .map(|_| b.mid(cells[self.rng.index(cells.len())]))
                .collect();
            let mut groups = vec![vec![]; n];
            for i in cells {
                let p = b.mid(i);
                let nearest = seeds
                    .iter()
                    .enumerate()
                    .min_by(|a, c| a.1.distance_squared(p).total_cmp(&c.1.distance_squared(p)))
                    .unwrap()
                    .0;
                groups[nearest].push(i);
            }
            groups.sort_by_key(Vec::len);
            groups.pop();
            for g in groups {
                self.split(bi, &g)
            }
            self.bodies[bi].check = 0.;
        }
    }
}
