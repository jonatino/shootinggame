//! Screen-space controls. A finger owns the action it started on until it lifts,
//! even when the player drags across the rest of the HUD.
use crate::game::{Mode, Sim};
use volta::{
    Actions, Bounds, Pinch, TouchStick, TouchTracker, Vec2,
    glam::vec2,
    input_system::{Touch, TouchPhase},
};

pub const SPRINT_THRESHOLD: f32 = 0.9;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Move,
    Look,
    Fire,
    Jump,
    Down,
    Use,
    Detonate,
    Previous,
    Next,
    Pause,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Seat {
    Foot,
    Car,
    Aircraft,
}

impl Seat {
    pub fn of(sim: &Sim) -> Self {
        match sim.player.mode {
            Mode::Drive(i) if sim.level.fleet[i].flight => Self::Aircraft,
            Mode::Drive(_) => Self::Car,
            _ => Self::Foot,
        }
    }
}

// Both drawing and targeting use these coordinates, relative to the safe area.
pub struct Layout {
    pub area: Bounds,
    pub scale: f32,
    pub size: Vec2,
    pub stick: Vec2,
    pub pause: Bounds,
    pub weapon: Bounds,
    pub blast: Bounds,
}

impl Layout {
    pub fn new(area: Bounds) -> Self {
        let scale = (area.size().min_element() / 380.)
            .clamp(1., 1.22)
            .min(area.width() / 320.)
            .min(area.height() / 254.)
            .max(0.1);
        let size = area.size() / scale;
        Self {
            area,
            scale,
            size,
            stick: vec2(83., size.y - 87.),
            pause: Bounds::from_size(vec2(size.x - 54., 10.), Vec2::splat(44.)),
            weapon: Bounds::from_size(vec2(size.x - 202., 10.), vec2(142., 44.)),
            blast: Bounds::from_size(vec2(10., 61.), vec2(106., 44.)),
        }
    }

    pub fn buttons(&self, seat: Seat) -> impl Iterator<Item = (Action, Vec2, f32)> {
        use Action::*;
        [
            (Fire, vec2(115., 111.), 36.),
            (Jump, vec2(43., 134.), 29.),
            (Down, vec2(43., 65.), 29.),
            (Use, vec2(115., 41.), 26.),
        ]
        .into_iter()
        .filter(move |(action, _, _)| match action {
            Fire => seat == Seat::Foot,
            Down => seat != Seat::Car,
            _ => true,
        })
        .map(|(action, offset, radius)| (action, self.size - offset, radius))
    }

    fn hit(&self, p: Vec2, seat: Seat, planted: bool) -> Action {
        use Action::*;
        if self.pause.contains(p) {
            return Pause;
        }
        if seat == Seat::Foot && self.weapon.contains(p) {
            return if p.x < self.weapon.start_x + 44. {
                Previous
            } else {
                Next
            };
        }
        if planted && self.blast.contains(p) {
            return Detonate;
        }
        for (action, center, r) in self.buttons(seat) {
            if p.distance(center) <= r + 4. {
                return action;
            }
        }
        if p.x < self.size.x * 0.47 && p.y > self.size.y * 0.42 {
            Move
        } else {
            Look
        }
    }
}

struct Finger {
    action: Action,
    start: Vec2,
    position: Vec2,
}

#[derive(Default)]
pub struct Frame {
    pub stick: Vec2,
    pub look: Vec2,
    pub pinch: Option<f32>,
    started: Vec<Action>,
    pub weapon_step: i32,
    pub pause: bool,
}

pub struct Pad {
    pub layout: Layout,
    fingers: TouchTracker<Finger>,
    pinch: Pinch,
}

impl Pad {
    pub fn new(area: Bounds) -> Self {
        Self {
            layout: Layout::new(area),
            fingers: TouchTracker::new(),
            pinch: Pinch::default(),
        }
    }

    pub fn reset(&mut self) {
        self.fingers.clear();
        self.pinch = Pinch::default();
    }

    pub fn held(&self, action: Action) -> bool {
        self.fingers.values().any(|f| f.action == action)
    }

