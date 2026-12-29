//! The same baked level is embedded on desktop and in the WASM module.
use crate::*;
use flate2::read::GzDecoder;
use serde::Deserialize;
use std::io::Read;

#[derive(Deserialize)]
pub struct Level {
    pub geometry: Vec<Geometry>,
    pub cube: usize,
    pub ball: usize,
    pub plane: usize,
    /// First mesh of each thigh, knee pad, shin, boot and sole sequence.
    pub leg_starts: [usize; 2],
    pub palette: Vec<[u8; 4]>,
    pub grids: Vec<Grid>,
    pub holds: Vec<Hold>,
    pub actors: Vec<ActorSpec>,
    pub packs: Vec<Vec3>,
    pub pack: Model,
    pub fleet: Vec<VehicleSpec>,
    pub weapons: Vec<Rig>,
    pub hang: Model,
    pub transfer: Vec<Model>,
    pub climb: Vec<Model>,
}
impl Level {
    pub fn load() -> Result<Self, String> {
        let mut json = Vec::new();
        GzDecoder::new(&include_bytes!(concat!(env!("OUT_DIR"), "/city.json.gz"))[..])
            .read_to_end(&mut json)
            .map_err(|e| e.to_string())?;
        serde_json::from_slice(&json).map_err(|e| e.to_string())
    }
}
#[derive(Deserialize)]
pub struct Geometry {
    pub vertices: Vec<f32>,
    pub indices: Vec<u32>,
}
#[derive(Deserialize)]
pub struct Node {
    pub mesh: usize,
    pub matrix: Mat4,
    pub instances: Vec<[f32; 19]>,
    pub tint: Vec4,
    pub unlit: bool,
    pub joint: String,
    pub pivot: Vec3,
}
pub type Model = Vec<Node>;
#[derive(Deserialize, Clone, Copy)]
pub struct Blast {
    pub radius: f32,
    pub power: f32,
    pub impulse: f32,
    pub fire: f32,
}
#[derive(Deserialize)]
pub struct Grid {
    pub id: usize,
    pub size: IVec3,
    pub step: f32,
    pub cells: Vec<u8>,
    pub origin: Vec3,
    pub rot: Quat,
    pub fixed: bool,
    pub anchor: bool,
    pub loads: bool,
    pub strength: f32,
    pub explosive: Option<Blast>,
    #[cfg(test)]
    pub name: String,
}
#[derive(Deserialize)]
pub struct Hold {
    pub point: Vec3,
    pub normal: Vec3,
    pub root: Vec3,
    pub grid: usize,
    pub up: Vec<usize>,
    pub down: Vec<usize>,
    pub side: Vec<usize>,
    pub vault: Option<Vec3>,
}
#[derive(Deserialize)]
pub struct ActorSpec {
    pub pos: Vec3,
    pub path: Vec<Vec3>,
    pub hp: f32,
    pub cooldown: f32,
    pub parts: Vec<Part>,
}
#[derive(Deserialize)]
pub struct Part {
    pub name: String,
    pub pivot: Vec3,
    pub rot: Quat,
    pub hp: f32,
    pub model: Model,
    pub size: Vec3,
    pub center: Vec3,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VehicleSpec {
    pub name: String,
    pub pos: Vec3,
    pub half: Vec3,
    pub mass: f32,
    pub acceleration: f32,
    pub top_speed: f32,
    pub steering: f32,
    pub wheel: f32,
    #[serde(default)]
    pub flight: bool,
    #[serde(default)]
    pub tracked: bool,
    pub model: Model,
    pub driver: Model,
    pub track: Option<Track>,
}
#[derive(Deserialize)]
pub struct Track {
    pub x: f32,
    pub y: f32,
    pub radius: f32,
    pub half: f32,
    pub cells: Vec<Vec3>,
}
#[derive(Deserialize)]
pub struct Pose {
    pub bones: Vec<Mat4>,
    pub muzzle: Vec3,
}
#[derive(Deserialize)]
pub struct Rig {
    pub model: Model,
    pub idle: Pose,
    pub up: Pose,
    pub down: Pose,
    pub kick: Pose,
    pub rise: Pose,
    pub fall: Pose,
    pub walk: Vec<Pose>,
    pub sprint: Vec<Pose>,
}
