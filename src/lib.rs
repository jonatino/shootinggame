use volta::glam::{IVec3, Mat3, Mat4, Quat, Vec3, Vec4, ivec3, vec3};
mod animation;
#[cfg(not(target_arch = "wasm32"))]
mod benchmark;
mod climbing;
mod combat;
mod effects;
mod game;
mod integrity;
mod level;
mod meshing;
mod physics;
mod random;
mod render;
mod rigid;
mod touch;
mod ui;
mod vehicle;
mod voxel;

use game::{Controls, Sim};
use ui::{Hud, Prefs};
use volta::{AutoSave, Context, Game, Key, SavePass, Setup, Stage};

macro_rules! clips {
    ($($key:literal),* $(,)?) => {
        const CLIPS: &[(&str, &[u8])] = &[
            $(($key, include_bytes!(concat!("../assets/sfx/", $key, ".ogg"))),)*
        ];
    };
}
clips!(
    "pistol",
    "rifle",
    "shotgun",
    "rpg",
    "cannon",
    "crash",
    "crash-10",
    "crash-20",
    "crash-30",
    "crash-40",
    "crash-50",
    "crash-60",
    "crash-70",
    "crash-80",
    "crash-90",
    "crumble",
    "crumble-30",
    "crumble-40",
    "crumble-50",
    "crumble-60",
    "crumble-70",
    "crumble-80",
    "crumble-90",
    "explosion",
    "glass",
    "glass-25",
    "glass-50",
    "glass-75",
    "hit",
    "hurt",
    "jump",
    "kill",
    "pickup"
);

