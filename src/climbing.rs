//! Parkour queries use the same live voxel faces as bullets and feet. A grip
//! belongs to a cell on a rigid body, never to a point in the original map.
use crate::{game::*, voxel::*, *};

const REACH: f32 = 1.25;
const PULL_UP: f32 = 2.16;
const STANDOFF: f32 = 0.42;
const STRIDE: f32 = 3.65;
const DOWN: Vec3 = Vec3::NEG_Y;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Anchor {
    pub body: usize,
    cell: usize,
    local: Vec3,
    normal: Vec3,
    point: Vec3,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Climb {
    pub anchor: Anchor,
    pub outward: Vec3,
    entry: Entry,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Entry {
    Attached,
    Lowering,
    Jumping,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Vault {
    pub landing: Anchor,
    from: Vec3,
    pub t: f32,
    duration: f32,
    peak: f32,
    approach: f32,
    through: bool,
    carry: f32,
}

enum Action {
    Grab(Climb),
    Over(Vault),
}

impl Anchor {
    fn stable(b: &Body, point: Vec3) -> bool {
        if b.grid.fixed {
            return true;
        }
        // A falling fragment isn't a ladder. A slab that settles, even one
        // still rocking a little, becomes usable without waiting for sleep.
        let v = b.vel + b.spin.cross(point - b.center());
        b.mass >= 12. && v.length_squared() <= 4.5 * 4.5 && b.spin.length_squared() <= 9.
    }

    fn resolve(self, sim: &Sim) -> Option<(Vec3, Vec3)> {
        if self.body == GROUND {
            return Some((self.point, Vec3::Y));
        }
        let b = &sim.world.bodies[sim.world.find(self.body)?];
        if b.grid.cells[self.cell] == 0 {
            return None;
        }
        let at = b.world(self.local);
        Self::stable(b, at).then_some((at, b.grid.rot * self.normal))
    }
}

impl Vault {
    // Clear the near edge before moving the capsule over it. A short fence
    // keeps its running approach, a pull-up spends more time gaining height.
    fn position(self, t: f32) -> Vec3 {
        let lift = if self.through { 0.32 } else { 0.52 };
        let lower = if self.through { 0.75 } else { 0.81 };
        let progress = if t < lift {
            self.approach * (1. - (1. - t / lift).powi(2))
        } else {
            self.approach + (1. - self.approach) * volta::math::smoothstep((t - lift) / (1. - lift))
        };
        let end = self.landing.point;
        let mut p = self.from.lerp(end, progress);
        p.y = if t < lift {
            self.from.y + (self.peak - self.from.y) * (1. - (1. - t / lift).powi(2))
        } else {
            self.peak + (end.y - self.peak) * volta::math::smoothstep((t - lower) / (1. - lower))
        };
        p
    }
}

impl Sim {
    fn anchor(&self, hit: Hit, point: Vec3) -> Option<Anchor> {
        let (local, normal) = if hit.body == GROUND {
            (point, Vec3::Y)
        } else {
            let b = &self.world.bodies[self.world.find(hit.body)?];
            if !Anchor::stable(b, point) {
                return None;
            }
            (b.local(point), b.grid.rot.conjugate() * hit.normal)
        };
        Some(Anchor {
            body: hit.body,
            cell: hit.cell,
            local,
            normal,
            point,
        })
    }

    fn landing(&self, at: Vec3, reach: f32) -> Option<Anchor> {
        let hit = self.ray(at, DOWN, reach, 0)?;
        if hit.distance <= 0. || hit.normal.y < 0.643 {
            return None;
        }
        self.anchor(hit, at + DOWN * hit.distance)
    }

    // A ray which starts inside a solid reports distance zero. Never use
    // that synthetic normal as an exposed face or see past an occluder.
    fn face(&self, o: Vec3, d: Vec3, len: f32) -> Option<Climb> {
        let hit = self.ray(o, d, len, 0)?;
        if hit.distance < 0.001 || hit.normal.y.abs() > 0.76 {
            return None;
        }
        let outward = flat(hit.normal).normalize();
        if outward.dot(d) > -0.48 {
            return None;
        }
        let anchor = self.anchor(hit, o + d * hit.distance)?;
        Some(Climb {
            anchor,
            outward,
            entry: Entry::Attached,
        })
    }

    fn approach(&self) -> Option<Action> {
        let p = &self.player;
        let d = self.camera.forward();
        // Centre line first. The small side probes bridge cracks and the
        // mortar between blocks, without snapping a run to a side wall.
        let mut wall = None;
        let mut high = None;
        let mut blocked = false;
        for offset in [0., -0.15, 0.15] {
            let base = p.pos + self.camera.right() * offset;
            for height in [1.72, 1.28, 0.9, 0.46, 2.04] {
                if let Some(c) = self.face(base + Vec3::Y * height, d, REACH) {
                    blocked |= height < HEIGHT;
                    if height >= 1.16 && high.is_none() {
                        high = Some(c);
                    }
                    if wall.is_none_or(|w: Climb| (c.anchor.point - w.anchor.point).dot(d) < -0.06)
                    {
                        wall = Some(c);
                    }
                }
            }
            if wall.is_some() {
                break;
            }
        }
        let Some(wall) = wall else {
            return self.high_ledge().map(Action::Grab);
        };
        // Running through a door takes priority over grabbing its lintel.
        if p.grounded && !blocked {
            return self.high_ledge().map(Action::Grab);
        }
        if let Some(v) = self.over(wall, true) {
            return Some(Action::Over(v));
        }
        let wall = high?;
        if !self.visible(
            p.pos + Vec3::Y * 1.38,
            wall.anchor.point + wall.outward * 0.04,
            0,
        ) {
            return None;
        }
        Some(Action::Grab(wall))
    }

    // A thin slab can be above the usual chest rays. Offer a jump to
    // its exposed rim without catching the lintel of every open doorway.
    fn high_ledge(&self) -> Option<Climb> {
        let p = &self.player;
        if !p.grounded
            || self
                .ray(p.pos + Vec3::Y * HEIGHT, Vec3::Y, 1.32, 0)
                .is_some()
        {
            return None;
        }
        let d = self.camera.forward();
        for distance in [0.5, 0.8, 1.1, 1.4, 1.7] {
            let origin = p.pos + Vec3::Y * 3.35 + d * distance;
            let Some(top) = self.landing(origin, 1.28) else {
                continue;
            };
            let hand = p.pos.with_y(top.point.y - 0.065);
            if let Some(mut c) = self.face(hand, d, distance + 0.03)
                && c.anchor.body == top.body
                && self.visible(p.pos + Vec3::Y * 1.6, c.anchor.point + c.outward * 0.04, 0)
            {
                c.entry = Entry::Jumping;
                return Some(c);
            }
        }
        None
    }

    // Search for a walkable footprint in the opening ahead. Check the entire
    // path including headroom under the next floor, not just the top ray.
    fn over(&self, wall: Climb, running: bool) -> Option<Vault> {
        let from = self.player.pos;
        let d = -wall.outward;
        let distance = (wall.anchor.point - from).dot(d);
        if !(0.05..=REACH + 0.2).contains(&distance) {
            return None;
        }
        let at = from + d * distance;
        let top = at + Vec3::Y * (PULL_UP + 0.04);
        let lip = self.landing(top + d * 0.09, PULL_UP)?;
        let rise = lip.point.y - from.y;
        if !(0.42..=PULL_UP).contains(&rise) {
            return None;
        }
        let speed = flat(self.player.vel).length();
        let plan = |landing: Anchor, through: bool| {
            let len = flat(landing.point - from).length();
            let height = lip.point.y.max(landing.point.y);
            let v = Vault {
                landing,
                from,
                t: 0.,
                duration: if through {
                    (len / speed.max(6.8)).clamp(0.27, 0.46)
                } else {
                    (0.19 + rise * 0.086 + len * 0.036).clamp(0.26, 0.46)
                },
                peak: height + if through { 0.26 } else { 0.09 },
                approach: if running {
                    ((distance - RADIUS - 0.045) / len).clamp(0., 0.55)
                } else {
                    0.
                },
                through,
                carry: if through {
                    speed.max(4.6) * 0.94
                } else {
                    speed * 0.8
                },
            };
            (1..=10)
                .all(|i| self.clear(v.position(i as f32 * 0.1), 0))
                .then_some(v)
        };
        if running && rise <= 1.32 {
            for k in 1..=9 {
                let beyond = lip.point + d * (k as f32 * 0.15) + Vec3::Y * 0.14;
                if self.ray(beyond, DOWN, 0.34, 0).is_some() {
                    continue;
                }
                if let Some(end) = self.landing(beyond + d * 0.49, rise + 0.85)
                    && (end.point.y - from.y).abs() < 0.66
                    && let Some(v) = plan(end, true)
                {
                    return Some(v);
                }
                break;
            }
        }
        for depth in [0.61, 0.43, 0.85, 0.26, 1.03] {
            let Some(end) = self.landing(top + d * depth, PULL_UP) else {
                continue;
            };
            if end.point.y >= lip.point.y - 0.32
                && end.point.y - from.y <= PULL_UP
                && let Some(v) = plan(end, false)
            {
                return Some(v);
            }
        }
        None
    }

    fn ledge_below(&self) -> Option<Climb> {
        let p = self.player.pos;
        let d = self.camera.forward();
        for reach in [0.57, 0.94, 1.3] {
            let edge = p + d * reach;
            if self.ray(edge + Vec3::Y * 0.08, DOWN, 0.9, 0).is_some() {
                continue;
            }
            if let Some(mut c) = self.face(edge - Vec3::Y * 0.11, -d, reach + 0.15) {
                let outside = c.anchor.point + c.outward * STANDOFF;
                if !self.clear(outside.with_y(p.y), 0) || !self.clear(outside - Vec3::Y * 1.47, 0) {
                    continue;
                }
                c.entry = Entry::Lowering;
                return Some(c);
            }
        }
        None
    }

    pub(super) fn approach_prompt(&mut self) -> String {
        if self.player.cooldown > 0. || self.input.fire {
            return String::new();
        }
        match self.approach() {
            Some(Action::Over(v)) => {
                self.target = Some(v.landing.point);
                let jump = self.prompts.jump.label();
                if v.through {
                    format!("{jump}  Vault")
                } else {
                    format!("{jump}  Pull up")
                }
            }
            Some(Action::Grab(c)) => {
                self.target = Some(c.anchor.point);
                let jump = self.prompts.jump.label();
                if c.entry == Entry::Jumping {
                    format!("{jump}  Jump to ledge")
                } else if self.input.touch {
                    format!("Sprint to climb · {jump} to grab")
                } else {
                    format!(
                        "{} + forward  Climb    {jump}  Grab",
                        self.prompts.sprint.label()
                    )
                }
            }
            None if self.player.grounded && self.ledge_below().is_some() => {
                format!("{}  Hang from edge", self.prompts.descend.label())
            }
            None => String::new(),
        }
    }

    pub(super) fn climb_prompt(&mut self, climb: Climb) -> String {
        if climb.entry == Entry::Jumping {
            self.target = Some(climb.anchor.point);
            return format!(
                "{} forward to pull up · Back to drop",
                self.prompts.movement.label()
            );
        }
        if climb.entry == Entry::Attached
            && let Some(v) = self.over(climb, false)
        {
            self.target = Some(v.landing.point);
            return format!(
                "{} to pull up · Move sideways to traverse · Back to drop",
                self.prompts.jump.label()
            );
        }
        let jump = self.prompts.jump.label();
        if self.input.touch {
            format!("{jump} to boost · Stick back to drop")
        } else {
            format!(
                "{} climb / traverse   {jump} boost   {} down   Back to drop",
                self.prompts.movement.label(),
                self.prompts.descend.label()
            )
        }
    }

    fn start_action(&mut self, action: Action) {
        let p = &mut self.player;
        p.mode = match action {
            Action::Grab(c) => {
                p.heading = heading(-c.outward);
                p.climb_weight = 0.;
                p.climb_phase = 0.;
                Mode::Climb(c)
            }
            Action::Over(v) => {
                p.heading = heading(flat(v.landing.point - p.pos));
                Mode::Vault(v)
            }
        };
        p.footing = None;
        p.vel = Vec3::ZERO;
        if matches!(p.mode, Mode::Climb(c) if c.entry == Entry::Jumping) {
            p.vel.y = JUMP;
            self.world.sound("jump");
        }
        p.jump_buffer = 0.;
        p.grace = 0.;
        p.boost = 0.;
        p.grounded = false;
        p.run = false;
        p.wait_space = self.input.space;
    }

    fn release(&mut self, outward: Vec3) {
        let p = &mut self.player;
        p.mode = Mode::Free;
        p.cooldown = 0.26;
        p.grounded = false;
        p.vel = outward * 1.25 - Vec3::Y * 0.65;
        p.wait_space = self.input.space;
        p.boost = 0.;
    }

    fn vault(&mut self, mut v: Vault, dt: f32) {
        if self.input.forward < 0. && v.t < 0.32 {
            self.release(flat(v.from - v.landing.point).normalize_or_zero());
            return;
        }
        let Some((end, normal)) = v.landing.resolve(self) else {
            self.release(Vec3::ZERO);
            return;
        };
        let shift = end - v.landing.point;
        v.landing.point = end;
        v.peak += shift.y;
        v.t = (v.t + dt / v.duration).min(1.);
        let next = v.position(v.t);
        if normal.y < 0.643 || !self.clear(next, 0) {
            self.release(Vec3::ZERO);
            return;
        }
        let p = &mut self.player;
        p.pos = next;
        p.mode = Mode::Vault(v);
        if v.t >= 1. {
            p.mode = Mode::Free;
            p.grounded = true;
            p.footing = Some(v.landing);
            p.recovery = 0.04;
            p.wait_space = self.input.space;
            let speed = if v.through {
                v.carry
            } else if self.input.forward > 0. {
                v.carry.max(WALK * 0.68)
            } else {
                0.
            };
            p.vel = flat(end - v.from).normalize_or_zero() * speed;
        }
    }

    // Cast from just outside the climber. Lower probes keep the feet clear
    // of protruding courses while the hands reach for a recessed section.
    fn contact(&self, root: Vec3, n: Vec3) -> Option<Climb> {
        let mut best = None;
        let mut closest = 1.46;
        for y in [1.91, 2.09, 1.68, 1.43, 1.16, 0.91, 0.65, 0.4, 0.14] {
            let start = root + Vec3::Y * y + n * 0.68;
            if let Some(c) = self.face(start, -n, 0.68 + closest) {
                let distance = (root - c.anchor.point).dot(n);
                if best.is_none() && y < 1.16 {
                    return None;
                }
                if distance < closest - 0.015 {
                    closest = distance;
                    best = Some(c);
                }
            }
        }
        best
    }

    fn climb(&mut self, mut c: Climb, dt: f32) {
        let input = self.input;
        if input.forward < 0. {
            self.release(c.outward);
            return;
        }
        if let Some((at, normal)) = c.anchor.resolve(self)
            && normal.y.abs() <= 0.76
        {
            self.player.pos += at - c.anchor.point;
            c.anchor.point = at;
            c.outward = flat(normal).normalize();
        } else {
            // Splitting a body remaps its cells. Only rebind to a face that
            // still exists at the exact grip, never reach through a new hole.
            let Some(replacement) = self.face(c.anchor.point + c.outward * 0.11, -c.outward, 0.22)
            else {
                self.release(c.outward);
                return;
            };
            c.anchor = replacement.anchor;
        }
        let pos = self.player.pos;
        let n = c.outward;
        if c.entry == Entry::Jumping {
            let goal = c.anchor.point + n * STANDOFF;
            let mut root = pos + flat(goal - pos).clamp_length_max(6.8 * dt);
            root.y += self.player.vel.y * dt - 12. * dt * dt;
            self.player.vel.y -= 24. * dt;
            let next = self.push(root, RADIUS, HEIGHT, 0);
            if next.distance(pos) > 0.16 || !self.clear(next, 0) || self.player.vel.y < 0. {
                self.release(n);
                return;
            }
            self.player.pos = next;
            if goal.y - next.y <= 2. && flat(goal - next).length() < 0.32 {
                c.entry = Entry::Attached;
                self.player.vel = Vec3::ZERO;
            }
            self.player.mode = Mode::Climb(c);
            return;
        }
        if c.entry == Entry::Lowering {
            let target = c.anchor.point + n * STANDOFF - Vec3::Y * 1.47;
            let across = flat(target - pos);
            let next = if across.length() > 0.015 {
                pos + across.clamp_length_max(6.4 * dt)
            } else {
                pos + (target - pos).clamp_length_max(6.2 * dt)
            };
            if !self.clear(next, 0) {
                self.release(n);
                return;
            }
            self.player.pos = next;
            if next.distance_squared(target) <= 0.001 {
                c.entry = Entry::Attached;
            }
            self.player.mode = Mode::Climb(c);
            return;
        }
        let p = &mut self.player;
        p.boost = if input.jump { 0.19 } else { p.boost - dt };
        let dy = if input.descend {
            -1.
        } else if p.boost > 0. {
            1.
        } else {
            input.forward
        };
        let stride = if p.boost > 0. {
            7.4
        } else if input.sprint {
            4.6
        } else {
            STRIDE
        };
        if dy > 0.
            && let Some(v) = self.over(c, false)
        {
            self.start_action(Action::Over(v));
            return;
        }

        let tangent = Vec3::Y.cross(n) * input.side;
        let wish = (Vec3::Y * dy + tangent).normalize_or_zero();
        let motion = (Vec3::Y * wish.y * stride + flat(wish) * 3.45) * dt;
        let mut root = pos + motion;
        if dy < 0.
            && let Some(floor) = self.landing(pos + Vec3::Y * 0.05, 0.14)
        {
            self.player.pos = floor.point;
            self.player.mode = Mode::Free;
            self.player.grounded = true;
            self.player.cooldown = 0.15;
            self.player.footing = Some(floor);
            return;
        }

        let mut next = self.contact(root, n);
        if input.side != 0. {
            // Inside corner in the direction of travel, or a return face
            // around an exposed edge. Never turn on vertical input alone.
            if let Some(turn) = self.face(pos + Vec3::Y * 1.42, tangent, STANDOFF) {
                next = Some(turn);
            } else if next.is_none() && (c.anchor.point - root).dot(tangent) > 0. {
                // During the first quarter-turn the new wall is still
                // alongside the hands, just out of the chest ray's path.
                next = Some(c);
            } else if next.is_none() {
                let corner = root - n * (STANDOFF + 0.14) + Vec3::Y * 1.42;
                next = self.face(corner + tangent * 0.52, -tangent, 0.91);
            }
        }
        let Some(next) = next else {
            self.player.mode = Mode::Climb(c);
            self.player.climb_weight *= 1. - blend(22., dt);
            return;
        };
        let gap = (root - next.anchor.point).dot(next.outward);
        root += next.outward * (STANDOFF - gap).clamp(-7.5 * dt, 7.5 * dt);
        // Make room for the shoulders before pulling past a jagged rim.
        // A single centre ray can pass between two projecting floor cells.
        if dy > 0. {
            let shoulders = root + Vec3::Y * 0.48;
            let clearance = (self.push(shoulders, RADIUS + 0.04, HEIGHT, 0) - shoulders).dot(n);
            if clearance > 0.001 {
                root += n * clearance;
                root = pos + (root - pos).clamp_length_max(0.095);
            }
        }
        let corrected = self.push(root, RADIUS, HEIGHT, 0);
        if corrected.distance_squared(pos) < 0.014 && self.clear(corrected, 0) {
            self.player.pos = corrected;
            c = next;
        }
        let p = &mut self.player;
        let delta = p.pos - pos;
        let travel = delta.dot(wish).max(0.);
        p.climb_weight += (f32::from(travel > 0.001) - p.climb_weight) * blend(24., dt);
        if wish != Vec3::ZERO {
            p.climb_dir = p.climb_dir.lerp(wish, blend(22., dt));
        }
        p.climb_phase = (p.climb_phase + travel * 0.52).fract();
        let turn = heading(-c.outward) - p.heading;
        p.heading += turn.sin().atan2(turn.cos()) * blend(24., dt);
        p.mode = Mode::Climb(c);
    }

    pub(super) fn follow_footing(&mut self) {
        if let Some(a) = self.player.footing.take()
            && self.player.mode == Mode::Free
            && self.player.grounded
            && let Some((at, _)) = a.resolve(self)
        {
            self.player.pos += at - a.point;
        }
    }

    pub(super) fn move_player(&mut self, dt: f32) {
        let input = self.input;
        match self.player.mode {
            Mode::Drive(i) => {
                self.player.pos = self.vehicles[i].pos + Vec3::Y * 0.15;
                self.player.vel = self.vehicles[i].vel;
            }
            Mode::Climb(c) => self.climb(c, dt),
            Mode::Vault(v) => self.vault(v, dt),
            Mode::Free => {
                let p = &mut self.player;
                if !input.space {
                    p.wait_space = false;
                }
                if input.jump || input.space && self.auto_jump && !p.wait_space {
                    p.jump_buffer = 0.14;
                }
                // A backwards jump is an escape from the wall, even if the
                // crosshair is still facing a valid grip.
                let manual = p.jump_buffer > 0. && input.forward >= 0.;
                let run = input.sprint && input.forward > 0. && !input.fire;
                if p.cooldown <= 0. && (manual || p.recovery <= 0.) {
                    if input.descend
                        && let Some(c) = self.ledge_below()
                    {
                        self.start_action(Action::Grab(c));
                        return;
                    }
                    if (manual || run || input.descend && !self.player.grounded)
                        && let Some(action) = self.approach()
                        && (manual
                            || !matches!(action, Action::Grab(c) if c.entry == Entry::Jumping))
                    {
                        self.start_action(action);
                        return;
                    }
                }
                let dir = (self.camera.forward() * input.forward
                    + self.camera.right() * input.side)
                    .normalize_or_zero();
                self.ground(dt, dir, input.sprint);
                if self.player.grounded {
                    self.player.footing = self
                        .landing(self.player.pos + Vec3::Y * 0.06, 0.13)
                        .filter(|a| a.body != GROUND);
                }
            }
        }
    }
}
