use super::*;
mod mobile;
use volta::{Color, Draw, font::Font};
use volta::{Vec2, glam::vec2};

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
    "*wheel* camera   *M* audio   *ESC* settings",
    "Driving  *move* drive / steer   *jump* brake",
    "Aircraft  *jump* rise   *crouch* descend",
    "*move* fly / yaw",
    "Military motor pool beyond the brick house",
    "south of spawn",
    "goal: blow everything up",
];
#[derive(Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Prefs {
    pub sensitivity: f32,
    pub invert_y: bool,
    pub camera_motion: f32,
    pub auto_jump: bool,
    pub quality: String,
}
impl Default for Prefs {
    fn default() -> Self {
        Self {
            sensitivity: 1.,
            invert_y: false,
            camera_motion: 1.,
            auto_jump: true,
            quality: if volta::Platform.prefers_touch() {
                "balanced"
            } else {
                "high"
            }
            .into(),
        }
    }
}
impl Prefs {
    pub fn quality(&self) -> u8 {
        match self.quality.as_str() {
            "balanced" => 1,
            "performance" => 2,
            _ => 0,
        }
    }
    pub fn normalize(&mut self) {
        self.sensitivity = self.sensitivity.clamp(0.25, 2.5);
        self.camera_motion = self.camera_motion.clamp(0., 1.);
        if self.quality() == 0 {
            self.quality = "high".into()
        }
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
    fn quality_label(&self) -> &'static str {
        ["High", "Balanced", "Performance"][self.quality() as usize]
    }
}