    pub fn stick(&self) -> (Vec2, Vec2) {
        let Some(f) = self.fingers.values().find(|f| f.action == Action::Move) else {
            return (self.layout.stick, Vec2::ZERO);
        };
        // Keep the floating pad clear of the fire button on narrow screens.
        let center = f
            .start
            .clamp(Vec2::splat(60.), self.layout.size - vec2(214., 60.));
        let mut offset = f.position - f.start;
        // A slight downward drift during a sideways traverse would drop the climber.
        if offset.y.abs() < offset.x.abs() * 0.22 {
            offset.y = 0.;
        }
        if offset.x.abs() < offset.y.abs() * 0.15 {
            offset.x = 0.;
        }
        (center, TouchStick::new(6., 40.).axis(offset))
    }

    pub fn sample(&mut self, touches: &[Touch], seat: Seat, planted: bool) -> Frame {
        use Action::*;
        let mut frame = Frame::default();
        let mut pan = Vec2::ZERO;
        let pinching = self.pinch.active();
        for t in touches.iter().filter(|t| t.is_real_touch()) {
            let p = (t.position - self.layout.area.start()) / self.layout.scale;
            if t.phase == TouchPhase::Started {
                let action = self.layout.hit(p, seat, planted);
                if action != Look && self.held(action) {
                    continue;
                }
                match action {
                    Pause => frame.pause = true,
                    Previous => frame.weapon_step -= 1,
                    Next => frame.weapon_step += 1,
                    Move | Look => {}
                    _ => frame.started.push(action),
                }
                self.fingers.insert(
                    t.id,
                    Finger {
                        action,
                        start: p,
                        position: p,
                    },
                );
            } else {
                self.fingers.track(t.id, t.phase, |finger| {
                    if t.phase != TouchPhase::Cancelled {
                        let delta = p - finger.position;
                        match finger.action {
                            Look => pan += delta,
                            Fire => frame.look += delta,
                            _ => {}
                        }
                        finger.position = p;
                    }
                });
            }
        }
        // Pinching only involves fingers on open ground, never the stick or FIRE.
        let fingers = &self.fingers;
        frame.pinch = self
            .pinch
            .update(touches.iter(), |t| {
                fingers.get(&t.id).is_some_and(|f| f.action == Look)
            })
            .map(|(ratio, _)| ratio);
        if !pinching && !self.pinch.active() {
            frame.look += pan;
        }
        frame.stick = self.stick().1;
        frame
    }

