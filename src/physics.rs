//! 60 Hz corner contacts for moving voxel grids.
use crate::*;
use voxel::*;

const FRICTION: [f32; 12] = [
    0., 0.32, 0.8, 0.62, 0.7, 0.78, 0.8, 0.5, 0.8, 0.85, 0.9, 0.9,
];
const BOUNCE: [f32; 12] = [
    0., 0.12, 0.05, 0.14, 0.06, 0.05, 0.05, 0.18, 0.04, 0.05, 0.02, 0.02,
];
pub type WarmCache = rustc_hash::FxHashMap<(usize, usize), Vec<(Vec3, Vec3)>>;
#[derive(Default)]
struct Contact {
    local: Vec3,
    cached: Option<Vec3>,
    mu: f32,
    position_j: f32,
    tangent: Vec3,
    inertia: Vec3,
    a: usize,
    b: Option<usize>,
    actor: Option<usize>,
    point: Vec3,
    normal: Vec3,
    depth: f32,
    target: f32,
    normal_j: f32,
    tangent_j: Vec3,
    key: (usize, usize, usize),
    closing: f32,
    swept: bool,
}
fn velocity(b: &Body, p: Vec3) -> Vec3 {
    b.vel + b.spin.cross(p - b.center())
}
fn inverse(b: &Body) -> f32 {
    if b.grid.fixed { 0. } else { b.mass.recip() }
}
fn effective(b: &Body, p: Vec3, n: Vec3) -> f32 {
    if b.sleeping {
        return 0.;
    }
    let a = (p - b.center()).cross(n);
    inverse(b) + a.dot(b.inv_inertia() * a)
}
fn apply(bodies: &mut [Body], actors: &mut [combat::Loose], c: &Contact, j: Vec3) {
    bodies[c.a].impulse(c.point, j);
    if let Some(i) = c.actor
        && !actors[i].settled()
    {
        actors[i].body.impulse(c.point, -j);
    }
    if let Some(i) = c.b
        && !bodies[i].sleeping
    {
        bodies[i].impulse(c.point, -j)
    }
}
fn relative(bodies: &[Body], actors: &[combat::Loose], c: &Contact) -> Vec3 {
    velocity(&bodies[c.a], c.point)
        - c.actor
            .map_or(Vec3::ZERO, |i| actors[i].body.speed_at(c.point))
        - c.b.map_or(Vec3::ZERO, |i| velocity(&bodies[i], c.point))
}
fn mass(bodies: &[Body], actors: &[combat::Loose], c: &Contact, n: Vec3) -> f32 {
    (effective(&bodies[c.a], c.point, n)
        + c.actor
            .filter(|&i| !actors[i].settled())
            .map_or(0., |i| actors[i].body.inverse_mass_at(c.point, n))
        + c.b.map_or(0., |i| effective(&bodies[i], c.point, n)))
    .recip()
}
fn escape(surface: &Body, p: Vec3, relative: Vec3, bodies: &[Body]) -> Option<(Vec3, f32)> {
    // Contact samples are streamed as f32, while the authored
    // origin and half-open cell boundaries use double precision.
    let origin = surface.grid.origin.as_dvec3();
    let origin = if surface.grid.rot == Quat::IDENTITY {
        (origin * 1e6).round() / 1e6
    } else {
        origin
    };
    let at = surface.grid.rot.as_dquat().conjugate() * (p.as_dvec3() - origin);
    let i = surface.index((at / surface.grid.step as f64).floor().as_ivec3())?;
    if surface.grid.cells[i] == 0 {
        return None;
    }
    let local = (at - surface.mid(i).as_dvec3()).as_vec3();
    let mut best = None;
    let mut score = f32::INFINITY;

    // Choose the closest path out at the end of the next tick.
    for d in DIRS.map(|v| -v) {
        let mut depth = surface.grid.step * 0.5 - local.dot(d.as_vec3());
        let n = surface.grid.rot * d.as_vec3();
        let bias = relative.dot(n) / 60.;
        if depth + bias >= score {
            continue;
        }
        for step in 1..=4 {
            let cell = surface.cell(i) + d * step;
            if surface.get(cell) == 0 {
                if depth + bias >= score {
                    break;
                }
                let outside = surface.world((cell.as_vec3() + 0.5) * surface.grid.step);
                if surface.grid.fixed
                    && bodies.iter().any(|b| {
                        b.grid.fixed
                            && b.grid.id != surface.grid.id
                            && b.near(outside, 0.)
                            && b.at(outside).is_some()
                    })
                {
                    break;
                }
                score = depth + bias;
                best = Some((n, depth));
                break;
            }
            depth += surface.grid.step;
        }
    }
    best
}
fn contacts(bodies: &[Body], a: usize, other: Option<usize>, out: &mut Vec<Contact>) {
    let body = &bodies[a];
    let b = other.map(|j| &bodies[j]);

    for (index, &corner) in body.points.iter().enumerate() {
        let p = body.world(corner);
        let (n, depth) = if let Some(surface) = b {
            let Some(hit) = escape(surface, p, velocity(body, p) - velocity(surface, p), bodies)
            else {
                continue;
            };
            hit
        } else if p.y <= 0.001 {
            (Vec3::Y, -p.y)
        } else {
            continue;
        };
        let v = velocity(body, p) - b.map_or(Vec3::ZERO, |b| velocity(b, p));
        let closing = -n.dot(v);
        let key = (
            body.grid.id,
            b.filter(|b| !b.grid.fixed).map_or(0, |b| b.grid.id),
            index,
        );
        let mu = (FRICTION[body.material] * b.map_or(0.8, |o| FRICTION[o.material])).sqrt();
        let restitution = BOUNCE[body.material].max(b.map_or(0.08, |o| BOUNCE[o.material]))
            * if b.is_none_or(|o| o.grid.fixed) {
                0.8
            } else {
                1.
            };
        let target = if closing > 1.6 {
            closing * restitution
        } else {
            0.
        };
        out.push(Contact {
            a,
            b: other,
            actor: None,
            point: p,
            normal: n,
            depth,
            target,
            normal_j: 0.,
            tangent_j: Vec3::ZERO,
            key,
            closing,
            mu,
            ..Default::default()
        });
    }
}
fn actor_contacts(a: usize, body: &Body, i: usize, actor: &rigid::Rigid, out: &mut Vec<Contact>) {
    let center = actor.pos.as_vec3();
    let half = actor.half.as_vec3();
    let rot = actor.rot.as_quat();
    if !body.near(center, half.length()) {
        return;
    }
    let mut add = |point: Vec3, normal: Vec3, depth: f32, key: usize| {
        let closing = (actor.speed_at(point) - velocity(body, point)).dot(normal);
        out.push(Contact {
            a,
            b: None,
            actor: Some(i),
            point,
            normal,
            depth,
            closing,
            target: if closing > 1.6 {
                closing * BOUNCE[body.material].max(0.12)
            } else {
                0.
            },
            normal_j: 0.,
            tangent_j: Vec3::ZERO,
            key: (body.grid.id, usize::MAX - i, key),
            mu: (FRICTION[body.material] * 0.58).sqrt(),
            ..Default::default()
        });
    };
    for (k, &corner) in body.points.iter().enumerate() {
        let p = body.world(corner);
        let local = rot.conjugate() * (p - center);
        let gap = half - local.abs();
        let axis = gap.min_position();
        if gap[axis] > 0. {
            add(
                p,
                rot * Vec3::AXES[axis] * local[axis].signum(),
                gap[axis],
                k,
            );
        }
    }
    // Also sample the box against the grid for a small body in a wide face.
    for k in 0..35 {
        let f = if k < 27 {
            vec3((k / 9) as f32, (k / 3 % 3) as f32, (k % 3) as f32) - 1.
        } else {
            vec3(
                if k < 31 { -0.5 } else { 0.5 },
                -1.,
                [-1., -0.5, 0.5, 1.][(k - 27) % 4],
            )
        };
        if f == Vec3::ZERO {
            continue;
        }
        let p = (actor.pos + actor.rot * (actor.half * f.as_dvec3())).as_vec3();
        if let Some((n, depth)) = escape(body, p, actor.speed_at(p) - velocity(body, p), &[]) {
            add(p, -n, depth, body.points.len() + k);
        }
    }
}
fn reduce(out: &mut Vec<Contact>, start: usize, limit: usize, cache: &WarmCache, body: &Body) {
    for c in &mut out[start..] {
        c.local = body.grid.rot.conjugate() * (c.point - body.center());
        if let Some(list) = cache.get(&(c.key.0, c.key.1)) {
            let mut best = 0.0016;
            for &(point, warm) in list {
                let d = c.local.distance_squared(point);
                if d < best {
                    c.cached = Some(warm);
                    best = d;
                }
            }
        }
    }
    if out.len() - start <= limit {
        return;
    }
    // Keep the deepest contact, then spread the remainder across the patch.
    let end = start + limit;
    for i in start..end {
        let mut best = i;
        let mut score = f64::NEG_INFINITY;
        for k in i..out.len() {
            let c = &out[k];
            let separation = out[start..i]
                .iter()
                .map(|s| s.point.distance(c.point) + 2. * (1. - s.normal.dot(c.normal)))
                .reduce(f32::min)
                .unwrap_or(0.);
            let value = if i < end - 2
                && let Some(warm) = c.cached
            {
                1e6 + warm.z as f64 + c.depth as f64 * 0.001
            } else if i == start {
                c.depth as f64
            } else {
                (c.depth * 0.5 + separation) as f64
            };
            if value > score {
                best = k;
                score = value
            }
        }
        out[i..=best].rotate_right(1);
    }
    out.truncate(end);
}
// Sweep the leading corners of fast debris through fixed voxel grids. The
// discrete manifold was sampled before integration and can miss a thin wall.
fn sweep(bodies: &mut [Body], i: usize, patches: &mut Vec<Contact>) {
    let a = &bodies[i];
    let motion = a.center() - (a.prev_origin + a.prev_rot * a.com);
    let travel = motion.length();
    if travel <= 0.09 || a.points.is_empty() {
        return;
    }
    let direction = motion / travel;
    let center = a.bounds.0 - motion * 0.5;
    let half = a.bounds.1 + motion.abs() * 0.5;
    let candidates: Vec<_> = bodies
        .iter()
        .enumerate()
        .filter(|(_, b)| {
            b.grid.fixed
                && b.alive != 0
                && ((center - b.bounds.0).abs() - half - b.bounds.1).max_element() <= 0.
        })
        .collect();
    if candidates.is_empty() {
        return;
    }
    // Preserve corner order when several coplanar points have equal scores.
    let mut lead = [(Vec3::ZERO, 0.); 24];
    let mut count = 0;
    let mut worst = 0;
    for &local in &a.points {
        let point = a.world(local);
        let score = direction.dot(point - a.center());
        if count < lead.len() {
            lead[count] = (point, score);
            if score < lead[worst].1 {
                worst = count;
            }
            count += 1;
        } else if score > lead[worst].1 {
            lead[worst] = (point, score);
            worst = 0;
            for k in 1..count {
                if lead[k].1 < lead[worst].1 {
                    worst = k;
                }
            }
        }
    }
    let mut nearest = travel;
    let mut target = None;
    let mut hits = Vec::new();
    for &(end, _) in &lead[..count] {
        let start = end - motion;
        let hit = candidates
            .iter()
            .filter_map(|&(j, b)| {
                b.ray(start, direction, travel)
                    .filter(|h| h.distance > 0.)
                    .map(|h| (j, h))
            })
            .min_by(|(_, a), (_, b)| a.distance.total_cmp(&b.distance));
        if let Some((j, hit)) = hit {
            hits.push((j, start + direction * hit.distance));
            if hit.distance < nearest {
                nearest = hit.distance;
                target = Some((j, hit.normal));
            }
        }
    }
    let Some((j, normal)) = target else { return };
    let a = &mut bodies[i];
    a.grid.origin -= direction * ((travel - nearest) * 0.98);
    a.update_bounds();
    let closing = -a.vel.dot(normal);
    if closing > 0. {
        a.vel += normal * (closing * 1.05);
        for (_, point) in hits.into_iter().filter(|(k, _)| *k == j).take(16) {
            patches.push(Contact {
                a: i,
                b: Some(j),
                normal,
                point,
                closing,
                swept: true,
                ..Default::default()
            });
        }
    }
}

