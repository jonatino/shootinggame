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
    clock: volta::simulation::FixedStep,
    locked: bool,
    trigger_blocked: bool,
}
impl ProxyClimb {
    fn advance(&mut self, ctx: &mut Context<'_>, dt: f32) {
        let s = &mut self.sim;
        let dt = dt.clamp(0., 0.1);
        if dt <= 0. || !dt.is_finite() {
            return;
        }

        let step = ctx.input.actions.run(&mut self.clock, dt as f64, |a| {
            s.input.jump = a.pressed("jump");
            s.input.interact = a.pressed("interact");
            s.input.descend = a.down("descend");
            s.input.detonate = a.pressed("detonate");
            s.tick()
        });
        s.present(dt, step.alpha);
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
    fn pause(&mut self) {
        self.hud.slider.cancel();
        self.locked = false;
        self.hud.paused = true;
        self.clock.reset();
        self.sim.input = Controls::default();
        self.sim.player.jump_buffer = 0.;
    }
}
impl Stage for ProxyClimb {
    fn controls(&self, a: &mut volta::Actions) {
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
                Control::Button(Pad::RightTrigger),
            ],
        );
        a.bind("move", [Control::WASD, Control::LeftStick]);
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
    }
    fn saves(&mut self, pass: &mut SavePass) {
        pass.track(&mut self.settings)
    }
    fn active(&mut self, active: bool) {
        if !active {
            self.pause()
        }
    }
    fn update(&mut self, ctx: &mut Context<'_>) {
        if !self.hud.paused {
            self.hud.meter.update(ctx.frame_time);
        }
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(bench) = &mut self.benchmark {
            self.hud.paused = false;
            let dt = bench.update(&mut self.sim);
            self.advance(ctx, dt);
            return;
        }
        self.hud.mouse = ctx.input.mouse_position().into();
        if ctx.input.interrupted() || ctx.input.key_pressed(Key::Escape) {
            ctx.input.capture_mouse(false);
            self.pause();
            return;
        }
        if self.hud.paused {
            ctx.input.actions.cancel_all();
            if self.hud.menu(ctx, &mut self.settings) {
                self.locked = ctx.input.capture_mouse(true);
                self.trigger_blocked = true;
                self.hud.paused = false;
                self.hud.played = true;
                self.sim.player.prev = self.sim.player.pos;
            }
            return;
        }
        let locked = ctx.input.mouse_captured();
        if self.locked && !locked {
            self.pause();
            return;
        }
        self.locked = locked;
        if !locked && ctx.input.mouse_pressed(volta::MouseButton::Left) {
            self.locked = ctx.input.capture_mouse(true);
        }
        let keys = &ctx.input;
        if keys.key_pressed(Key::M) {
            self.hud.sound = !self.hud.sound
        }
        ctx.audio.mute(!self.hud.sound);
        ctx.audio.set_effect_limit(48);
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
        let fired = keys.actions.down("fire");
        let stick = keys.actions.axis2("move");
        let tap = keys.actions.pressed("fire") && !self.trigger_blocked;
        if !fired {
            self.trigger_blocked = false
        }
        let [dx, dy] = keys.mouse_look().to_array();
        let s = &mut self.sim;
        s.motion = self.settings.camera_motion;
        s.auto_jump = self.settings.auto_jump;
        let sensitivity = self.settings.sensitivity * 0.0026;
        s.camera.yaw -= dx * sensitivity;
        s.camera.pitch = (s.camera.pitch
            + dy * sensitivity * if self.settings.invert_y { -1. } else { 1. })
        .clamp(-0.42, 1.25);
        s.camera.zoom = (s.camera.zoom - (keys.scroll() * 0.1).clamp(-0.2, 0.2)).clamp(0.65, 1.7);
        s.input = Controls {
            forward: -stick.y,
            side: stick.x,
            sprint: keys.actions.down("sprint"),
            space: keys.actions.down("jump"),
            ctrl: keys.actions.down("crouch"),
            fire: fired && !self.trigger_blocked,
            ..Controls::default()
        };
        // A press and release can both fit between 120 Hz ticks.
        if tap {
            s.trigger_press();
        }
        self.advance(ctx, ctx.delta);
    }
    fn draw(&self, rc: &mut volta::Draw) {
        rc.clear(volta::Color::from_hex(0x8fb8d8));
        let quality = self.settings.quality();
        #[cfg(not(target_arch = "wasm32"))]
        let quality = if self.benchmark.is_some() { 0 } else { quality };
        let create = |d: &mut volta::Draw| render::Renderer::new(d.raw(), &self.sim.level, quality);
        rc.with_renderer(create, |renderer, draw| {
            if renderer.quality != quality {
                *renderer = create(draw);
            }
            renderer.draw(draw.raw(), &self.sim);
        });
        self.hud.draw(rc.raw(), &self.sim, &self.settings);
    }
}
fn start(setup: &mut Setup) -> Result<ProxyClimb, String> {
    let now = setup.now_ms;
    let mut sounds = std::collections::HashMap::new();
    for &(name, bytes) in CLIPS {
        let mut sound = setup.sound(name, bytes)?;
        if name == "hit" {
            sound = sound.cooldown(0.025).random_pitch(0.97..1.03);
        }
        sounds.insert(name, sound);
    }
    let mut clock = volta::simulation::FixedStep::new(120, 12);
    clock.budget = Some(std::time::Duration::from_millis(8));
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
        .open_with("settings", Prefs::default, load)
        .unwrap_or_else(|error| {
            eprintln!("Cannot open settings {error}");
            AutoSave::offline(Prefs::default(), error)
        })
        .debounce(0.2);
    #[cfg(not(target_arch = "wasm32"))]
    let benchmark =
        std::env::args().any(|arg| matches!(arg.as_str(), "--benchmark" | "--benchmark-60"));
    #[cfg(not(target_arch = "wasm32"))]
    let now = if benchmark { 41 } else { now };
    let sim = Sim::new(level::Level::load()?, now);
    let hud = Hud::paused();
    Ok(ProxyClimb {
        #[cfg(not(target_arch = "wasm32"))]
        benchmark: benchmark.then(benchmark::Benchmark::default),
        sim,
        sounds,
        hud,
        settings,
        clock,
        locked: false,
        trigger_blocked: true,
    })
}
volta::game!(
    Game::new("PROXY CLIMB — RPG DESTRUCTION")
        .window_size(1280, 800)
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