    pub fn apply(&self, frame: &Frame, actions: &mut Actions) {
        use Action::*;
        actions.set_axis2("move", frame.stick);
        actions.set_held("sprint", frame.stick.length() >= SPRINT_THRESHOLD);
        for (button, name) in [
            (Jump, "jump"),
            (Down, "descend"),
            (Down, "crouch"),
            (Use, "interact"),
            (Detonate, "detonate"),
            (Fire, "fire"),
        ] {
            actions.set_held(name, self.held(button));
            if frame.started.contains(&button) {
                actions.press(name);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use volta::input_system::{TouchPhase::*, TouchSource};

    fn pad() -> Pad {
        Pad::new(Bounds::from_size(Vec2::ZERO, vec2(720., 360.)))
    }

    fn finger(id: u64, phase: TouchPhase, x: f32, y: f32) -> Touch {
        Touch {
            id,
            phase,
            position: vec2(x, y),
            source: TouchSource::RealTouch,
            time_ms: 0,
        }
    }

    #[test]
    fn move_and_aim_while_firing_keep_their_owners() {
        let mut pad = pad();
        let play = |p: &mut Pad, events: &[Touch]| p.sample(events, Seat::Foot, false);
        let start = play(
            &mut pad,
            &[
                finger(1, Started, 80., 280.),
                finger(2, Started, 605., 249.),
            ],
        );
        assert!(pad.held(Action::Fire) && start.started.contains(&Action::Fire));
        let drag = play(
            &mut pad,
            &[finger(1, Moved, 83., 220.), finger(2, Moved, 677., 226.)],
        );
        assert_eq!(drag.stick, Vec2::NEG_Y);
        assert!(
            drag.stick.length() >= SPRINT_THRESHOLD
                && pad.held(Action::Fire)
                && !drag.started.contains(&Action::Fire)
        );
        assert_eq!(drag.look, vec2(72., -23.));
        assert!(!pad.held(Action::Jump));
        assert!(drag.pinch.is_none());
        let release = play(
            &mut pad,
            &[finger(2, Cancelled, 0., 0.), finger(1, Moved, 106., 284.)],
        );
        assert!(!pad.held(Action::Fire) && release.stick.length() < SPRINT_THRESHOLD);
        assert_eq!(release.look, Vec2::ZERO);
        assert_eq!(release.stick, vec2(0.5, 0.));
        let stop = play(&mut pad, &[finger(1, Ended, 106., 284.)]);
        assert_eq!(stop.stick, Vec2::ZERO);
    }

    #[test]
    fn taps_survive_until_one_tick_and_pause_clears_held_inputs() {
        let mut p = pad();
        let mut events = Vec::new();
        for (id, x, y) in [(1, 677., 226.), (2, 605., 319.), (3, 55., 80.)] {
            events.extend([finger(id, Started, x, y), finger(id, Ended, x, y)]);
        }
        events.push(finger(4, Started, 677., 295.));
        let mut a = Actions::default();
        for name in [
            "move", "sprint", "jump", "descend", "crouch", "interact", "detonate", "fire",
        ] {
            a.bind(name, []);
        }
        a.sample(&Default::default());
        let frame = p.sample(&events, Seat::Foot, true);
        p.apply(&frame, &mut a);
        a.sample(&Default::default());
        let frame = p.sample(&[finger(4, Moved, 677., 295.)], Seat::Foot, true);
        p.apply(&frame, &mut a);
        let mut clock = volta::simulation::FixedStep::new(120, 4);
        let mut tick = |a: &mut Actions| {
            let mut input = crate::game::Controls::default();
            a.run(&mut clock, 1. / 120., |a| {
                input.jump = a.pressed("jump");
                input.space = a.pressed_or_held("jump");
                input.ctrl = a.pressed_or_held("crouch");
                input.interact = a.pressed("interact");
                input.detonate = a.pressed("detonate");
                input.descend = a.pressed_or_held("descend");
            });
            input
        };
        let first = tick(&mut a);
        assert!(first.jump && first.space && first.interact && first.detonate && first.descend);
        let second = tick(&mut a);
        assert!(!second.jump && !second.space && !second.interact && !second.detonate);
        assert!(second.descend);
        let frame = p.sample(
            &[
                finger(1, Started, 677., 226.),
                finger(5, Started, 690., 30.),
            ],
            Seat::Aircraft,
            false,
        );
        assert!(frame.pause);
        p.reset();
        p.sample(&[finger(4, Moved, 677., 295.)], Seat::Aircraft, false);
        a.cancel_all();
        let cleared = tick(&mut a);
        assert!(!cleared.space && !cleared.ctrl && !cleared.jump);
    }

    #[test]
    fn pinch_excludes_buttons_and_swiping_over_fire_does_not_shoot() {
        let mut p = pad();
        p.sample(
            &[
                finger(1, Started, 360., 100.),
                finger(2, Started, 460., 100.),
            ],
            Seat::Foot,
            false,
        );
        let frame = p.sample(
            &[finger(1, Moved, 340., 100.), finger(2, Moved, 490., 100.)],
            Seat::Foot,
            false,
        );
        assert_eq!(frame.pinch, Some(1.5));
        assert_eq!(frame.look, Vec2::ZERO);
        p.sample(
            &[finger(1, Ended, 340., 100.), finger(2, Ended, 490., 100.)],
            Seat::Foot,
            false,
        );
        let swipe = p.sample(
            &[finger(3, Started, 500., 249.), finger(3, Ended, 605., 249.)],
            Seat::Foot,
            false,
        );
        assert_eq!(swipe.look.x, 105.);
        assert!(!swipe.started.contains(&Action::Fire));
    }

    #[test]
    fn safe_area_buttons_match_hits_in_both_orientations_and_vehicles() {
        use Action::*;
        for size in [vec2(320., 568.), vec2(740., 316.), vec2(900., 700.)] {
            let area = Bounds::from_size(vec2(42., 30.), size);
            let layout = Layout::new(area);
            for seat in [Seat::Foot, Seat::Car, Seat::Aircraft] {
                let mut p = Pad::new(area);
                for (id, (action, center, radius)) in layout.buttons(seat).enumerate() {
                    let pos = area.start() + center * layout.scale;
                    assert!(area.enlarge(-radius * layout.scale).contains(pos));
                    p.sample(&[finger(id as u64, Started, pos.x, pos.y)], seat, false);
                    assert!(p.held(action));
                }
                assert!(p.held(Jump) && p.held(Use));
                assert_eq!(p.held(Down), seat != Seat::Car);
                assert_eq!(p.held(Fire), seat == Seat::Foot);
            }
        }
    }
}
