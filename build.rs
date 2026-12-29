//! Compile the editable city into the same self-contained level on all targets.
use flate2::{Compression, read::GzDecoder, write::GzEncoder};
use serde_json::Value;
use std::{collections::HashSet, env, error::Error, fs, path::PathBuf};

fn main() -> Result<(), Box<dyn Error>> {
    println!("cargo:rerun-if-changed=assets/city");
    let directory = PathBuf::from("assets/city");
    let json = |name: &str| -> Result<Value, Box<dyn Error>> {
        Ok(serde_json::from_slice(&fs::read(directory.join(name))?)?)
    };
    let mut level = json("layout.json")?;
    let palette = json("palette.json")?;
    let colors = palette.as_array().ok_or("invalid palette")?.len();
    let voxels = fs::read(directory.join("voxels.bin"))?;
    let mut ids = HashSet::new();
    for grid in level["grids"].as_array_mut().ok_or("missing grids")? {
        let id = grid["id"].as_u64().ok_or("missing grid id")?;
        if id == 0 || !ids.insert(id) {
            return Err(format!("duplicate or reserved grid id {id}").into());
        }
        let size: [usize; 3] = serde_json::from_value(grid["size"].take())?;
        let offset: usize = serde_json::from_value(grid["offset"].take())?;
        let count = size
            .into_iter()
            .try_fold(1usize, usize::checked_mul)
            .filter(|&n| n > 0)
            .ok_or_else(|| format!("invalid size of grid {id}"))?;
        let cells = voxels
            .get(offset..)
            .and_then(|rest| rest.get(..count))
            .ok_or_else(|| format!("grid {id} extends beyond voxels.bin"))?;
        if cells.iter().any(|&v| usize::from(v) >= colors) {
            return Err(format!("unknown material in grid {id}").into());
        }
        grid["size"] = size.into();
        grid.as_object_mut().unwrap().remove("offset");
        grid["cells"] = cells.into();
    }
    level["palette"] = palette;

    let file = fs::File::open(directory.join("models.json.gz"))?;
    let mut models: Value = serde_json::from_reader(GzDecoder::new(file))?;
    let [left, right]: [usize; 2] = serde_json::from_value(level["leg_starts"].clone())?;
    let arms: [usize; 2] = serde_json::from_value(level["arm_starts"].clone())?;
    let count = models["hang"]
        .as_array()
        .ok_or("missing climbing rig")?
        .len();
    if arms[0].saturating_add(18) > arms[1]
        || arms[1].saturating_add(18) > left
        || right.saturating_add(5) > count
    {
        return Err("invalid limb ranges in climbing rig".into());
    }
    for name in ["transfer", "climb"] {
        let frames = models[name].as_array().ok_or("missing climbing clip")?;
        if frames.is_empty()
            || frames
                .iter()
                .any(|pose| pose.as_array().map(Vec::len) != Some(count))
        {
            return Err(format!("{name} clip does not match the climbing rig").into());
        }
    }
    for rig in models["weapons"].as_array().ok_or("missing player rigs")? {
        let nodes = rig["model"].as_array().ok_or("missing player model")?.len();
        if left.saturating_add(5) > right || right.saturating_add(5) > nodes {
            return Err("invalid leg mesh ranges in player rig".into());
        }
    }
    for actor in level["actors"].as_array_mut().ok_or("missing actors")? {
        let name = actor["model"].as_str().ok_or("missing character model")?;
        let parts = models["characters"]
            .get(name)
            .ok_or_else(|| format!("unknown character {name}"))?;
        actor.as_object_mut().unwrap().remove("model");
        actor["parts"] = parts.clone();
    }
    for vehicle in level["fleet"].as_array_mut().ok_or("missing vehicles")? {
        let name = vehicle["model"].as_str().ok_or("missing vehicle model")?;
        let model = models["vehicles"]
            .get(name)
            .and_then(Value::as_object)
            .ok_or_else(|| format!("unknown vehicle {name}"))?;
        vehicle.as_object_mut().unwrap().extend(model.clone());
    }
    for key in ["geometry", "pack", "weapons", "hang", "transfer", "climb"] {
        level[key] = models[key].take();
    }
    let output = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("city.json.gz");
    let mut archive = GzEncoder::new(fs::File::create(output)?, Compression::default());
    serde_json::to_writer(&mut archive, &level)?;
    archive.finish()?;
    Ok(())
}
