use super::*;
use volta::{Color, RenderContext, font::Font, texture::TextureRegion};

const GOLD: u32 = 0xffd479;
const PALE: u32 = 0xe8e4da;
const WHITE: u32 = 0xffffff;
const DARK: u32 = 0x0a0c0e;
const HELP: &[&str] = &[
    "*WASD* move  *SHIFT* sprint  *SHIFT+W* climb walls",
    "and rubble  *C* climb down / grab ledge  *S* drop",
    "*A/D* traverse  *SPACE* jump / vault / climb up",
    "*mouse* look (click to lock, *RMB* drag if",
    "unlocked)  *LMB* shoot (∞ ammo)  *1/2/3/4/5*",
    "pistol/rifle/shotgun/machine RPG/A-10 20mm  *M*",
    "audio",
    "*6* demolition charges (LMB plant)  *F* detonate in",
    "sequence",
    "*E* pick up / enter / exit vehicle  *wheel* camera",
    "distance  *ESC* pause / settings",
    "Driving  *W / S* accelerate / reverse  *A / D*",
    "steer  *SPACE* brake",
    "Aircraft  *SPACE / CTRL* rise / descend  *W/S*",
    "forward / back  *A/D* yaw",
    "Military motor pool beyond the brick house",
    "south of spawn",
    "goal: blow everything up",
];
#[derive(serde::Serialize, serde::Deserialize)]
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
            quality: "high".into(),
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
}
#[derive(Default)]
pub struct Hud {
    pub expanded: bool,
    pub paused: bool,
    pub played: bool,
    pub sound: bool,
    pub mouse: (f32, f32),
    pub dragging: bool,
    pixel: Option<TextureRegion>,
    samples: std::collections::VecDeque<f32>,
    fps: f32,
    window: f32,
    frames: usize,
}
struct Panel {
    left: f32,
    top: f32,
    scale: f32,
}
impl Panel {
    fn new((w, h): (f32, f32), expanded: bool) -> Self {
        let height = if expanded { 506. } else { 250. };
        let scale = ((w - 32.) / 440.).min((h - 24.) / height).clamp(0.2, 1.);
        Self {
            left: (w - 440. * scale) * 0.5,
            top: (h - height * scale) * 0.5,
            scale,
        }
    }
    fn local(&self, (x, y): (f32, f32)) -> (f32, f32) {
        ((x - self.left) / self.scale, (y - self.top) / self.scale)
    }
}
struct Canvas<'a> {
    rc: &'a mut dyn RenderContext,
    pixel: &'a TextureRegion,
    font: Font,
    o: (f32, f32),
    scale: f32,
}
impl Canvas<'_> {
    fn box_at(&mut self, x: f32, y: f32, w: f32, h: f32, c: u32, alpha: f32) {
        let s = self.scale;
        self.pixel.draw_wh(
            self.o.0 + x * s,
            self.o.1 + y * s,
            w * s,
            h * s,
            Color::from_hex(c).with_alpha(alpha),
            self.rc,
        );
    }
    fn round(&mut self, x: f32, y: f32, w: f32, h: f32, c: u32, a: f32) {
        self.box_at(x, y + 5., w, h - 10., c, a);
        for (i, inset) in [4., 2., 1., 1., 0.].into_iter().enumerate() {
            for yy in [y + i as f32, y + h - 1. - i as f32] {
                self.box_at(x + inset, yy, w - 2. * inset, 1., c, a)
            }
        }
    }
    fn label(&mut self, x: f32, y: f32, text: &str, size: f32, color: u32) {
        let s = self.scale;
        let k = s * size / 16.;
        let base = self.font.get_text_bounds(k, text, -1.).baseline_offset();
        let bold = color == GOLD || size >= 14.;
        for i in 0..=u8::from(bold) {
            self.font
                .text(text)
                .at(
                    (self.o.0 + x * s).round() + i as f32 * 0.65,
                    (self.o.1 + y * s + base).round(),
                )
                .color(Color::from_hex(color))
                .scale(k)
                .draw(self.rc);
        }
    }
    fn centered(&mut self, x: f32, y: f32, text: &str, size: f32, color: u32) {
        let w = self
            .font
            .get_text_bounds(self.scale * size / 16., text, -1.)
            .width
            / self.scale;
        self.label(x - w * 0.5, y, text, size, color)
    }
    fn line(&mut self, a: (f32, f32), b: (f32, f32), width: f32, color: u32) {
        self.pixel
            .draw_line(a.0, a.1, b.0, b.1, width, Color::from_hex(color), self.rc)
    }
}
impl Hud {
    pub fn paused() -> Self {
        Self {
            paused: true,
            ..Default::default()
        }
    }
    pub fn reset_gpu(&mut self) {
        self.pixel = None
    }
    pub fn frame(&mut self, dt: f32) {
        self.samples.push_back(dt * 1000.);
        if self.samples.len() > 120 {
            self.samples.pop_front();
        }
        self.window += dt;
        self.frames += 1;
        if self.window >= 0.25 {
            self.fps = self.frames as f32 / self.window;
            self.frames = 0;
            self.window = 0.
        }
    }
    pub fn menu(&mut self, ctx: &volta::Context<'_>, prefs: &mut volta::AutoSave<Prefs>) -> bool {
        let (x, y) = Panel::new(ctx.size, self.expanded).local(self.mouse);
        let click = ctx.input.frame_input().buttons_pressed & 1 != 0;
        if ctx.input.key_pressed(volta::Key::Enter)
            || click && (28.0..412.).contains(&x) && (133.0..177.).contains(&y)
        {
            return true;
        }
        if click && (28.0..412.).contains(&x) && (191.0..231.).contains(&y) {
            self.expanded = !self.expanded;
            return false;
        }
        if !self.expanded {
            return false;
        }
        if click && (23.0..417.).contains(&x) {
            match y as i32 {
                232..=267 if x >= 265. => self.dragging = true,
                270..=304 => prefs.invert_y = !prefs.invert_y,
                306..=342 => prefs.auto_jump = !prefs.auto_jump,
                345..=381 => {
                    prefs.camera_motion = if prefs.camera_motion > 0.35 {
                        0.35
                    } else if prefs.camera_motion > 0. {
                        0.
                    } else {
                        1.
                    }
                }
                384..=423 => {
                    prefs.quality = match prefs.quality() {
                        0 => "balanced",
                        1 => "performance",
                        _ => "high",
                    }
                    .into()
                }
                _ => return false,
            }
            prefs.save_now();
        }
        if self.dragging {
            prefs.sensitivity = (((x - 282.) / 128.).clamp(0., 1.) * 45.).round() * 0.05 + 0.25;
            prefs.save_now();
            self.dragging = ctx.input.frame_input().buttons_down & 1 != 0;
        }
        false
    }
    pub fn draw(&mut self, rc: &mut dyn RenderContext, sim: &game::Sim, prefs: &Prefs) {
        let (w, h) = rc.screen_size();
        let pixel = self.pixel.get_or_insert_with(|| {
            TextureRegion::from_handle(rc.create_texture_from_rgba8(1, 1, &[255; 4]))
        });
        let mut c = Canvas {
            rc,
            pixel,
            font: Font::shaped(16.),
            o: (0., 0.),
            scale: (w / 800.).min(h / 580.).clamp(0.45, 1.),
        };
        {
            c.round(12., 12., 366., 376., DARK, 0.91);
            for (i, line) in HELP.iter().enumerate() {
                let mut x = 25.;
                for (j, part) in line.split('*').enumerate() {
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
        let hp = sim.player.hp;
        let hc = if hp > 50. {
            0x5ed068
        } else if hp > 25. {
            0xe8b04a
        } else {
            0xe25a4a
        };
        let weapon = sim.combat.weapon;
        let ammo = if weapon == 5 {
            format!("{} PLANTED · F", sim.combat.charges.len())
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
        let color = if self.paused {
            0xa7b0b8
        } else if self.fps >= 54. {
            0x6ee7a2
        } else if self.fps >= 29. {
            GOLD
        } else {
            0xff756b
        };
        let (fps, ms) = if self.paused {
            ("PAUSED".to_owned(), "— ms".to_owned())
        } else if self.fps > 0. {
            (
                format!("{:.0} FPS", self.fps),
                format!("{:.1} ms", 1000. / self.fps),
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
        for (i, ms) in self.samples.iter().enumerate() {
            let p = (
                w - (22. + (self.samples.len() - i) as f32 * 184. / 120.) * c.scale,
                h - (22. + ms.clamp(0., 50.) * 0.88) * c.scale,
            );
            if let Some(a) = prev {
                c.line(a, p, 1.5, color)
            }
            prev = Some(p);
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
        let panel = Panel::new((w, h), self.expanded);
        c.o = (panel.left, panel.top);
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
        let (mx, my) = panel.local(self.mouse);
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
            let motion = if prefs.camera_motion > 0.35 {
                "Full"
            } else if prefs.camera_motion > 0. {
                "Reduced"
            } else {
                "Off"
            };
            for (label, y, option) in [
                ("Camera motion", 355., motion),
                (
                    "Graphics",
                    395.,
                    ["High", "Balanced", "Performance"][prefs.quality() as usize],
                ),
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
