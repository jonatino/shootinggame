use super::*;
use crate::touch::{Action, Pad, Seat};
use volta::{Bounds, actions::Device, input_system::TouchPhase};

const PANEL: u32 = 0x0c1116;
const SLATE: u32 = 0x202c37;
const MUTED: u32 = 0xb8c5cf;

fn mobile_panel(area: Bounds, expanded: bool) -> volta::Transform2D {
    let size = vec2(348., if expanded { 284. } else { 254. });
    fitted_panel(size, area.inset(10.), 1.12)
}

impl Hud {
    pub fn update_device(&mut self, ctx: &Context<'_>) {
        if ctx.input.actions.device() == Device::Touch || ctx.input.has_real_touch() {
            let area = ctx.safe_bounds();
            if self
                .touch
                .as_ref()
                .is_none_or(|pad| pad.layout.area != area)
            {
                self.slider.cancel();
                self.touch = Some(Pad::new(area));
            }
        } else if self.touch.take().is_some() {
            self.slider.cancel();
        }
    }

    pub(super) fn touch_menu(
        &mut self,
        ctx: &Context<'_>,
        prefs: &mut AutoSave<Prefs>,
        area: Bounds,
    ) -> bool {
        let panel = mobile_panel(area, self.expanded);
        if self.expanded {
            let screen = |x, y| panel.project(vec2(x, y));
            let track = Bounds::from_points(screen(166., 54.), screen(342., 98.));
            if let Some(value) =
                self.slider
                    .slider(ctx.input, track, screen(181., 0.).x..=screen(322., 0.).x)
            {
                set_sensitivity(prefs, value);
                return false;
            }
        }
        let Some(t) = ctx
            .input
            .touches()
            .iter()
            .find(|t| t.is_real_touch() && t.phase == TouchPhase::Started)
        else {
            return false;
        };
        let [x, y] = panel.unproject(t.position).to_array();
        if !(8.0..340.).contains(&x) {
            return false;
        }
        if self.expanded {
            match y as i32 {
                5..=53 if x > 238. => self.expanded = false,
                98..=141 => Setting::Invert.toggle(prefs.edit()),
                142..=185 => Setting::Jump.toggle(prefs.edit()),
                186..=229 => Setting::Motion.toggle(prefs.edit()),
                230..=273 => Setting::Graphics.toggle(prefs.edit()),
                _ => {}
            }
        } else if (128.0..180.).contains(&y) {
            return true;
        } else if (188.0..240.).contains(&y) {
            if x < 174. {
                self.expanded = true;
            } else {
                self.sound = !self.sound;
            }
        }
        false
    }

