//! Rebuild the game's one-shot sound effects. Only the encoder needs FFmpeg.
use std::{
    env,
    f64::consts::TAU,
    fs,
    io::{self, Write},
    path::PathBuf,
    process::{Command, Stdio},
};

const RATE: f64 = 44_100.;
const ATTACK: f64 = 0.004;
enum Wave {
    Sine,
    Square,
    Saw,
    Triangle,
    Noise,
}

struct Synth {
    state: u32,
    noise: std::collections::HashMap<usize, Vec<f64>>,
    samples: Vec<f64>,
}

impl Synth {
    fn add(&mut self, wave: Wave, from: f64, to: f64, duration: f64, peak: f64, attack: f64) {
        let count = if matches!(wave, Wave::Noise) {
            (duration * RATE).floor() as usize
        } else {
            ((duration + 0.08) * RATE).ceil() as usize
        };
        self.samples.resize(self.samples.len().max(count), 0.);
        let noise = if matches!(wave, Wave::Noise) {
            self.noise
                .entry(count)
                .or_insert_with(|| {
                    (0..count)
                        .map(|i| {
                            self.state ^= self.state << 13;
                            self.state ^= self.state >> 17;
                            self.state ^= self.state << 5;
                            (self.state as f64 / 2_147_483_648. - 1.)
                                * (1. - i as f64 / count as f64)
                        })
                        .collect()
                })
                .as_slice()
        } else {
            &[]
        };
        let mut phase: f64 = 0.;
        let (mut x1, mut x2, mut y1, mut y2) = (0., 0., 0., 0.);
        for (i, sample) in self.samples[..count].iter_mut().enumerate() {
            let t = i as f64 / RATE;
            let freq = from * (to / from).powf((t / duration).min(1.));
            let value = match wave {
                Wave::Sine => (phase * TAU).sin(),
                Wave::Square => {
                    if phase < 0.5 {
                        1.
                    } else {
                        -1.
                    }
                }
                Wave::Saw => 2. * (phase + 0.5).fract() - 1.,
                Wave::Triangle => 1. - 4. * ((phase + 0.25).fract() - 0.5).abs(),
                Wave::Noise => {
                    // Web Audio lowpass with its default 1 dB Q, sweeping
                    // exponentially from the initial cutoff to the final one.
                    let (s, c) = (TAU * freq / RATE).sin_cos();
                    let alpha = s / (2. * 10f64.powf(1. / 20.));
                    let y = ((1. - c) * 0.5 * (noise[i] + 2. * x1 + x2) + 2. * c * y1
                        - (1. - alpha) * y2)
                        / (1. + alpha);
                    (x2, x1, y2, y1) = (x1, noise[i], y1, y);
                    y
                }
            };
            phase = (phase + freq / RATE).fract();
            let envelope = if t < attack {
                t / attack
            } else {
                (1. - (t - attack) / duration).max(0.)
            };
            *sample += 0.0001 * (peak / 0.0001).powf(envelope) * 0.5 * value;
        }
    }
}

