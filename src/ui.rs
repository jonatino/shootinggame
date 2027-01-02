use super::*;
mod mobile;
use volta::{Draw, font::Font, rect, rgb};
use volta::{Vec2, glam::vec2};

const PLAY: volta::Bounds = rect(28., 133., 384., 44.);
const GOLD: u32 = 0xffd479;
const PALE: u32 = 0xe8e4da;
const WHITE: u32 = 0xffffff;
const DARK: u32 = 0x0a0c0e;
const HELP: &[&str] = &[
    "*move* move   *sprint* sprint",
    "Sprint forward to climb walls and rubble",
    "*descend* climb down / grab ledge   Back to drop",
    "Move sideways to traverse",
    "*jump* jump / vault / climb up",
    "*mouse* look   Click to lock, *RMB* drag",
    "*fire* shoot (∞ ammo)    *1/2/3/4/5* weapons",
    "Pistol / rifle / shotgun / RPG / A-10 20mm",
    "*6* demolition charges    *fire* plant",
    "*detonate* detonate in sequence",
    "*interact* pick up / enter / exit vehicle",
    "*wheel* camera   *mute* audio   *ESC* settings",
    "Driving  *move* drive / steer   *jump* brake",
    "Aircraft  *jump* rise   *crouch* descend",
    "*move* fly / yaw",
    "Military motor pool beyond the brick house",
    "south of spawn",
    "goal: blow everything up",
];
#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Quality {
    Balanced,
    Performance,
    #[serde(other)]
    High,
}
impl Quality {
    fn label(self) -> &'static str {
        match self {
            Self::High => "High",
            Self::Balanced => "Balanced",
            Self::Performance => "Performance",
        }
    }
}

#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Prefs {
    pub sensitivity: f32,
    pub invert_y: bool,
    pub camera_motion: f32,
    pub auto_jump: bool,
    pub quality: Quality,
    pub sound: bool,
}
impl Default for Prefs {
    fn default() -> Self {
        Self {
            sensitivity: 1.,
            invert_y: false,
            camera_motion: 1.,
            auto_jump: true,
            quality: if volta::Platform.prefers_touch() {
                Quality::Balanced
            } else {
                Quality::High
            },
            sound: false,
        }
    }
}
impl Prefs {
    pub fn normalize(&mut self) {
        self.sensitivity = self.sensitivity.clamp(0.25, 2.5);
        self.camera_motion = self.camera_motion.clamp(0., 1.);
    }

    fn motion_label(&self) -> &'static str {
        if self.camera_motion > 0.35 {
            "Full"
        } else if self.camera_motion > 0. {
            "Reduced"
        } else {
            "Off"
        }
    }
}

fn sensitivity(track: volta::Bounds, hit: volta::Bounds) -> volta::Slider {
    volta::Slider::new(track, 0.25..=2.5)
        .step(0.05)
        .hit_area(hit)
}

fn desktop_slider() -> volta::Slider {
    sensitivity(rect(282., 247., 128., 4.), rect(265., 232., 152., 36.))
}

