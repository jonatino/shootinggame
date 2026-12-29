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
use volta::pointer;
mod random;
mod render;
mod rigid;
mod ui;
mod vehicle;
mod voxel;

use game::{Controls, Sim};
use ui::{Hud, Prefs};
use volta::{AutoSave, Context, Game, Key, RenderContext, SaveSlot, Saves, Stage};

struct ProxyClimb {
    #[cfg(not(target_arch = "wasm32"))]
    benchmark: Option<benchmark::Benchmark>,
    sim: Sim,
    renderer: Option<render::Renderer>,
    hud: Hud,
    settings: AutoSave<Prefs>,
    clock: volta::simulation::FixedStep,
    locked: bool,
    trigger_blocked: bool,
    quality: u8,
}
impl ProxyClimb {
    fn advance(&mut self, ctx: &mut Context<'_>, dt: f32) {
        let s = &mut self.sim;
        let dt = dt.clamp(0., 0.1);
        if dt <= 0. || !dt.is_finite() {
            return;
        }

        let step = self
            .clock
            .run(dt as f64, Some(std::time::Duration::from_millis(8)), || {
                s.tick()
            });
        s.present(dt, step.alpha);
        for (sound, level) in s.world.sounds.drain(..) {
            if self.hud.sound {
                match ctx.audio.sound(sound) {
                    Ok(id) => ctx
                        .audio
                        .play(id)
                        .priority(match sound {
                            "kill" | "hurt" => 20,
                            "explosion" | "cannon" => 10,
                            _ => 0,
                        })
                        .volume(level),
                    Err(error) => eprintln!("{error}"),
                }
            }
        }
    }
    fn pause(&mut self) {
        pointer::lock(false);
        self.locked = false;
        self.hud.paused = true;
        self.clock.reset();
        self.sim.input = Controls::default();
        self.sim.player.jump_buffer = 0.;
    }
}
impl Stage for ProxyClimb {
    fn controls(&mut self, a: &mut volta::Actions) {
        use volta::{Control, input_system::GamepadButton as Pad};
        for (name, key, button) in [
            ("jump", Key::Space, Pad::South),
            ("interact", Key::E, Pad::West),
            ("detonate", Key::F, Pad::North),
            ("descend", Key::C, Pad::East),
        ] {
            a.bind(name, Control::Key(key));
            a.bind(name, Control::Button(button));
        }
        a.bind("fire", Control::Mouse(0));
        a.bind("fire", Control::Button(Pad::RightTrigger));
        a.bind("move", Control::Stick { right: false });
    }
    fn preload(&mut self, assets: &mut volta::Preload) {
        macro_rules! clips {
            ($($key:literal),*) => {
                $(assets.sound($key, include_bytes!(concat!("../assets/sfx/", $key, ".ogg")));)*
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
    }
    fn ready(&mut self, _: &volta::Assets) -> Result<(), String> {
        self.renderer = None;
        self.hud.reset_gpu();
        Ok(())
    }
    fn autosave(&mut self) -> Option<&mut dyn SaveSlot> {
        Some(&mut self.settings)
    }
    fn active(&mut self, active: bool) {
        if !active {
            self.pause()
        }
    }
    fn update(&mut self, ctx: &mut Context<'_>) {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(bench) = &mut self.benchmark {
            self.hud.paused = false;
            let dt = bench.update(&mut self.sim);
            self.advance(ctx, dt);
            return;
        }
        let last = self.hud.mouse;
        self.hud.mouse = ctx.input.mouse_position();
        if ctx.input.frame_input().interrupted || ctx.input.key_pressed(Key::Escape) {
            self.pause();
            return;
        }
        if self.hud.paused {
            if self.hud.menu(ctx, &mut self.settings) {
                self.locked = pointer::lock(true);
                pointer::delta();
                self.trigger_blocked = true;
                self.hud.paused = false;
                self.hud.played = true;
                self.sim.player.prev = self.sim.player.pos;
            }
            if self.settings.quality() != self.quality {
                self.renderer = None;
                self.quality = self.settings.quality()
            }
            return;
        }
        let locked = pointer::locked();
        if self.locked && !locked {
            self.pause();
            return;
        }
        self.locked = locked;
        let keys = &ctx.input;
        if keys.key_pressed(Key::M) {
            self.hud.sound = !self.hud.sound
        }
        ctx.audio.mute(!self.hud.sound);
        ctx.audio.set_effect_limit(48);
        let down = |k| keys.key_down(k) || keys.key_pressed(k);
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
        let frame = keys.frame_input();
        let fired = keys.actions.held("fire") || keys.actions.pressed("fire");
        let stick = keys.actions.axis2("move");
        let tap = keys.actions.pressed("fire") && !self.trigger_blocked;
        if !fired {
            self.trigger_blocked = false
        }
        if !locked && frame.buttons_pressed & 1 != 0 {
            self.locked = pointer::lock(true)
        }
        let (x, y) = self.hud.mouse;
        let (dx, dy) = if locked {
            pointer::delta()
        } else if frame.buttons_down & 2 != 0 {
            (x - last.0, y - last.1)
        } else {
            (0., 0.)
        };
        let s = &mut self.sim;
        s.motion = self.settings.camera_motion;
        s.auto_jump = self.settings.auto_jump;
        let sensitivity = self.settings.sensitivity * 0.0026;
        s.camera.yaw -= dx * sensitivity;
        s.camera.pitch = (s.camera.pitch
            + dy * sensitivity * if self.settings.invert_y { -1. } else { 1. })
        .clamp(-0.42, 1.25);
        s.camera.zoom = (s.camera.zoom - (frame.wheel * 0.1).clamp(-0.2, 0.2)).clamp(0.65, 1.7);
        s.input = Controls {
            forward: ((down(Key::W) as i32 - down(Key::S) as i32) as f32 - stick.y).clamp(-1., 1.),
            side: ((down(Key::D) as i32 - down(Key::A) as i32) as f32 + stick.x).clamp(-1., 1.),
            sprint: down(Key::LeftShift) || down(Key::RightShift),
            space: keys.actions.held("jump") || keys.actions.pressed("jump"),
            ctrl: down(Key::LeftControl) || down(Key::RightControl),
            jump: s.input.jump || keys.actions.pressed("jump"),
            descend: s.input.descend
                || keys.actions.held("descend")
                || keys.actions.pressed("descend"),
            fire: fired && !self.trigger_blocked,
            interact: s.input.interact || keys.actions.pressed("interact"),
            detonate: s.input.detonate || keys.actions.pressed("detonate"),
        };
        // A press and release can both fit between 120 Hz ticks.
        if tap {
            s.trigger_press();
        }
        self.advance(ctx, ctx.delta);
    }
    fn draw(&mut self, rc: &mut dyn RenderContext) {
        rc.clear(volta::Color::from_hex(0x8fb8d8));
        let renderer = self
            .renderer
            .get_or_insert_with(|| render::Renderer::new(rc, &self.sim.level, self.quality));
        renderer.draw(rc, &mut self.sim);
        if !self.hud.paused {
            self.hud.frame(rc.frame_time())
        }
        self.hud.draw(rc, &self.sim, &self.settings);
    }
}
fn start(saves: &Saves, now: u64) -> Result<ProxyClimb, String> {
    volta::shaped_text::configure_family(
        "en",
        "DejaVu Sans Mono",
        [(
            "DejaVuSansMono.ttf",
            include_bytes!("../assets/DejaVuSansMono.ttf").to_vec(),
            false,
        )],
    )?;
    pointer::init();
    let load = |storage: &volta::Storage| {
        let mut prefs = storage.load::<Prefs>().ok().flatten().unwrap_or_default();
        prefs.normalize();
        Ok(Some(prefs))
    };
    #[cfg(not(target_arch = "wasm32"))]
    let settings = saves.open_with("settings", Prefs::default, load)?;
    #[cfg(target_arch = "wasm32")]
    let settings = {
        let _ = saves;
        volta::Storage::browser("proxy-climb.settings.v1").open_with(Prefs::default, load)?
    };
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
        renderer: None,
        hud,
        #[cfg(not(target_arch = "wasm32"))]
        quality: if benchmark { 0 } else { settings.quality() },
        #[cfg(target_arch = "wasm32")]
        quality: settings.quality(),
        settings,
        clock: volta::simulation::FixedStep::new(120, 12),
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