fn set_sensitivity(prefs: &mut AutoSave<Prefs>, position: f32) {
    let value = (position * 45.).round() * 0.05 + 0.25;
    if prefs.sensitivity != value {
        prefs.edit().sensitivity = value;
    }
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
                prefs.quality = match prefs.quality() {
                    0 => "balanced",
                    1 => "performance",
                    _ => "high",
                }
                .into();
            }
        }
    }
}
#[derive(Default)]
pub struct Hud {
    pub expanded: bool,
    pub paused: bool,
    pub played: bool,
    pub sound: bool,
    pub mouse: Vec2,
    pub slider: volta::Drag,
    pub meter: volta::FrameMeter,
    pub touch: Option<touch::Pad>,
}
struct Panel {
    left: f32,
    top: f32,
    scale: f32,
}
impl Panel {
    fn new(size: Vec2, expanded: bool) -> Self {
        let [w, h] = size.to_array();
        let height = if expanded { 506. } else { 250. };
        let scale = ((w - 32.) / 440.).min((h - 24.) / height).clamp(0.2, 1.);
        Self {
            left: (w - 440. * scale) * 0.5,
            top: (h - height * scale) * 0.5,
            scale,
        }
    }
    fn transform(&self) -> volta::Transform2D {
        volta::Transform2D::new(vec2(self.left, self.top), self.scale)
    }
    fn local(&self, p: Vec2) -> Vec2 {
        self.transform().unproject(p)
    }
}
struct Canvas<'a, 'pass> {
    rc: &'a mut Draw<'pass>,
    font: Font,
    o: Vec2,
    scale: f32,
}
impl Canvas<'_, '_> {
    fn box_at(&mut self, x: f32, y: f32, w: f32, h: f32, c: u32, alpha: f32) {
        let s = self.scale;
        self.rc.rect(
            volta::Bounds::from_size(self.o + vec2(x, y) * s, (w * s, h * s).into()),
            Color::from_hex(c).with_alpha(alpha),
        );
    }
    fn round(&mut self, x: f32, y: f32, w: f32, h: f32, c: u32, a: f32) {
        let s = self.scale;
        self.rc.rounded_rect(
            volta::bounds::Bounds::from_size(self.o + vec2(x, y) * s, vec2(w * s, h * s)),
            5. * s,
            Color::from_hex(c).with_alpha(a),
        );
    }
    fn label(&mut self, x: f32, y: f32, text: &str, size: f32, color: u32) {
        self.text(x, y, text, size, color, volta::Anchor::TopLeft)
    }
    fn text(&mut self, x: f32, y: f32, text: &str, size: f32, color: u32, anchor: volta::Anchor) {
        let s = self.scale;
        let bold = color == GOLD || size >= 14.;
        for i in 0..=u8::from(bold) {
            self.font
                .text(text)
                .at(self.o + vec2(x, y) * s + Vec2::X * i as f32 * 0.65)
                .size(size * s)
                .anchor(anchor)
                .snap()
                .color(Color::from_hex(color))
                .draw(self.rc);
        }
    }
    fn centered(&mut self, x: f32, y: f32, text: &str, size: f32, color: u32) {
        self.text(x, y, text, size, color, volta::Anchor::TopCenter)
    }
    fn line(&mut self, a: (f32, f32), b: (f32, f32), width: f32, color: u32) {
        self.rc
            .line(a.into(), b.into(), width, Color::from_hex(color))
    }
}
impl Hud {
    pub fn paused() -> Self {
        Self {
            paused: true,
            ..Default::default()
        }
    }
    pub fn menu(&mut self, ctx: &volta::Context<'_>, prefs: &mut volta::AutoSave<Prefs>) -> bool {
        if let Some(pad) = &self.touch {
            return self.touch_menu(ctx, prefs, pad.layout.area);
        }
        let panel = Panel::new(ctx.size, self.expanded);
        let [x, y] = panel.local(self.mouse).to_array();
        let click = ctx.input.mouse_pressed(volta::MouseButton::Left);
        if ctx.input.key_pressed(volta::Key::Enter)
            || click && (28.0..412.).contains(&x) && (133.0..177.).contains(&y)
        {
            return true;
        }
        if click && (28.0..412.).contains(&x) && (191.0..231.).contains(&y) {
            self.slider.cancel();
            self.expanded = !self.expanded;
            return false;
        }
        if !self.expanded {
            return false;
        }
        let transform = panel.transform();
        let screen_x = |v| transform.project(vec2(v, 0.)).x;
        let area =
            transform.project_bounds(volta::Bounds::from_size(vec2(265., 232.), vec2(152., 36.)));
        if let Some(position) = self
            .slider
            .slider(ctx.input, area, screen_x(282.)..=screen_x(410.))
        {
            set_sensitivity(prefs, position);
            return false;
        }
        if click && (23.0..417.).contains(&x) {
            let setting = match y as i32 {
                270..=304 => Setting::Invert,
                306..=342 => Setting::Jump,
                345..=381 => Setting::Motion,
                384..=423 => Setting::Graphics,
                _ => return false,
            };
            setting.toggle(prefs.edit());
        }
        false
    }
    fn desktop_stats(&self, c: &mut Canvas, sim: &Sim, hc: u32) {
        let [w, h] = c.rc.size().to_array();
        let hp = sim.player.hp;
        {
            c.round(12., 12., 366., 376., DARK, 0.91);
            for (i, line) in HELP.iter().enumerate() {
                let mut x = 25.;
                for (j, part) in line.split('*').enumerate() {
                    let part = if j % 2 == 1 {
                        let p = &sim.prompts;
                        match part {
                            "move" => p.movement.label(),
                            "sprint" => p.sprint.label(),
                            "jump" => p.jump.label(),
                            "descend" => p.descend.label(),
                            "interact" => p.interact.label(),
                            "detonate" => p.detonate.label(),
                            "fire" => p.fire.label(),
                            "crouch" => p.crouch.label(),
                            _ => part,
                        }
                    } else {
                        part
                    };
                    c.label(
                        x,
                        24. + i as f32 * 19.8,
                        part,
                        12.,
                        if j % 2 == 1 { GOLD } else { PALE },
                    );
                    x += part.chars().count() as f32 * 7.225;
                }
            }
        }
        let width = w / c.scale;
        let height = h / c.scale;
        let weapon = sim.combat.weapon;
        let ammo = if weapon == 5 {
            format!(
                "{} PLANTED · {}",
                sim.combat.charges.len(),
                sim.prompts.detonate.label()
            )
        } else {
            "∞ / ∞".into()
        };
        let label = combat::NAMES[weapon];
        let ammo_width = ammo.chars().count() as f32 * 7.225;
        let text_width = (label.len() + 3) as f32 * 7.225 + ammo_width;
        let box_width = (text_width + 26.).max(266.);
        let x = width - 12. - box_width;
        c.round(x, 12., box_width, 88., DARK, 0.91);
        c.label(width - 25. - text_width, 24., label, 12., GOLD);
        c.label(width - 25. - ammo_width, 24., &ammo, 12., PALE);
        let health = format!("HP {hp:.0}");
        c.label(
            width - 25. - health.len() as f32 * 7.225,
            44.,
            &health,
            12.,
            PALE,
        );
        c.box_at(x + 13., 63., box_width - 26., 6., 0x333333, 1.);
        c.box_at(x + 13., 63., (box_width - 26.) * hp / 100., 6., hc, 1.);
        let audio = if self.sound { "AUDIO ON" } else { "AUDIO OFF" };
        c.label(
            width - 25. - audio.len() as f32 * 7.225,
            71.,
            audio,
            12.,
            PALE,
        );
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
        let l = count.chars().count() as f32 * 7.23;
        c.round(width - 32. - l, height - 132., l + 20., 28., DARK, 0.91);
        c.label(width - 22. - l, height - 127., &count, 12., GOLD);
        c.round(width - 216., height - 97., 204., 85., DARK, 0.95);
        let rate = self.meter.sample().map_or(0., |s| s.fps);
        let color = if self.paused {
            0xa7b0b8
        } else if rate >= 54. {
            0x6ee7a2
        } else if rate >= 29. {
            GOLD
        } else {
            0xff756b
        };
        let (fps, ms) = if self.paused {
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
        let samples = self.meter.recent(120);
        let count = samples.len();
        for (i, ms) in samples.enumerate() {
            let p = (
                w - (22. + (count - i) as f32 * 184. / 120.) * c.scale,
                h - (22. + ms.clamp(0., 50.) * 0.88) * c.scale,
            );
            if let Some(a) = prev {
                c.line(a, p, 1.5, color)
            }
            prev = Some(p);
        }
    }
    pub fn draw(&self, rc: &mut Draw, sim: &game::Sim, prefs: &Prefs) {
        let [w, h] = rc.size().to_array();
        let mut c = Canvas {
            rc,
            font: Font::shaped(16.),
            o: Vec2::ZERO,
            scale: (w / 800.).min(h / 580.).clamp(0.45, 1.),
        };
        let hp = sim.player.hp;
        let hc = if hp > 50. {
            0x5ed068
        } else if hp > 25. {
            0xe8b04a
        } else {
            0xe25a4a
        };
        if let Some(pad) = &self.touch {
            if self.paused {
                self.draw_touch_menu(&mut c, pad.layout.area, prefs);
                return;
            }
        } else {
            self.desktop_stats(&mut c, sim, hc);
        }
        let stats_left = w - 226. * c.scale;
        c.scale = 1.;
        let (cx, cy) = (w * 0.5, h * 0.5);
        if sim.player.mode == game::Mode::Free {
            c.box_at(cx - 2., cy - 10., 4., 20., DARK, 0.5);
            c.box_at(cx - 10., cy - 2., 20., 4., DARK, 0.5);
            c.box_at(cx - 1., cy - 9., 2., 18., 0xffd28c, 0.85);
            c.box_at(cx - 9., cy - 1., 18., 2., 0xffd28c, 0.85);
        }
        if !self.paused
            && let Some(point) = sim.target
        {
            // Use the rendered camera, including its shoulder offset and boom
            // collision. The chevron marks the grip or the actual landing.
            let cam = &sim.camera;
            let to = point - cam.pos;
            let depth = to.dot(cam.dir);
            if depth > 0.1 {
                let right = cam.dir.cross(Vec3::Y).normalize_or_zero();
                let up = right.cross(cam.dir);
                let scale = cy / (depth * (cam.fov.to_radians() * 0.5).tan());
                let x = cx + scale * to.dot(right);
                let y = cy - scale * to.dot(up);
                // Keep the marker clear of the player's silhouette.
                let head = sim.presented + Vec3::Y * 2.2 - cam.pos;
                let top = cy
                    - cy * head.dot(up)
                        / (head.dot(cam.dir).max(0.1) * (cam.fov.to_radians() * 0.5).tan());
                let tip = y.min(top).max(20.);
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
        if !sim.hint.is_empty() && !self.paused {
            let count = sim.hint.chars().count() as f32;
            let size = ((stats_left - 46.) / (count * 0.61)).clamp(8., 15.);
            let width = (count * size * 0.61 + 30.).min(w);
            let cx = cx.min(stats_left - width * 0.5).max(width * 0.5 + 6.);
            let y = h - 46.;
            c.round(cx - width * 0.5, y, width, 32., DARK, 0.88);
            c.centered(cx, y + (30. - size) * 0.5, &sim.hint, size, PALE)
        }
        if !self.paused {
            return;
        }
        c.box_at(0., 0., w, h, 0x050608, 0.68);
        let panel = Panel::new(vec2(w, h), self.expanded);
        c.o = vec2(panel.left, panel.top);
        c.scale = panel.scale;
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
        let [mx, my] = panel.local(self.mouse).to_array();
        let hover = (28.0..412.).contains(&mx) && (133.0..177.).contains(&my);
        c.round(
            28.,
            133.,
            384.,
            44.,
            if hover { 0xffe5ad } else { GOLD },
            1.,
        );
        c.centered(
            220.,
            146.,
            if self.played {
                "CLICK TO RESUME"
            } else {
                "CLICK TO PLAY"
            },
            14.,
            0x171c21,
        );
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
            c.box_at(282., 247., 128., 4., 0x455566, 1.);
            let dist = (prefs.sensitivity - 0.25) / 2.25 * 128.;
            c.box_at(282., 247., dist, 4., GOLD, 1.);
            c.round(276. + dist, 243., 12., 12., GOLD, 1.);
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
                ("Graphics", 395., prefs.quality_label()),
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
    }
}