enum Setting {
    Invert,
    Jump,
    Motion,
    Graphics,
}
impl Setting {
    fn toggle(self, prefs: &mut Prefs) {
        match self {
            Self::Invert => prefs.invert_y = !prefs.invert_y,
            Self::Jump => prefs.auto_jump = !prefs.auto_jump,
            Self::Motion => {
                prefs.camera_motion = if prefs.camera_motion > 0.35 {
                    0.35
                } else if prefs.camera_motion > 0. {
                    0.
                } else {
                    1.
                };
            }
            Self::Graphics => {
                prefs.quality = match prefs.quality {
                    Quality::High => Quality::Balanced,
                    Quality::Balanced => Quality::Performance,
                    Quality::Performance => Quality::High,
                };
            }
        }
    }
}
#[derive(Default)]
pub struct Hud {
    pub expanded: bool,
    pub played: bool,
    play_hovered: bool,
    pub slider: volta::Drag,
    pub touch: Option<touch::Pad>,
}
pub(crate) fn hint_text(sim: &Sim, touch: bool, prompt: impl Fn(&str) -> volta::Prompt) -> String {
    use game::Hint;
    let jump = || prompt("jump").touch_label("JUMP");
    let interact = || prompt("interact").touch_label("USE");
    let movement = || prompt("move").touch_label("STICK");
    let descend = || prompt("descend").touch_label("DOWN");
    match &sim.hint {
        Hint::None => String::new(),
        Hint::Message(text) => text.clone(),
        Hint::OnFoot => format!("On foot — {} to drive", interact().label()),
        Hint::ChargeLimit => format!(
            "CHARGE LIMIT · {} TO DETONATE",
            prompt("detonate").touch_label("BLAST").label()
        ),
        Hint::Drive(i) => {
            let spec = &sim.level.fleet[*i];
            if touch {
                let help = if spec.flight {
                    "Land before exiting"
                } else {
                    "Stick to steer and drive"
                };
                return format!("{} · {help}", spec.name);
            }
            let controls = if spec.flight {
                format!(
                    "{} fly / yaw · {} rise · {} descend · {} exit after landing",
                    movement().label(),
                    jump().label(),
                    prompt("crouch").label(),
                    interact().label()
                )
            } else {
                format!(
                    "{} drive / steer · {} brake · {} exit",
                    movement().label(),
                    jump().label(),
                    interact().label()
                )
            };
            format!(
                "{} · {:.0} km/h · {controls}",
                spec.name,
                sim.vehicles[*i].vel.length() * 3.6
            )
        }
        Hint::Enter(i) => {
            let spec = &sim.level.fleet[*i];
            format!(
                "{} — {} {}",
                interact().label(),
                if spec.flight { "pilot" } else { "drive" },
                spec.name
            )
        }
        Hint::Equip(w) => format!("{} — equip {}", interact().label(), combat::NAMES[*w]),
        Hint::Heal => format!("{} — restore health", interact().label()),
        Hint::Vault => format!("{}  Vault", jump().label()),
        Hint::PullUp => format!("{}  Pull up", jump().label()),
        Hint::JumpToLedge => format!("{}  Jump to ledge", jump().label()),
        Hint::Grab if touch => format!("Sprint to climb · {} to grab", jump().label()),
        Hint::Grab => format!(
            "{} + forward  Climb    {}  Grab",
            prompt("sprint").label(),
            jump().label()
        ),
        Hint::Hang => format!("{}  Hang from edge", descend().label()),
        Hint::Jumping => format!("{} forward to pull up · Back to drop", movement().label()),
        Hint::Mantle => format!(
            "{} to pull up · Move sideways to traverse · Back to drop",
            jump().label()
        ),
        Hint::Climb if touch => format!("{} to boost · Stick back to drop", jump().label()),
        Hint::Climb => format!(
            "{} climb / traverse   {} boost   {} down   Back to drop",
            movement().label(),
            jump().label(),
            descend().label()
        ),
    }
}

