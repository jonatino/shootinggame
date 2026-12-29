//! Real frame intervals for the same two scenes as the pre-port benchmark.
//! Never enter the interactive input or relative mouse paths during a replay.
use super::*;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[derive(Default)]
pub(super) struct Benchmark {
    previous: Option<Instant>,
    elapsed: f64,
    phase: usize,
    frames: Vec<f64>,
    ticks: u64,
    shots: u64,
}

impl Benchmark {
    pub fn update(&mut self, sim: &mut Sim) -> f32 {
        let now = Instant::now();
        let dt = self
            .previous
            .replace(now)
            .map_or(1. / 60., |prev| now.duration_since(prev).as_secs_f64());
        self.elapsed += dt;
        if self.phase > 0 {
            self.frames.push(dt * 1000.);
        }
        if self.elapsed >= if self.phase == 0 { 2. } else { 12. } {
            if self.phase > 0 {
                let mut sorted = self.frames.clone();
                sorted.sort_unstable_by(f64::total_cmp);
                let tail = &sorted[sorted.len() - sorted.len().div_ceil(100)..];
                println!(
                    "{}",
                    serde_json::json!({
                        "scene": (["spawn", "cannon"][self.phase-1]),
                        "end": SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs_f64(),
                        "fps": self.frames.len() as f64 / self.elapsed,
                        "low": 1000. * tail.len() as f64 / tail.iter().sum::<f64>(),
                        "ticks": sim.ticks - self.ticks,
                        "shots": sim.combat.fired - self.shots,
                        "voxels":sim.world.bodies.iter().filter(|b|b.grid.fixed).map(|b|b.alive).sum::<usize>(),
                        "bodies":sim.world.bodies.iter().filter(|b|!b.grid.fixed).count(),
                        "chips":sim.world.particles.iter().filter(|p|p.kind==voxel::Kind::Chip).count(),
                        "times": self.frames,
                    })
                );
            }
            if self.phase == 2 {
                std::process::exit(0)
            }
            if self.phase == 1 {
                sim.player.pos = vec3(10., 0., 14.);
                sim.player.prev = sim.player.pos;
                sim.player.vel = Vec3::ZERO;
                sim.camera.yaw = 0.;
                sim.camera.pitch = 0.02;
                sim.present(1., 1.);
                sim.input.fire = true;
            }
            self.ticks = sim.ticks;
            self.shots = sim.combat.fired;
            self.phase += 1;
            self.frames.clear();
            self.elapsed = 0.;
        }
        dt as f32
    }
}
