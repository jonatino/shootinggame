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
    renderer: volta::RendererHandle<render::Renderer>,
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
            self.hud.meter.update(ctx.frame_time);
        }
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(bench) = &mut self.benchmark {
            self.hud.paused = false;
            ctx.time.paused = false;
            ctx.delta = bench.update(&mut self.sim).clamp(0., 0.1);
            return;
        }
        ctx.time.paused = true;
        self.hud.mouse = ctx.input.mouse_position();
        self.hud.update_device(ctx);
        let touch = if !self.hud.paused
            && let Some(pad) = &mut self.hud.touch
        {
            pad.sample(
                ctx.input.touches(),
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
        ctx.delta = ctx.delta.min(0.1);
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
        let fired = keys.actions.pressed_or_held("fire") || touch.fire;
        let stick = keys.actions.axis2("move");
        let stick = if touch.stick.length_squared() > stick.length_squared() {
            touch.stick
        } else {
            stick
        };
        let tap = keys.actions.pressed("fire") || touch.trigger;
        // A thumb has much less travel than a mouse. A 200 px swipe turns ~90°.
        let [dx, dy] = (keys.mouse_look() + touch.look * 3.).to_array();
        let s = &mut self.sim;
        if touch.weapon_step != 0 {
            s.combat.weapon = (s.combat.weapon as i32 + touch.weapon_step)
                .rem_euclid(combat::NAMES.len() as i32) as usize;
        }
        s.motion = self.settings.get().camera_motion;
        s.auto_jump = self.settings.get().auto_jump;
        let sensitivity = self.settings.get().sensitivity * 0.0026;
        s.camera.yaw -= dx * sensitivity;
        s.camera.pitch = (s.camera.pitch
            + dy * sensitivity
                * if self.settings.get().invert_y {
                    -1.
                } else {
                    1.
                })
        .clamp(-0.42, 1.25);
        s.camera.zoom = (s.camera.zoom / touch.pinch.unwrap_or(1.)
            - (keys.scroll() * 0.1).clamp(-0.2, 0.2))
        .clamp(0.65, 1.7);
        s.input = Controls {
            touch: self.hud.touch.is_some(),
            forward: -stick.y,
            side: stick.x,
            sprint: keys.actions.pressed_or_held("sprint")
                || touch.stick.length() >= touch::SPRINT_THRESHOLD,
            space: keys.actions.pressed_or_held("jump"),
            ctrl: keys.actions.pressed_or_held("crouch"),
            fire: fired,
            ..Controls::default()
        };
        // A press and release can both fit between 120 Hz ticks.
        if tap {
            s.trigger_press();
        }
    }
    fn fixed_update(&mut self, ctx: &mut volta::FixedContext<'_>) {
        let s = &mut self.sim;
        let a = ctx.actions;
        s.input.jump = a.pressed("jump");
        s.input.interact = a.pressed("interact");
        s.input.descend = a.pressed_or_held("descend");
        s.input.detonate = a.pressed("detonate");
        if let Some(pad) = &mut self.hud.touch {
            pad.apply_tick(&mut s.input);
        }
        s.tick()
    }
    fn update(&mut self, ctx: &mut Context<'_>) {
        if ctx.delta <= 0. {
            return;
        }
        let s = &mut self.sim;
        s.present(ctx.delta, ctx.fixed.alpha);
        for (sound, level) in s.world.sounds.drain(..) {
            if self.hud.sound {
                let Some(&id) = self.sounds.get(sound) else {
                    eprintln!("Unknown effect {sound}");
                    continue;
                };
                let priority = match sound {
                    "kill" | "hurt" => 20,
                    "explosion" | "cannon" => 10,
                    _ => 0,
                };
                ctx.audio.play(id).priority(priority).volume(level);
            }
        }
    }
    fn draw(&self, rc: &mut volta::Draw) {
        rc.clear(volta::Color::from_hex(0x8fb8d8));
        let quality = self.settings.get().quality();
        #[cfg(not(target_arch = "wasm32"))]
        let quality = if self.benchmark.is_some() { 0 } else { quality };
        let create = |d: &mut volta::Draw| render::Renderer::new(d, &self.sim.level, quality);
        rc.render(&self.renderer, create, |renderer, draw| {
            if renderer.quality != quality {
                *renderer = create(draw);
            }
            renderer.draw(draw, &self.sim);
        });
        self.hud.draw(rc, &self.sim, self.settings.get());
    }
}
fn start(setup: &mut Setup) -> Result<ProxyClimb, String> {
    let a = &mut setup.actions;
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
        [Control::Key(Key::LeftShift), Control::Key(Key::RightShift)],
    );
    a.bind(
        "crouch",
        [
            Control::Key(Key::LeftControl),
            Control::Key(Key::RightControl),
        ],
    );
    let now = setup.now_ms;
    let mut sounds = std::collections::HashMap::new();
    for &(name, bytes) in CLIPS {
        let mut sound = setup.sound(name, bytes)?;
        if name == "hit" {
            sound = sound.cooldown(0.025).random_pitch(0.97..1.03);
        }
        sounds.insert(name, sound);
    }
    setup.set_effect_limit(48);
    volta::shaped_text::configure_family(
        "en",
        "DejaVu Sans Mono",
        [(
            "DejaVuSansMono.ttf",
            include_bytes!("../assets/DejaVuSansMono.ttf").to_vec(),
            false,
        )],
    )?;
    let load = |storage: &volta::Storage| {
        let mut prefs = storage.load::<Prefs>()?.unwrap_or_default();
        prefs.normalize();
        Ok(Some(prefs))
    };
    #[cfg(target_arch = "wasm32")]
    if let Err(error) = setup.saves.adopt::<Prefs>(
        "settings",
        &volta::Storage::browser("proxy-climb.settings.v1"),
    ) {
        eprintln!("Cannot import old settings: {error}");
    }
    let settings = setup
        .saves
        .open_with_or_offline("settings", Prefs::default, load)
        .debounce(0.2);
    #[cfg(not(target_arch = "wasm32"))]
    let benchmark =
        std::env::args().any(|arg| matches!(arg.as_str(), "--benchmark" | "--benchmark-60"));
    #[cfg(not(target_arch = "wasm32"))]
    let now = if benchmark { 41 } else { now };
    let sim = Sim::new(level::Level::load()?, now);
    let hud = Hud::paused();
    Ok(ProxyClimb {
        renderer: Default::default(),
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
    start
);

#[cfg(test)]
mod regression;