fn desktop_panel(size: Vec2, expanded: bool) -> volta::Transform2D {
    let height = if expanded { 506. } else { 250. };
    volta::Transform2D::fit(
        vec2(440., height),
        volta::Bounds::from_size(Vec2::ZERO, size).inset_xy(16., 12.),
        0.2..=1.,
    )
}
struct Canvas<'a, 'pass> {
    rc: &'a mut Draw<'pass>,
    font: &'a Font,
}
impl<'a> Canvas<'a, '_> {
    fn transformed(&mut self, t: volta::Transform2D, paint: impl FnOnce(&mut Canvas)) {
        let font = self.font;
        self.rc.transformed(t, |rc| paint(&mut Canvas { rc, font }));
    }
    fn box_at(&mut self, x: f32, y: f32, w: f32, h: f32, c: u32, alpha: f32) {
        self.rc.rect(rect(x, y, w, h), rgb(c).with_alpha(alpha));
    }
    fn slider(&mut self, slider: volta::Slider, value: f32) -> Vec2 {
        let track = slider.track();
        let thumb = slider.thumb(value);
        self.rc.rect(track, rgb(0x455566));
        self.rc
            .rect(track.split_horizontal(thumb.x - track.start_x).0, rgb(GOLD));
        thumb
    }
    fn round(&mut self, x: f32, y: f32, w: f32, h: f32, c: u32, a: f32) {
        self.rc
            .rounded_rect(rect(x, y, w, h), 5., rgb(c).with_alpha(a));
    }
    fn label(&mut self, x: f32, y: f32, text: &str, size: f32, color: u32) {
        self.text(x, y, text, size, color, volta::Anchor::TopLeft)
    }
    fn text(&mut self, x: f32, y: f32, text: &str, size: f32, color: u32, anchor: volta::Anchor) {
        self.layout(text, size, color, anchor)
            .at(vec2(x, y))
            .draw(self.rc);
    }
    fn layout<'t>(
        &self,
        text: &'t str,
        size: f32,
        color: u32,
        anchor: volta::Anchor,
    ) -> volta::TextLayout<'t>
    where
        'a: 't,
    {
        let label = self
            .font
            .text(text)
            .size(size)
            .anchor(anchor)
            .snap()
            .color(rgb(color));
        let label = if color == GOLD || size >= 14. {
            label.bold()
        } else {
            label
        };
        label.layout()
    }
    fn centered(&mut self, x: f32, y: f32, text: &str, size: f32, color: u32) {
        self.text(x, y, text, size, color, volta::Anchor::TopCenter)
    }
    fn line(&mut self, a: (f32, f32), b: (f32, f32), width: f32, color: u32) {
        self.rc.line(a.into(), b.into(), width, rgb(color))
    }
}
impl Hud {
    pub fn menu(&mut self, ctx: &volta::Context<'_>, prefs: &mut volta::AutoSave<Prefs>) -> bool {
        if let Some(pad) = &self.touch {
            return self.touch_menu(ctx, prefs, pad.layout.area);
        }
        let panel = desktop_panel(ctx.size(), self.expanded);
        let input = ctx.input.in_panel(panel);
        self.play_hovered = input.hovered(PLAY);
        if ctx.input.pressed(volta::Key::Enter) || input.clicked(PLAY) {
            return true;
        }
        if input.clicked(rect(28., 191., 384., 40.)) {
            self.slider.cancel();
            self.expanded = !self.expanded;
            return false;
        }
        if !self.expanded {
            return false;
        }

        if let Some(value) = desktop_slider().update(&input, &mut self.slider) {
            prefs.set(|p| &mut p.sensitivity, value);
            return false;
        }
        for (y, height, setting) in [
            (270., 35., Setting::Invert),
            (306., 37., Setting::Jump),
            (345., 37., Setting::Motion),
            (384., 40., Setting::Graphics),
        ] {
            if input.clicked(rect(23., y, 394., height)) {
                setting.toggle(prefs.edit());
                break;
            }
        }
        false
    }
    fn desktop_stats(&self, c: &mut Canvas, sim: &Sim, hc: u32, size: Vec2, sound: bool) {
        let [width, height] = size.to_array();
        let hp = sim.player.hp;
        {
            c.round(12., 12., 366., 376., DARK, 0.91);
            for (i, line) in HELP.iter().enumerate() {
                let line = if c.rc.device() == volta::actions::Device::Gamepad {
                    match i {
                        5 => "*look* look",
                        6 => "*fire* shoot   *prev_weapon*/*next_weapon* weapons",
                        8 => "Demolition charges    *fire* plant",
                        11 => "*zoom* zoom  *mute* audio  *pause* menu",
                        _ => line,
                    }
                } else {
                    line
                };
                let mut x = 25.;
                for (j, part) in line.split('*').enumerate() {
                    let prompt = (j % 2 == 1).then(|| c.rc.prompt(part));
                    let part = prompt
                        .as_ref()
                        .map(volta::Prompt::label)
                        .filter(|label| !label.is_empty())
                        .unwrap_or(part);
                    let color = if j % 2 == 1 { GOLD } else { PALE };
                    let piece = c.layout(part, 12., color, volta::Anchor::TopLeft);
                    piece.at(vec2(x, 24. + i as f32 * 19.8)).draw(c.rc);
                    x += piece.size().x;
                }
            }
        }

        let weapon = sim.combat.weapon;
        let ammo = if weapon == 5 {
            format!(
                "{} PLANTED · {}",
                sim.combat.charges.len(),
                c.rc.prompt("detonate").label()
            )
        } else {
            "∞ / ∞".into()
        };
        let name = c.layout(combat::NAMES[weapon], 12., GOLD, volta::Anchor::TopLeft);
        let ammo = c.layout(&ammo, 12., PALE, volta::Anchor::TopRight);
        let gap = c.font.text("   ").size(12.).measure().width;
        let text_width = name.size().x + gap + ammo.size().x;
        let box_width = (text_width + 26.).max(266.);
        let x = width - 12. - box_width;
        c.round(x, 12., box_width, 88., DARK, 0.91);
        name.at(vec2(width - 25. - text_width, 24.)).draw(c.rc);
        ammo.at(vec2(width - 25., 24.)).draw(c.rc);
        c.text(
            width - 25.,
            44.,
            &format!("HP {hp:.0}"),
            12.,
            PALE,
            volta::Anchor::TopRight,
        );
        c.box_at(x + 13., 63., box_width - 26., 6., 0x333333, 1.);
        c.box_at(x + 13., 63., (box_width - 26.) * hp / 100., 6., hc, 1.);
        let audio = if sound { "AUDIO ON" } else { "AUDIO OFF" };
        c.text(width - 25., 71., audio, 12., PALE, volta::Anchor::TopRight);
        let bodies = sim.world.bodies.iter().filter(|b| !b.grid.fixed).count();
        let debris = sim
            .world
            .particles
            .iter()
            .filter(|p| p.kind == voxel::Kind::Chip)
            .count();
        let mut count = format!(
            "KILLS {} · BODIES {bodies} · DEBRIS {debris}",
            sim.combat.kills
        );
        if !sim.world.fires.is_empty() {
            count.push_str(&format!(" · FIRES {}", sim.world.fires.len()))
        }
        let count = c.layout(&count, 12., GOLD, volta::Anchor::TopRight);
        let pos = vec2(width - 22., height - 127.);
        let bounds = count.bounds_at(pos);
        c.round(
            bounds.start_x - 10.,
            height - 132.,
            bounds.width() + 20.,
            28.,
            DARK,
            0.91,
        );
        count.at(pos).draw(c.rc);
        c.round(width - 216., height - 97., 204., 85., DARK, 0.95);
        let paused = !self.played || c.rc.paused();
        let rate = c.rc.fps();
        let color = if paused {
            0xa7b0b8
        } else if rate >= 54. {
            0x6ee7a2
        } else if rate >= 29. {
            GOLD
        } else {
            0xff756b
        };
        let (fps, ms) = if paused {
            ("PAUSED".to_owned(), "— ms".to_owned())
        } else if rate > 0. {
            (
                format!("{:.0} FPS", rate),
                format!("{:.1} ms", 1000. / rate),
            )
        } else {
            ("… FPS".into(), "… ms".into())
        };
        c.label(width - 206., height - 90., &fps, 14., color);
        c.label(width - 77., height - 88., &ms, 11., PALE);
        for y in [16., 31., 46.] {
            for x in 0..37 {
                c.box_at(
                    width - 206. + (x * 5) as f32,
                    height - 68. + y,
                    2.,
                    1.,
                    if y == 31. { GOLD } else { WHITE },
                    0.17,
                )
            }
        }
        let mut prev = None;
        let samples = c.rc.frame_stats().recent(120);
        let count = samples.len();
        for (i, ms) in samples.enumerate() {
            let p = (
                width - 22. - (count - i) as f32 * 184. / 120.,
                height - 22. - ms.clamp(0., 50.) * 0.88,
            );
            if let Some(a) = prev {
                c.line(a, p, 1.5, color)
            }
            prev = Some(p);
        }
    }
    pub fn draw(&self, rc: &mut Draw, sim: &game::Sim, prefs: &Prefs) {
        let paused = !self.played || rc.paused();
        let [w, h] = rc.size().to_array();
        let scale = rc.bounds().fit_scale(vec2(800., 580.), 0.45..=1.);
        let mut c = Canvas {
            rc,
            font: &Font::shaped(16.),
        };
        let hp = sim.player.hp;
        let hc = if hp > 50. {
            0x5ed068
        } else if hp > 25. {
            0xe8b04a
        } else {
            0xe25a4a
        };
        if self.touch.is_some() {
            if paused {
                self.draw_touch_menu(&mut c, prefs);
                return;
            }
        } else {
            let size = c.rc.size() / scale;
            c.transformed(volta::Transform2D::new(Vec2::ZERO, scale), |c| {
                self.desktop_stats(c, sim, hc, size, prefs.sound)
            });
        }
        let stats_left = w - 226. * scale;
        let (cx, cy) = (w * 0.5, h * 0.5);
        if sim.player.mode == game::Mode::Free {
            c.box_at(cx - 2., cy - 10., 4., 20., DARK, 0.5);
            c.box_at(cx - 10., cy - 2., 20., 4., DARK, 0.5);
            c.box_at(cx - 1., cy - 9., 2., 18., 0xffd28c, 0.85);
            c.box_at(cx - 9., cy - 1., 18., 2., 0xffd28c, 0.85);
        }
        if !paused && let Some(point) = sim.target {
            // Use the rendered camera, including its shoulder offset and boom
            // collision. The chevron marks the grip or the actual landing.
            let cam = &sim.camera;
            let (position, eye) = sim.render_positions(c.rc.interpolation());
            let viewport = c.rc.bounds();
            let view = cam.projection(eye, w / h);
            let project = |point| volta::spatial::project(view, point, viewport);
            if let Some(marker) = project(point) {
                // Keep the marker clear of the player's silhouette.
                let head = project(position + Vec3::Y * 2.2);
                let x = marker.x;
                let tip = head.map_or(marker.y, |p| marker.y.min(p.y)).max(20.);
                for (pad, color) in [(2., DARK), (0., GOLD)] {
                    for i in 0..6 {
                        let side = i as f32 * 1.7;
                        for sign in [-1., 1.] {
                            c.box_at(
                                x + side * sign - 1.5 - pad,
                                tip - side * 0.8 - 4. - pad,
                                3. + pad * 2.,
                                4. + pad * 2.,
                                color,
                                1.,
                            );
                        }
                    }
                }
            }
        }
        if sim.combat.marker > 0. {
            // The 26-pixel cross eases from 140% to 80% over 180 ms.
            let remaining = (sim.combat.marker / 0.18).min(1.);
            let scale = 0.8 + 0.6 * remaining.powf(1.7);
            let d = 13. * std::f32::consts::FRAC_1_SQRT_2 * scale;
            for k in [-d, d] {
                c.line((cx - d, cy + k), (cx + d, cy - k), 3. * scale, 0xff463c)
            }
        }
        if let Some(pad) = &self.touch {
            pad.draw(&mut c, sim, hc);
            return;
        }
        if !paused && !matches!(sim.hint, game::Hint::None) {
            let text = hint_text(sim, false, |name| c.rc.prompt(name));
            let hint = c
                .font
                .text(&text)
                .size(15.)
                .bold()
                .fit_width((stats_left - 46.).max(1.))
                .anchor(volta::Anchor::Center)
                .snap()
                .color(rgb(PALE))
                .layout();
            let width = hint.size().x + 30.;
            let cx = cx.min(stats_left - width * 0.5).max(width * 0.5 + 6.);
            let y = h - 46.;
            c.round(cx - width * 0.5, y, width, 32., DARK, 0.88);
            hint.at(vec2(cx, y + 16.)).draw(c.rc)
        }
        if !paused {
            return;
        }
        c.box_at(0., 0., w, h, 0x050608, 0.68);
        let panel = desktop_panel(vec2(w, h), self.expanded);
        c.transformed(panel, |c| {
            let ph = if self.expanded { 506. } else { 250. };
            c.round(0., 0., 440., ph, 0x43505c, 1.);
            c.round(1., 1., 438., ph - 2., 0x0c1116, 0.98);
            c.label(
                28.,
                25.,
                if self.played { "PAUSED" } else { "PROXY CLIMB" },
                25.,
                GOLD,
            );
            c.label(
                28.,
                68.,
                "A playground for movement and destruction.",
                13.,
                0xb8c5cf,
            );
            c.label(
                28.,
                90.,
                "Climb the skyline. Take it apart. Unlimited ammo.",
                13.,
                0xb8c5cf,
            );
            c.rc.rounded_rect(
                PLAY,
                5.,
                rgb(if self.play_hovered { 0xffe5ad } else { GOLD }),
            );
            let pad_label;
            let play = if c.rc.device() == volta::actions::Device::Gamepad {
                pad_label = format!("PRESS {}", c.rc.prompt("pause").label());
                &pad_label
            } else if self.played {
                "CLICK TO RESUME"
            } else {
                "CLICK TO PLAY"
            };
            c.centered(220., 146., play, 14., 0x171c21);
            c.label(
                28.,
                200.,
                if self.expanded {
                    "▼  Controls & graphics"
                } else {
                    "▶  Controls & graphics"
                },
                12.,
                0xcbd8e2,
            );
            if self.expanded {
                c.label(
                    28.,
                    241.,
                    &format!("Mouse sensitivity {:.2}×", prefs.sensitivity),
                    12.,
                    PALE,
                );
                let thumb = c.slider(desktop_slider(), prefs.sensitivity);
                c.round(thumb.x - 6., thumb.y - 6., 12., 12., GOLD, 1.);
                for (label, y, checked) in [
                    ("Invert vertical look", 279., prefs.invert_y),
                    ("Hold Space to repeat jumps", 317., prefs.auto_jump),
                ] {
                    c.label(28., y, label, 12., PALE);
                    c.box_at(393., y, 17., 17., if checked { GOLD } else { 0x455566 }, 1.);
                    if checked {
                        c.label(396., y, "✓", 14., DARK)
                    }
                }
                for (label, y, option) in [
                    ("Camera motion", 355., prefs.motion_label()),
                    ("Graphics", 395., prefs.quality.label()),
                ] {
                    c.label(28., y, label, 12., PALE);
                    c.round(270., y - 5., 142., 27., 0x202a34, 1.);
                    c.label(279., y, option, 12., WHITE);
                    c.label(390., y, "›", 13., GOLD)
                }
                c.label(
                    28.,
                    437.,
                    "Esc pauses the game. Settings save on this device.",
                    11.,
                    0x97a8b7,
                );
                c.label(
                    28.,
                    455.,
                    "If mouse lock is unavailable, hold the right mouse",
                    11.,
                    0x97a8b7,
                );
                c.label(28., 473., "button to look.", 11., 0x97a8b7);
            }
        });
    }
}