impl World {
    pub fn physics(&mut self, dt: f32, actors: &mut [combat::Loose]) {
        for b in &mut self.bodies {
            if b.grid.fixed || b.sleeping {
                continue;
            }
            b.prev_origin = b.grid.origin;
            b.prev_rot = b.grid.rot;
            b.strike = (b.strike - dt).max(0.);
            b.fracture_cooldown = (b.fracture_cooldown - dt).max(0.);
            b.vel = b.vel.clamp_length_max(90.);
            b.spin = b.spin.clamp_length_max(24.);
            b.vel.y -= 9.81 * dt;
            b.vel *= (-0.015 * dt).exp();
            b.spin *= (-0.12 * dt).exp();
        }
        let mut patches = vec![];
        let bodies = &mut self.bodies;
        let mut moving = vec![];
        for (i, a) in bodies.iter().enumerate() {
            if a.grid.fixed {
                continue;
            }
            moving.push(i);
            if a.sleeping {
                continue;
            }
            let start = patches.len();
            let (c, h) = a.bounds;
            if c.y <= h.y + 0.02 {
                contacts(bodies, i, None, &mut patches);
            }
            for (j, b) in bodies.iter().enumerate() {
                if b.grid.fixed && ((c - b.bounds.0).abs() - h - b.bounds.1).max_element() <= 0.02 {
                    contacts(bodies, i, Some(j), &mut patches);
                }
            }
            // At a shared face only the first registered solid owns the sample.
            patches[start..].sort_by_key(|c| c.key.2);
            let mut k = start;
            for j in start..patches.len() {
                if k == start || patches[k - 1].key.2 != patches[j].key.2 {
                    patches.swap(j, k);
                    k += 1;
                }
            }
            patches.truncate(k);
            if k > start {
                let mut mu = 0.;
                let mut restitution = 0.;
                for c in &patches[start..] {
                    if let Some(j) = c.b {
                        let b = &bodies[j];
                        let m = b.at(c.point).map_or(b.material, |v| {
                            self.palette[b.grid.cells[v] as usize][0] as usize
                        });
                        mu += FRICTION[m];
                        restitution += BOUNCE[m];
                    } else {
                        mu += 0.8;
                        restitution += 0.08;
                    }
                }
                let count = (k - start) as f32;
                for c in &mut patches[start..] {
                    c.mu = (mu / count * FRICTION[a.material]).sqrt();
                    c.target = if c.closing > 1.6 {
                        c.closing * (restitution / count).max(BOUNCE[a.material]) * 0.8
                    } else {
                        0.
                    };
                }
            }
            reduce(&mut patches, start, 10, &self.warm, a);
        }
        moving.sort_by(|&i, &j| {
            let low = |b: &Body| b.bounds.0.x - b.bounds.1.x;
            low(&bodies[i]).total_cmp(&low(&bodies[j]))
        });
        for (k, &i) in moving.iter().enumerate() {
            let (c, h) = bodies[i].bounds;
            for &j in &moving[k + 1..] {
                let a = &bodies[i];
                let b = &bodies[j];
                if b.bounds.0.x - b.bounds.1.x > c.x + h.x + 0.02 {
                    break;
                }
                if (a.sleeping && b.sleeping)
                    || ((c - b.bounds.0).abs() - h - b.bounds.1).max_element() > 0.02
                {
                    continue;
                }
                // Always solve with the active body first. Sleeping material
                // is stationary until a moving part makes real contact.
                let (i, j) = if a.sleeping { (j, i) } else { (i, j) };
                let (a, b) = (&bodies[i], &bodies[j]);
                let start = patches.len();
                contacts(bodies, i, Some(j), &mut patches);
                let split = patches.len();
                contacts(bodies, j, Some(i), &mut patches);
                for p in &mut patches[split..] {
                    p.a = i;
                    p.b = Some(j);
                    p.key.0 = a.grid.id;
                    p.key.1 = b.grid.id;
                    p.normal = -p.normal;
                }
                reduce(&mut patches, start, 8, &self.warm, &bodies[i]);
                if patches.len() > start
                    && b.sleeping
                    && (a.vel.length_squared() >= 0.04
                        || a.spin.length_squared() >= 0.28_f32.powi(2))
                {
                    bodies[j].sleeping = false;
                    bodies[j].quiet = 0.;
                }
            }
        }
        for (j, actor) in actors.iter_mut().enumerate() {
            for &i in &moving {
                if bodies[i].sleeping
                    && (actor.settled() || actor.body.vel.length() + actor.body.spin.length() < 0.3)
                {
                    continue;
                }
                let start = patches.len();
                actor_contacts(i, &bodies[i], j, &actor.body, &mut patches);
                if patches.len() > start {
                    if bodies[i].sleeping {
                        bodies[i].sleeping = false;
                        bodies[i].quiet = 0.;
                    }
                    if !actor.settled() {
                        actor.wake();
                    }
                }
                reduce(&mut patches, start, 8, &self.warm, &bodies[i]);
            }
        }
        let pre: Vec<_> = bodies.iter().map(|b| b.vel).collect();
        let mut touching = vec![false; bodies.len()];
        let mut correction = vec![(Vec3::ZERO, Vec3::ZERO); bodies.len()];
        for c in &mut patches {
            touching[c.a] = true;
            if let Some(j) = c.b {
                touching[j] = true;
            }
            let n = c.normal;
            c.tangent = n
                .cross(if n.x.abs() < 0.57 { Vec3::X } else { Vec3::Y })
                .normalize();
            let y = n.cross(c.tangent);
            c.inertia = vec3(
                mass(bodies, actors, c, c.tangent),
                mass(bodies, actors, c, y),
                mass(bodies, actors, c, n),
            );
            if let Some(warm) = c.cached {
                c.normal_j = warm.z * 0.92;
                c.tangent_j = (c.tangent * warm.x + y * warm.y) * 0.92;
                apply(bodies, actors, c, n * c.normal_j + c.tangent_j);
            }
        }
        for _ in 0..10 {
            for c in &mut patches {
                let speed = relative(bodies, actors, c).dot(c.normal);
                let old = c.normal_j;
                c.normal_j = (old + (c.target - speed) * c.inertia.z).max(0.);
                if old != c.normal_j {
                    apply(bodies, actors, c, c.normal * (c.normal_j - old));
                }
                if c.normal_j == 0. && c.tangent_j == Vec3::ZERO {
                    continue;
                }
                let v = relative(bodies, actors, c);
                let x = c.tangent;
                let y = c.normal.cross(x);
                let next =
                    (c.tangent_j - x * (v.dot(x) * c.inertia.x) - y * (v.dot(y) * c.inertia.y))
                        .clamp_length_max(c.mu * c.normal_j);
                apply(bodies, actors, c, next - c.tangent_j);
                c.tangent_j = next;
            }
        }
        // Split impulse corrects both rotation and translation without
        // converting initial overlap into kinetic energy.
        for _ in 0..4 {
            for c in &mut patches {
                let bias = ((c.depth - 0.006) * 0.24 / dt).min(3.);
                if bias <= 0. {
                    continue;
                }
                let speed = |i: usize| {
                    correction[i].0 + correction[i].1.cross(c.point - bodies[i].center())
                };
                let v = speed(c.a) - c.b.map_or(Vec3::ZERO, speed);
                let old = c.position_j;
                c.position_j = (old + (bias - v.dot(c.normal)) * c.inertia.z).max(0.);
                let j = (c.position_j - old) * c.normal;
                let mut correct = |i: usize, impulse: Vec3| {
                    let b = &bodies[i];
                    if b.grid.fixed || b.sleeping {
                        return;
                    }
                    correction[i].0 += impulse / b.mass;
                    correction[i].1 += b.inv_inertia() * (c.point - b.center()).cross(impulse);
                };
                correct(c.a, j);
                if let Some(i) = c.b {
                    correct(i, -j);
                }
            }
        }
        self.crush_supports(&mut patches, dt);
        let bodies = &mut self.bodies;
        self.warm.clear();
        for c in &patches {
            self.warm.entry((c.key.0, c.key.1)).or_default().push((
                c.local,
                vec3(
                    c.tangent.dot(c.tangent_j),
                    c.normal.cross(c.tangent).dot(c.tangent_j),
                    c.normal_j,
                ),
            ));
        }
        for (i, b) in bodies.iter_mut().enumerate() {
            if b.sleeping || b.grid.fixed {
                continue;
            }
            let center = b.center() + (b.vel + correction[i].0) * dt;
            let spin = b.spin + correction[i].1;
            b.grid.rot =
                (Quat::from_xyzw(spin.x * dt * 0.5, spin.y * dt * 0.5, spin.z * dt * 0.5, 1.)
                    * b.grid.rot)
                    .normalize();
            b.grid.origin = center - b.grid.rot * b.com;
            b.update_bounds();
            b.quiet = if touching[i] && b.vel.length() < 0.1 && b.spin.length() < 0.14 {
                b.quiet + dt
            } else {
                0.
            };
            if b.quiet >= 0.5 {
                b.sleeping = true;
                b.prev_origin = b.grid.origin;
                b.prev_rot = b.grid.rot;
                b.vel = Vec3::ZERO;
                b.spin = Vec3::ZERO
            }
        }
        for i in moving {
            if !bodies[i].sleeping {
                sweep(bodies, i, &mut patches);
            }
        }
        // A fast chip should never mask the landing of an entire floor.
        let energy = |c: &Contact| {
            0.5 * c.closing.powi(2)
                / (inverse(&self.bodies[c.a]) + c.b.map_or(0., |j| inverse(&self.bodies[j])))
        };
        patches.retain(|c| c.closing >= 3.4);
        let mut ranked: Vec<_> = patches.iter().collect();
        ranked.sort_by(|a, b| energy(b).total_cmp(&energy(a)));
        let mut strikes = 0;
        let mut done = rustc_hash::FxHashSet::default();
        for c in ranked {
            let other = c.b.filter(|&j| !self.bodies[j].grid.fixed);
            let inv = other.map_or(0., |j| inverse(&self.bodies[j]));
            let a = &mut self.bodies[c.a];
            if a.alive == 0 {
                continue;
            }
            let energy = 0.5 * c.closing.powi(2) / (inverse(a) + inv);
            if energy < 1500. || (a.strike > 0. && energy < a.last_energy * 4.) || !done.insert(c.a)
            {
                continue;
            }
            a.last_energy = energy;
            a.strike = 0.15;
            if energy > 4000. && a.grid.explosive.is_some() {
                a.fuse = a.fuse.min(0.02)
            }
            if energy > 8000.
                && let Some(j) = c.b
                && self.bodies[j].grid.explosive.is_some()
            {
                self.bodies[j].fuse = self.bodies[j].fuse.min(0.05);
            }
            // Impact energy comes from the fastest contact, but the
            // original stores the first four points in manifold order.
            let patch = patches
                .iter()
                .filter(|d| d.a == c.a && d.b == c.b && d.actor == c.actor && d.swept == c.swept)
                .take(if c.swept { 16 } else { 4 });
            let mut patch: Vec<_> = patch.map(|d| d.point).collect();
            if patch.len() > 4 {
                // The first swept corner anchors the patch. Spend the
                // remaining energy at the most widely separated contacts.
                for k in 1..4 {
                    let score = |p: Vec3| {
                        patch[..k]
                            .iter()
                            .map(|v| p.distance_squared(*v))
                            .fold(f32::INFINITY, f32::min)
                    };
                    let mut best = k;
                    for j in k + 1..patch.len() {
                        if score(patch[j]) > score(patch[best]) {
                            best = j;
                        }
                    }
                    patch[k..=best].rotate_right(1);
                }
                patch.truncate(4)
            }
            let point = patch[0];
            self.impact_sound(point, energy);
            let share = energy / patch.len() as f32;
            let power = ((energy / 1000.).cbrt() / 6.).clamp(0.05, 1.35);
            for hit in patch {
                if let Some(j) = c.b {
                    self.impact_cut(j, hit, share, power, c.closing, false);
                }
                self.impact_cut(c.a, hit, share * 0.35, power * 0.85, c.closing, true);
            }
            self.process_edits(0.);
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
            self.fracture(c.a, point, energy);
            if let Some(j) = other {
                self.fracture(j, point, energy * 0.6);
            }
            if energy > 2.5e5 {
                self.collapse_dust(point, (energy / 1000.).cbrt() * 0.6, vec3(0.55, 0.52, 0.47));
            }
            let total = (energy / 1000.).cbrt();
            if total > 1.2 {
                let size = (0.5 + total * 0.35).min(3.5);
                let r = &mut self.rng;
                for _ in 0..(1 + total as usize).min(6) {
                    let p = point + vec3((r.unit() - 0.5) * size, 0.1, (r.unit() - 0.5) * size);
                    self.particles
                        .push(Particle::dust(r, p, size, vec3(0.55, 0.52, 0.47), 0.45));
                }
            }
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
                apply(
                    &mut self.bodies,
                    &mut [],
                    c,
                    -c.normal * c.normal_j - c.tangent_j,
                );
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
    pub(crate) fn fracture(&mut self, bi: usize, point: Vec3, energy: f32) {
        let b = &self.bodies[bi];
        if b.grid.fixed
            || b.alive < 48
            || b.fracture_cooldown > 0.
            || !matches!(b.material, 1 | 4 | 5 | 6 | 9)
        {
            return;
        }
        let step = b.grid.step;
        let work = (2e6 * HARD[b.material].powi(2) * step.powi(3)).max(60.) * b.alive as f32;
        if energy < work * 0.08 {
            return;
        }
        let cells: Vec<_> = b
            .grid
            .cells
            .iter()
            .enumerate()
            .filter_map(|(i, &v)| (v != 0).then_some(i))
            .collect();
        if b.material == 1 {
            self.shatter_body(bi, cells);
            return;
        }
        // The strike seeds the nearest occupied cell. The other seeds
        // come from the intact material, with deterministic edge jitter.
        let count = (2. + (1. + energy / (work * 0.08)).log2())
            .round()
            .clamp(2., 7.) as usize;
        let local = b.local(point);
        let distance = |i| b.mid(i).distance_squared(local);
        let first = *cells
            .iter()
            .min_by(|&&a, &&c| distance(a).total_cmp(&distance(c)))
            .unwrap();
        let mut seeds = vec![b.mid(first)];
        while seeds.len() < count {
            seeds.push(b.mid(cells[self.rng.index(cells.len())]));
        }
        let mass = b.mass;
        let color =
            vec3(0.35, 0.33, 0.31) + rgb(self.palette[b.grid.cells[cells[0]] as usize]) * 0.45;
        let mut groups = vec![vec![]; count];
        for i in cells {
            let p = b.mid(i);
            let score = |k: usize| {
                p.distance_squared(seeds[k]) + (hash(i * 13 + k * 7919) - 0.5) * step * step * 3.
            };
            let nearest = (0..count)
                .min_by(|&a, &c| score(a).total_cmp(&score(c)))
                .unwrap();
            groups[nearest].push(i);
        }
        groups.sort_by_key(|g| std::cmp::Reverse(g.len()));
        let start = self.bodies.len();
        for group in &groups[1..] {
            self.split(bi, group);
        }
        // Recompute the retained mass before the internal impulse pairs.
        // Both impulses act at the same point, preserving angular momentum.
        let retained = &mut self.bodies[bi];
        let old = retained.center();
        retained.rebuild(&self.palette);
        retained.vel += retained.spin.cross(retained.center() - old);
        let mut parts: Vec<_> = (start..self.bodies.len()).collect();
        parts.push(bi);
        let separation = (0.35 * (energy / mass).sqrt()).min(3.);
        for (k, &i) in parts.iter().enumerate() {
            for &j in &parts[..k] {
                let a = &self.bodies[i];
                let b = &self.bodies[j];
                let delta = a.center() - b.center();
                let Some(axis) = delta.try_normalize() else {
                    continue;
                };
                let mid = (a.center() + b.center()) * 0.5;
                let at = mid + ((point - mid) * 0.25).clamp_length_max(0.3 * step);
                let impulse = axis * (separation * a.mass * b.mass / mass);
                self.bodies[i].impulse(at, impulse);
                self.bodies[j].impulse(at, -impulse);
            }
            self.bodies[i].fracture_cooldown = 0.6;
            self.bodies[i].check = 0.;
        }
        self.process_edits(0.);
        self.collapse_dust(point, (energy / 1000.).cbrt(), color);
    }
}