fn main() -> io::Result<()> {
    use Wave::*;
    let folder = env::args_os()
        .nth(1)
        .map(PathBuf::from)
        .unwrap_or_else(|| "assets/sfx".into());
    fs::create_dir_all(&folder)?;
    let mut synth = Synth {
        state: 0x6d2b79f5,
        noise: Default::default(),
        samples: vec![],
    };
    // A fixed noise stream keeps each effect reproducible, independent of gameplay.
    let base = [
        "pistol",
        "rifle",
        "shotgun",
        "rpg",
        "cannon",
        "explosion",
        "crash",
        "crumble",
        "glass",
        "hit",
        "hurt",
        "pickup",
        "kill",
        "jump",
    ]
    .into_iter()
    .map(|name| (name, 100));
    let impacts = (1..10)
        .map(|i| ("crash", i * 10))
        .chain((3..10).map(|i| ("crumble", i * 10)))
        .chain((1..4).map(|i| ("glass", i * 25)));
    for (name, percent) in base.chain(impacts) {
        let level = percent as f64 / 100.;
        synth.samples.clear();
        match name {
            "pistol" => {
                synth.add(Square, 540., 190., 0.07, 0.30, ATTACK);
                synth.add(Noise, 3800., 900., 0.04, 0.18, ATTACK)
            }
            "rifle" => {
                synth.add(Square, 680., 240., 0.05, 0.26, ATTACK);
                synth.add(Noise, 4200., 1100., 0.035, 0.2, ATTACK)
            }
            "shotgun" => {
                synth.add(Noise, 1900., 280., 0.22, 0.5, ATTACK);
                synth.add(Square, 210., 55., 0.16, 0.36, ATTACK)
            }
            "rpg" => {
                synth.add(Noise, 900., 180., 0.45, 0.45, ATTACK);
                synth.add(Saw, 150., 38., 0.42, 0.4, ATTACK)
            }
            "cannon" => {
                synth.add(Noise, 5200., 680., 0.04, 0.18, ATTACK);
                synth.add(Square, 155., 72., 0.045, 0.16, ATTACK)
            }
            "explosion" => {
                synth.add(Noise, 760., 70., 0.8, 0.75, ATTACK);
                synth.add(Sine, 95., 28., 0.62, 0.62, ATTACK)
            }
            "crash" => {
                synth.add(
                    Noise,
                    420. + level * 500.,
                    60.,
                    0.35 + level * 0.6,
                    0.18 + level * 0.5,
                    ATTACK,
                );
                synth.add(
                    Sine,
                    70.,
                    26.,
                    0.3 + level * 0.4,
                    0.14 + level * 0.4,
                    ATTACK,
                )
            }
            "crumble" => synth.add(
                Noise,
                1500.,
                240.,
                0.5 + level * 0.5,
                0.12 + level * 0.25,
                ATTACK,
            ),
            "glass" => {
                synth.add(Noise, 7200., 3200., 0.18, 0.08 + level * 0.16, ATTACK);
                synth.add(Triangle, 2400., 3600., 0.06, 0.05 + level * 0.06, ATTACK);
                synth.add(Triangle, 3100., 1900., 0.09, 0.04 + level * 0.05, 0.03)
            }
            "hit" => synth.add(Square, 320., 150., 0.07, 0.2, ATTACK),
            "hurt" => {
                synth.add(Sine, 230., 85., 0.26, 0.34, ATTACK);
                synth.add(Noise, 1300., 320., 0.2, 0.24, ATTACK)
            }
            "pickup" => {
                synth.add(Sine, 520., 900., 0.12, 0.2, ATTACK);
                synth.add(Sine, 680., 1100., 0.12, 0.16, 0.05)
            }
            "kill" => {
                synth.add(Square, 900., 420., 0.08, 0.2, ATTACK);
                synth.add(Square, 620., 280., 0.08, 0.15, 0.06)
            }
            "jump" => synth.add(Square, 120., 240., 0.1, 0.12, ATTACK),
            _ => unreachable!(),
        }
        // Normalize the noise peak to the loudest clip. Playback restores
        // the continuous distance gain independently of the sampled timbre.
        let normalize = match name {
            "crash" => 0.68 / (0.18 + level * 0.5),
            "crumble" => 0.37 / (0.12 + level * 0.25),
            "glass" => 0.24 / (0.08 + level * 0.16),
            _ => 1.,
        };
        let name = if percent == 100 {
            name.to_string()
        } else {
            format!("{name}-{percent}")
        };
        let pcm: Vec<_> = synth
            .samples
            .iter()
            .flat_map(|&v| ((v * normalize) as f32).to_le_bytes())
            .collect();
        let mut encoder = Command::new("ffmpeg")
            .args([
                "-loglevel",
                "error",
                "-y",
                "-f",
                "f32le",
                "-ar",
                "44100",
                "-ac",
                "1",
                "-i",
                "-",
                "-c:a",
                "libvorbis",
                "-q:a",
                "5",
                "-fflags",
                "+bitexact",
            ])
            .arg(folder.join(format!("{name}.ogg")))
            .stdin(Stdio::piped())
            .spawn()?;
        encoder.stdin.take().unwrap().write_all(&pcm)?;
        if !encoder.wait()?.success() {
            return Err(io::Error::other(format!("Could not encode {name}")));
        }
    }
    Ok(())
}