    pub(super) fn draw_touch_menu(&self, c: &mut Canvas, area: Bounds, prefs: &Prefs) {
        let panel = mobile_panel(area, self.expanded);
        let size = c.rc.size();
        c.box_at(0., 0., size.x, size.y, 0x050608, 0.54);
        c.transformed(panel, |c| {
            let h = if self.expanded { 284. } else { 254. };
            c.round(0., 0., 348., h, 0x526170, 1.);
            c.round(1., 1., 346., h - 2., PANEL, 0.98);
            if !self.expanded {
                c.label(
                    20.,
                    15.,
                    if self.played { "PAUSED" } else { "PROXY CLIMB" },
                    24.,
                    GOLD,
                );
                for (i, text) in [
                    "Push the left stick to walk or sprint.",
                    "Run at walls to climb. Pinch to zoom.",
                    "Swipe to aim or drag FIRE as you shoot.",
                ]
                .iter()
                .enumerate()
                {
                    c.label(20., 54. + 20. * i as f32, text, 13., MUTED);
                }
                c.round(18., 128., 312., 52., GOLD, 1.);
                c.centered(
                    174.,
                    144.,
                    if self.played {
                        "TAP TO RESUME"
                    } else {
                        "TAP TO PLAY"
                    },
                    16.,
                    PANEL,
                );
                c.round(18., 190., 151., 46., SLATE, 1.);
                c.centered(93., 204., "SETTINGS", 14., PALE);
                c.round(179., 190., 151., 46., SLATE, 1.);
                c.centered(
                    254.,
                    204.,
                    if self.sound { "SOUND ON" } else { "SOUND OFF" },
                    14.,
                    if self.sound { GOLD } else { PALE },
                );
                return;
            }
            c.label(18., 15., "SETTINGS", 20., GOLD);
            c.round(246., 10., 84., 38., SLATE, 1.);
            c.centered(288., 20., "BACK", 14., WHITE);
            c.label(
                18.,
                67.,
                &format!("Look speed {:.2}×", prefs.sensitivity),
                13.,
                PALE,
            );
            let dist = (prefs.sensitivity - 0.25) / 2.25 * 141.;
            c.box_at(181., 74., 141., 4., 0x455566, 1.);
            c.box_at(181., 74., dist, 4., GOLD, 1.);
            c.disc(vec2(181. + dist, 76.), 9., GOLD, 1.);
            let toggle = |on| if on { "On" } else { "Off" };
            for (i, (label, value)) in [
                ("Invert vertical look", toggle(prefs.invert_y)),
                ("Hold to repeat jumps", toggle(prefs.auto_jump)),
                ("Camera motion", prefs.motion_label()),
                ("Graphics", prefs.quality_label()),
            ]
            .iter()
            .enumerate()
            {
                let y = 120. + i as f32 * 44.;
                c.label(18., y - 8., label, 13., PALE);
                c.round(200., y - 17., 130., 34., SLATE, 1.);
                c.centered(258., y - 8., value, 13., WHITE);
                c.chevron(vec2(316., y), Vec2::X, 4., GOLD);
            }
        });
    }
}

impl Canvas<'_, '_> {
    fn disc(&mut self, p: Vec2, radius: f32, color: u32, alpha: f32) {
        self.rc
            .circle(p, radius, Color::from_hex(color).with_alpha(alpha));
    }

    fn chevron(&mut self, p: Vec2, dir: Vec2, r: f32, color: u32) {
        for side in [-r, r] {
            let start = p - dir * r * 0.35 + dir.perp() * side;
            self.rc
                .line(start, p + dir * r * 0.5, 2.4, Color::from_hex(color));
        }
    }

    fn tile(&mut self, b: Bounds, color: u32) {
        self.round(b.start_x, b.start_y, b.width(), b.height(), color, 0.84);
    }
}