struct ProxyClimb {
    sounds: std::collections::HashMap<&'static str, volta::audio::SoundId>,
    #[cfg(not(target_arch = "wasm32"))]
    benchmark: Option<benchmark::Benchmark>,
    sim: Sim,
    hud: Hud,
    settings: AutoSave<Prefs>,
    locked: bool,
}
impl ProxyClimb {
    fn pause(&mut self) {
        self.hud.slider.cancel();
        if let Some(pad) = &mut self.hud.touch {
            pad.reset();
        }
        self.locked = false;
        self.hud.paused = true;
        self.sim.input = Controls::default();
        self.sim.player.jump_buffer = 0.;
    }
}
impl ProxyClimb {
    fn quality(&self) -> u8 {
        #[cfg(not(target_arch = "wasm32"))]
        if self.benchmark.is_some() {
            return 0;
        }
        self.settings.quality()
    }
}
impl volta::Renderer<ProxyClimb> for render::Renderer {
    fn new(game: &ProxyClimb, draw: &mut volta::Draw) -> Self {
        Self::new(draw, &game.sim.level, game.quality())
    }
    fn draw(&mut self, game: &ProxyClimb, draw: &mut volta::Draw) {
        draw.clear(volta::Color::from_hex(0x8fb8d8));
        if self.quality != game.quality() {
            *self = Self::new(draw, &game.sim.level, game.quality());
        }
        self.draw(draw, &game.sim);
    }
}
impl Stage for ProxyClimb {
    fn saves(&mut self, pass: &mut SavePass) {
        pass.track(&mut self.settings)
    }
    fn active(&mut self, active: bool) {
        if !active {
            self.pause()
        }
    }
    fn before_update(&mut self, ctx: &mut Context<'_>) {
        if !self.hud.paused {
            self.hud.meter.update(ctx.frame_time());
        }
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(bench) = &mut self.benchmark {
            self.hud.paused = false;
            ctx.time.paused = false;
            bench.update(&mut self.sim);
            return;
        }
        ctx.time.paused = true;
        self.hud.mouse = ctx.input.mouse_position();
        self.hud.update_device(ctx);
        self.sim.prompts = game::Prompts::new(&ctx.input.actions, self.hud.touch.is_some());
        let touch = if !self.hud.paused
            && let Some(pad) = &mut self.hud.touch
        {
            let (touches, actions) = ctx.input.touch_controls();
            pad.update(
                touches,
                actions,
                touch::Seat::of(&self.sim),
                !self.sim.combat.charges.is_empty(),
            )
        } else {
            touch::Frame::default()
        };
        let locked = ctx.input.mouse_captured();
        if ctx.input.interrupted()
            || ctx.input.key_pressed(Key::Escape)
            || touch.pause
            || (self.locked && !locked)
        {
            ctx.input.capture_mouse(false);
            self.pause();
            ctx.time.reset();
            ctx.input.actions.cancel_all();
            return;
        }
        if self.hud.paused {
            ctx.input.actions.cancel_all();
            if self.hud.menu(ctx, &mut self.settings) {
                self.locked = self.hud.touch.is_none() && ctx.input.capture_mouse(true);
                self.hud.paused = false;
                self.hud.played = true;
                self.sim.player.prev = self.sim.player.pos;
            }
            return;
        }
        ctx.time.paused = false;
        self.locked = locked && self.hud.touch.is_none();
        if locked && self.hud.touch.is_some() {
            ctx.input.capture_mouse(false);
        } else if !locked
            && self.hud.touch.is_none()
            && ctx.input.mouse_pressed(volta::MouseButton::Left)
        {
            self.locked = ctx.input.capture_mouse(true);
        }
        let keys = &ctx.input;
        if keys.key_pressed(Key::M) {
            self.hud.sound = !self.hud.sound
        }
        ctx.audio.mute(!self.hud.sound);
        for (i, k) in [
            Key::Key1,
            Key::Key2,
            Key::Key3,
            Key::Key4,
            Key::Key5,
            Key::Key6,
        ]
        .iter()
        .enumerate()
        {
            if keys.key_pressed(*k) {
                self.sim.combat.weapon = i
            }
        }
        let stick = keys.actions.axis2("move");
        // A thumb has much less travel than a mouse. A 200 px swipe turns ~90°.
        let [dx, dy] = (keys.mouse_look() + touch.look * 3.).to_array();
        let s = &mut self.sim;
        if touch.weapon_step != 0 {
            s.combat.weapon = (s.combat.weapon as i32 + touch.weapon_step)
                .rem_euclid(combat::NAMES.len() as i32) as usize;
        }
        s.motion = self.settings.camera_motion;
        s.auto_jump = self.settings.auto_jump;
        let sensitivity = self.settings.sensitivity * 0.0026;
        s.camera.yaw -= dx * sensitivity;
        s.camera.pitch = (s.camera.pitch
            + dy * sensitivity * if self.settings.invert_y { -1. } else { 1. })
        .clamp(-0.42, 1.25);
        s.camera.zoom = (s.camera.zoom / touch.pinch.unwrap_or(1.)
            - (keys.scroll() * 0.1).clamp(-0.2, 0.2))
        .clamp(0.65, 1.7);
        s.input = Controls {
            touch: self.hud.touch.is_some(),
            forward: -stick.y,
            side: stick.x,
            sprint: keys.actions.pressed_or_held("sprint"),
            ..Controls::default()
        };
    }
    fn fixed_update(&mut self, ctx: &mut volta::FixedContext<'_>) {
        let s = &mut self.sim;
        let a = ctx.actions;
        s.input.fire = a.pressed_or_held("fire");
        s.input.jump = a.pressed("jump");
        s.input.interact = a.pressed("interact");
        s.input.descend = a.pressed_or_held("descend");
        s.input.detonate = a.pressed("detonate");
        s.input.space = a.pressed_or_held("jump");
        s.input.ctrl = a.pressed_or_held("crouch");
        s.tick()
    }
    fn update(&mut self, ctx: &mut Context<'_>) {
        if ctx.delta() <= 0. {
            return;
        }
        let s = &mut self.sim;
        s.present(ctx.delta(), ctx.fixed().alpha);
        for (sound, level) in s.world.sounds.drain(..) {
            if self.hud.sound {
                let Some(&id) = self.sounds.get(sound) else {
                    eprintln!("Unknown effect {sound}");
                    continue;
                };
                ctx.audio.play(id).volume(level);
            }
        }
    }
    fn draw(&self, rc: &mut volta::Draw) {
        self.hud.draw(rc, &self.sim, &self.settings);
    }
}
fn bind_actions(a: &mut volta::Actions) {
    use volta::{Control, input_system::GamepadButton as Pad};
    for (name, key, button) in [
        ("jump", Key::Space, Pad::South),
        ("interact", Key::E, Pad::West),
        ("detonate", Key::F, Pad::North),
        ("descend", Key::C, Pad::East),
    ] {
        a.bind(name, [Control::Key(key), Control::Button(button)]);
    }
    a.bind(
        "fire",
        [
            Control::Mouse(volta::MouseButton::Left),
            Control::right_trigger(0.5, 0.35),
        ],
    );
    a.bind("move", [Control::WASD, Control::LEFT_STICK]);
    a.bind(
        "sprint",
        [
            Control::Key(Key::LeftShift),
            Control::Key(Key::RightShift),
            Control::Button(Pad::LeftStick),
        ],
    );
    a.bind(
        "crouch",
        [
            Control::Key(Key::LeftControl),
            Control::Key(Key::RightControl),
            Control::Button(Pad::RightShoulder),
        ],
    );
}
fn start(setup: &mut Setup) -> Result<ProxyClimb, String> {
    bind_actions(&mut setup.actions);
    let now = setup.now_ms;
    let mut sounds = std::collections::HashMap::new();
    for &(name, bytes) in CLIPS {
        let priority = match name {
            "kill" | "hurt" => 20,
            "explosion" | "cannon" => 10,
            _ => 0,
        };
        let mut sound = setup.sound(name, bytes)?.priority(priority);
        if name == "hit" {
            sound = sound.cooldown(0.025).random_pitch(0.97..1.03);
        }
        sounds.insert(name, sound);
    }
    setup.set_effect_limit(48);
    setup.font(
        "DejaVu Sans Mono",
        include_bytes!("../assets/DejaVuSansMono.ttf"),
    );
    #[cfg(target_arch = "wasm32")]
    if let Err(error) = setup.saves.adopt::<Prefs>(
        "settings",
        &volta::Storage::browser("proxy-climb.settings.v1"),
    ) {
        eprintln!("Cannot import old settings: {error}");
    }
    let mut settings = setup.saves.open("settings", Prefs::default).debounce(0.2);
    let mut prefs = settings.clone();
    prefs.normalize();
    settings.set_if_changed(&prefs);
    #[cfg(not(target_arch = "wasm32"))]
    let benchmark =
        std::env::args().any(|arg| matches!(arg.as_str(), "--benchmark" | "--benchmark-60"));
    #[cfg(not(target_arch = "wasm32"))]
    let now = if benchmark { 41 } else { now };
    let sim = Sim::new(
        level::Level::load()?,
        now,
        game::Prompts::new(&setup.actions, false),
    );
    let hud = Hud::paused();
    Ok(ProxyClimb {
        #[cfg(not(target_arch = "wasm32"))]
        benchmark: benchmark.then(benchmark::Benchmark::default),
        sim,
        sounds,
        hud,
        settings,
        locked: false,
    })
}
volta::game!(
    Game::new("PROXY CLIMB — RPG DESTRUCTION")
        .window_size(1280, 800)
        .fixed_hz(120)
        .max_delta(0.1)
        .tick_budget(std::time::Duration::from_millis(8))
        .min_size(460, 270)
        .fps_limit(
            if cfg!(not(target_arch = "wasm32"))
                && std::env::args().any(|arg| arg == "--benchmark-60")
            {
                60
            } else {
                144
            }
        ),
    start,
    render::Renderer
);

#[cfg(test)]
mod regression;
