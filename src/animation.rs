//! Mix the authored pose clips in rig space. Drawing and shooting must use
//! the same time, locomotion, landing, pitch and recoil sample.
use crate::{game::*, level::*, *};

pub struct Sample<'a> {
    pub rig: &'a Rig,
    a: &'a Pose,
    b: &'a Pose,
    phase: f32,
    weight: f32,
    aim: &'a Pose,
    pitch: f32,
    recoil: f32,
    landing: f32,
}
impl Sim {
    pub fn sample(&self) -> Sample<'_> {
        let rig = &self.level.weapons[self.combat.weapon];
        let p = &self.player;
        let cycle = if p.run { &rig.sprint } else { &rig.walk };
        let phase = p.phase * cycle.len() as f32 / std::f32::consts::TAU;
        let (a, b, weight) = if p.grounded {
            (
                &cycle[phase as usize % cycle.len()],
                &cycle[(phase as usize + 1) % cycle.len()],
                (flat(p.vel).length() / WALK).min(1.),
            )
        } else {
            let jump = if p.vel.y > 0. { &rig.rise } else { &rig.fall };
            (jump, jump, 1.)
        };
        let pitch = self.camera.pitch;
        let (aim, pitch) = if pitch < 0. {
            (&rig.up, pitch / -0.42)
        } else {
            (&rig.down, pitch / 1.25)
        };
        Sample {
            rig,
            a,
            b,
            weight,
            phase: phase.fract(),
            aim,
            pitch,
            recoil: self.combat.recoil,
            landing: (p.landing * 0.09).min(0.11),
        }
    }
    pub fn muzzle(&self) -> Vec3 {
        let pos = self.sample().point(|p| p.muzzle);
        self.presented + Quat::from_rotation_y(self.player.heading) * pos
    }
}
impl Sample<'_> {
    fn point(&self, get: impl Fn(&Pose) -> Vec3) -> Vec3 {
        let idle = get(&self.rig.idle);
        let mut v = idle.lerp(get(self.a).lerp(get(self.b), self.phase), self.weight)
            + (get(self.aim) - idle) * self.pitch
            + (get(&self.rig.kick) - idle) * self.recoil;
        v.y -= self.landing * v.y.max(0.);
        v
    }
    pub fn bone(&self, i: usize) -> Mat4 {
        let (scale, idle, _) = self.rig.idle.bones[i].to_scale_rotation_translation();
        let rotation = |p: &Pose| p.bones[i].to_scale_rotation_translation().1.normalize();
        let idle = idle.normalize();
        let walk = rotation(self.a).slerp(rotation(self.b), self.phase);
        let offset = |p: &Pose, t: f32| Quat::IDENTITY.slerp(rotation(p) * idle.conjugate(), t);
        let q = offset(&self.rig.kick, self.recoil)
            * offset(self.aim, self.pitch)
            * idle.slerp(walk, self.weight);
        Mat4::from_scale_rotation_translation(
            scale,
            q,
            self.point(|p| p.bones[i].w_axis.truncate()),
        )
    }
}