impl Pad {
    pub(super) fn draw(&self, c: &mut Canvas, sim: &Sim, health_color: u32) {
        use Action::*;
        let layout = &self.layout;
        c.transformed(layout.transform(), |c| {
            let seat = Seat::of(sim);
            let hp = sim.player.hp;
            c.round(10., 10., 106., 44., PANEL, 0.84);
            c.box_at(19., 22., 10., 4., health_color, 1.);
            c.box_at(22., 19., 4., 10., health_color, 1.);
            c.label(33., 16., &format!("{hp:.0}"), 12., WHITE);
            c.centered(84., 17., &format!("KILLS {}", sim.combat.kills), 10., GOLD);
            c.box_at(19., 37., 88., 6., 0x394049, 1.);
            c.box_at(19., 37., 88. * hp / 100., 6., health_color, 1.);

            c.tile(layout.pause, PANEL);
            let p = layout.pause.center();
            for dx in [-7., 2.] {
                c.box_at(p.x + dx, p.y - 9., 5., 18., WHITE, 1.);
            }
            let weapon = sim.combat.weapon;
            let charges = sim.combat.charges.len();
            if charges > 0 {
                c.tile(
                    layout.blast,
                    if self.held(Detonate) { SLATE } else { PANEL },
                );
                c.centered(
                    layout.blast.center_x(),
                    layout.blast.center_y() - 8.,
                    &format!("BLAST ×{charges}"),
                    13.,
                    GOLD,
                );
            }
            let p = layout.weapon.center();
            if let game::Mode::Drive(i) = sim.player.mode {
                c.tile(layout.weapon, PANEL);
                c.centered(
                    p.x,
                    p.y - 9.,
                    &format!("{:.0} km/h", sim.vehicles[i].vel.length() * 3.6),
                    14.,
                    GOLD,
                );
            } else {
                c.tile(
                    layout.weapon,
                    if self.held(Previous) || self.held(Next) {
                        SLATE
                    } else {
                        PANEL
                    },
                );
                let name = match weapon {
                    4 => "A-10 20MM",
                    5 => "CHARGES",
                    _ => combat::NAMES[weapon],
                };
                c.centered(p.x, p.y - 17., name, 13., GOLD);
                c.centered(
                    p.x,
                    p.y + 1.,
                    if weapon == 5 { "7 m RANGE" } else { "∞ AMMO" },
                    11.,
                    PALE,
                );
                for sign in [-1., 1.] {
                    c.chevron(p + vec2(56. * sign, 0.), Vec2::X * sign, 6., WHITE);
                }
            }
            let (center, axis) = self.stick();
            let sprint = axis.length() >= touch::SPRINT_THRESHOLD && seat == Seat::Foot;
            c.disc(center, 57., PANEL, 0.48);
            for dir in [Vec2::X, Vec2::NEG_X, Vec2::Y, Vec2::NEG_Y] {
                c.chevron(
                    center + dir * 45.,
                    dir,
                    6.,
                    if sprint { GOLD } else { PALE },
                );
            }
            let knob = center + axis * 38.;
            c.disc(knob, 23., DARK, 0.6);
            c.disc(knob, 21., if self.held(Move) { GOLD } else { WHITE }, 0.85);
            if sprint {
                c.centered(knob.x, knob.y - 7., "RUN", 11., DARK);
            }
            for (action, p, radius) in layout.buttons(seat) {
                let held = self.held(action);
                let accent = if action == Fire { GOLD } else { WHITE };
                let fg = if held { PANEL } else { accent };
                c.disc(p, radius, PANEL, 0.67);
                c.disc(p, radius - 1.5, accent, if held { 0.95 } else { 0.5 });
                if !held {
                    c.disc(p, radius - 3., PANEL, 0.78);
                }
                let label = match action {
                    Fire if weapon == 5 => "PLANT",
                    Fire => "FIRE",
                    Jump => match seat {
                        Seat::Foot => "JUMP",
                        Seat::Car => "BRAKE",
                        Seat::Aircraft => "RISE",
                    },
                    Down => "DOWN",
                    Use if seat == Seat::Foot => "USE",
                    Use => "EXIT",
                    _ => unreachable!(),
                };
                let y = match action {
                    Fire => {
                        let target = p - vec2(0., 8.);
                        c.disc(target, 3., fg, 1.);
                        for dir in [Vec2::X, Vec2::NEG_X, Vec2::Y, Vec2::NEG_Y] {
                            let a = target + dir * 6.;
                            c.rc.line(a, a + dir * 6., 2.5, Color::from_hex(fg));
                        }
                        6.
                    }
                    Jump | Down if seat != Seat::Car => {
                        c.chevron(
                            p - vec2(0., 8.),
                            if action == Jump { Vec2::NEG_Y } else { Vec2::Y },
                            8.,
                            fg,
                        );
                        0.
                    }
                    _ => -8.,
                };
                c.centered(
                    p.x,
                    p.y + y,
                    label,
                    if action == Fire { 14. } else { 12. },
                    fg,
                );
            }

            if !sim.hint.is_empty() {
                let w = layout.size.x;
                let (size, text_width) = c.hint_size(&sim.hint, w - 42., 13.);
                let width = text_width + 22.;
                let x = (w - width) * 0.5;
                let y = if x > 165. {
                    layout.size.y - 48.
                } else if charges > 0 && x < layout.blast.end_x + 6. {
                    layout.blast.end_y + 6.
                } else {
                    62.
                };
                c.round(x, y, width, 30., PANEL, 0.85);
                c.centered(w * 0.5, y + (28. - size) * 0.5, &sim.hint, size, WHITE);
            }
        });
    }
}
