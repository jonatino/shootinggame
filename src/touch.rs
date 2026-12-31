//! Screen-space controls. A finger owns the action it started on until it lifts,
//! even when the player drags across the rest of the HUD.
use crate::game::{Mode, Sim};
use volta::{
    Bounds, InputSystem, Pinch, TouchStick, TouchTracker, Vec2, input_system::TouchPhase, rect,
    vec2,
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
            pause: rect(size.x - 54., 10., 44., 44.),
            weapon: rect(size.x - 202., 10., 142., 44.),
            blast: rect(10., 61., 106., 44.),
        }
    }

    pub fn transform(&self) -> volta::Transform2D {
        volta::Transform2D::new(self.area.start(), self.scale)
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
    pub look: Vec2,
    pub pinch: Option<f32>,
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

    pub fn update(&mut self, input: &mut InputSystem, seat: Seat, planted: bool) -> Frame {
        use Action::*;
        const BUTTONS: [(Action, &str); 6] = [
            (Jump, "jump"),
            (Down, "descend"),
            (Down, "crouch"),
            (Use, "interact"),
            (Detonate, "detonate"),
            (Fire, "fire"),
        ];
        let touches = input.touches();
        let mut taps = [false; BUTTONS.len()];
        let mut frame = Frame::default();
        let mut pan = Vec2::ZERO;
        let pinching = self.pinch.active();
        for t in touches.iter().filter(|t| t.is_real_touch()) {
            let p = self.layout.transform().unproject(t.position);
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
                    _ => {
                        for (idx, (button, _)) in BUTTONS.iter().enumerate() {
                            taps[idx] |= *button == action;
                        }
                    }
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
        let stick = self.stick().1;
        input.set_axis2("move", stick);
        input.set_held("sprint", stick.length() >= SPRINT_THRESHOLD);
        for (idx, (button, name)) in BUTTONS.into_iter().enumerate() {
            if taps[idx] {
                input.press(name)
            }
            input.set_held(name, self.held(button));
        }
        frame
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use volta::input_system::{Touch, TouchPhase::*, TouchSource};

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

    fn actions() -> InputSystem {
        let mut a = volta::Actions::default();
        crate::bind_actions(&mut a);
        InputSystem::with_actions(a)
    }
    fn feed(
        pad: &mut Pad,
        touches: &[Touch],
        input: &mut InputSystem,
        seat: Seat,
        planted: bool,
    ) -> Frame {
        input.replay_frame_input(volta::input_system::FrameInput {
            touches: touches.to_vec(),
            ..Default::default()
        });
        input.sample_actions();
        pad.update(input, seat, planted)
    }
    #[test]
    fn move_and_aim_while_firing_keep_their_owners() {
        let mut pad = pad();
        let mut a = actions();
        feed(
            &mut pad,
            &[
                finger(1, Started, 80., 280.),
                finger(2, Started, 605., 249.),
            ],
            &mut a,
            Seat::Foot,
            false,
        );
        assert!(pad.held(Action::Fire) && a.pressed("fire"));
        let drag = feed(
            &mut pad,
            &[finger(1, Moved, 83., 220.), finger(2, Moved, 677., 226.)],
            &mut a,
            Seat::Foot,
            false,
        );
        assert_eq!(pad.stick().1, Vec2::NEG_Y);
        assert!(
            pad.stick().1.length() >= SPRINT_THRESHOLD
                && pad.held(Action::Fire)
                && !a.pressed("fire")
        );
        assert_eq!(drag.look, vec2(72., -23.));
        assert!(!pad.held(Action::Jump));
        assert!(drag.pinch.is_none());
        let release = feed(
            &mut pad,
            &[finger(2, Cancelled, 0., 0.), finger(1, Moved, 106., 284.)],
            &mut a,
            Seat::Foot,
            false,
        );
        assert!(!pad.held(Action::Fire) && pad.stick().1.length() < SPRINT_THRESHOLD);
        assert_eq!(release.look, Vec2::ZERO);
        assert_eq!(pad.stick().1, vec2(0.5, 0.));
        feed(
            &mut pad,
            &[finger(1, Ended, 106., 284.)],
            &mut a,
            Seat::Foot,
            false,
        );
        assert_eq!(pad.stick().1, Vec2::ZERO);
    }

    #[test]
    fn taps_survive_until_one_tick_and_pause_clears_held_inputs() {
        let mut p = pad();
        let mut events = Vec::new();
        for (id, x, y) in [(1, 677., 226.), (2, 605., 319.), (3, 55., 80.)] {
            events.extend([finger(id, Started, x, y), finger(id, Ended, x, y)]);
        }
        events.push(finger(4, Started, 677., 295.));
        let mut a = actions();
        feed(&mut p, &events, &mut a, Seat::Foot, true);
        assert!(
            a.pressed("jump")
                && a.pressed_or_held("jump")
                && a.pressed("interact")
                && a.pressed("detonate")
                && a.pressed_or_held("descend")
        );
        feed(
            &mut p,
            &[finger(4, Moved, 677., 295.)],
            &mut a,
            Seat::Foot,
            true,
        );
        assert!(!a.pressed_or_held("jump") && !a.pressed("interact") && !a.pressed("detonate"));
        assert!(a.held("descend"));
        let frame = feed(
            &mut p,
            &[
                finger(1, Started, 677., 226.),
                finger(5, Started, 690., 30.),
            ],
            &mut a,
            Seat::Aircraft,
            false,
        );
        assert!(frame.pause);
        p.reset();
        feed(
            &mut p,
            &[finger(4, Moved, 677., 295.)],
            &mut a,
            Seat::Aircraft,
            false,
        );
        a.clear_touches();
        assert!(!a.pressed_or_held("jump") && !a.pressed_or_held("crouch"));
    }

    #[test]
    fn pinch_excludes_buttons_and_swiping_over_fire_does_not_shoot() {
        let mut a = actions();
        let mut p = pad();
        feed(
            &mut p,
            &[
                finger(1, Started, 360., 100.),
                finger(2, Started, 460., 100.),
            ],
            &mut a,
            Seat::Foot,
            false,
        );
        let frame = feed(
            &mut p,
            &[finger(1, Moved, 340., 100.), finger(2, Moved, 490., 100.)],
            &mut a,
            Seat::Foot,
            false,
        );
        assert_eq!(frame.pinch, Some(1.5));
        assert_eq!(frame.look, Vec2::ZERO);
        feed(
            &mut p,
            &[finger(1, Ended, 340., 100.), finger(2, Ended, 490., 100.)],
            &mut a,
            Seat::Foot,
            false,
        );
        let swipe = feed(
            &mut p,
            &[finger(3, Started, 500., 249.), finger(3, Ended, 605., 249.)],
            &mut a,
            Seat::Foot,
            false,
        );
        assert_eq!(swipe.look.x, 105.);
        assert!(!a.pressed("fire"));
    }

    #[test]
    fn safe_area_buttons_match_hits_in_both_orientations_and_vehicles() {
        use Action::*;
        for size in [vec2(320., 568.), vec2(740., 316.), vec2(900., 700.)] {
            let area = Bounds::from_size(vec2(42., 30.), size);
            let layout = Layout::new(area);
            for seat in [Seat::Foot, Seat::Car, Seat::Aircraft] {
                let mut p = Pad::new(area);
                let mut a = actions();
                for (id, (action, center, radius)) in layout.buttons(seat).enumerate() {
                    let pos = area.start() + center * layout.scale;
                    assert!(area.inset(radius * layout.scale).contains(pos));
                    feed(
                        &mut p,
                        &[finger(id as u64, Started, pos.x, pos.y)],
                        &mut a,
                        seat,
                        false,
                    );
                    assert!(p.held(action));
                }
                assert!(p.held(Jump) && p.held(Use));
                assert_eq!(p.held(Down), seat != Seat::Car);
                assert_eq!(p.held(Fire), seat == Seat::Foot);
            }
        }
    }
}
