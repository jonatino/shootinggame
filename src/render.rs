use crate::*;
use game::*;
use level::*;
use meshing::Mesh;
use rustc_hash::FxHashMap;
use volta::glam::camera::rh::{proj::directx, view};
use volta::{
    RenderTarget,
    mesh::{self, wgpu as w},
};
use voxel::*;
use w::util::DeviceExt;

fn buffer<T: bytemuck::Pod>(device: &w::Device, data: &[T], usage: w::BufferUsages) -> w::Buffer {
    device.create_buffer_init(&w::util::BufferInitDescriptor {
        label: Some("Proxy Climb geometry"),
        contents: bytemuck::cast_slice(data),
        usage,
    })
}
use mesh::{Geometry as GeometryBuffers, instance};
fn upload(device: &w::Device, m: &Mesh) -> GeometryBuffers {
    GeometryBuffers::upload(device, &m.vertices, &m.indices)
}
// The two belts share geometry, but each runs at its own road speed.
fn update_track(track: &Track, phase: [f32; 2], data: &mut [[f32; 19]]) {
    use std::f32::consts::PI;
    let straight = 2. * track.half;
    let arc = PI * track.radius;
    let length = 2. * (straight + arc);
    for (link, chunk) in data.chunks_exact_mut(track.cells.len()).enumerate() {
        let side = link / 48;
        let d = (link as f32 / 48. * length + phase[side]).rem_euclid(length);
        let (z, y, angle) = if d < straight {
            (d - track.half, track.radius, 0.)
        } else if d < straight + arc {
            let a = (d - straight) / track.radius;
            (
                track.half + a.sin() * track.radius,
                a.cos() * track.radius,
                a,
            )
        } else if d < 2. * straight + arc {
            (track.half - (d - straight - arc), -track.radius, PI)
        } else {
            let a = PI + (d - 2. * straight - arc) / track.radius;
            (
                -track.half + a.sin() * track.radius,
                a.cos() * track.radius,
                a,
            )
        };
        let offset = vec3(if side == 0 { -track.x } else { track.x }, y + track.y, z);
        let rot = Quat::from_rotation_x(angle);
        for (instance, &cell) in chunk.iter_mut().zip(&track.cells) {
            let m = Mat4::from_rotation_translation(rot, offset + rot * cell);
            instance[..16].copy_from_slice(&m.to_cols_array());
        }
    }
}
struct Surface {
    revision: u64,
    chunks: FxHashMap<IVec3, [Option<GeometryBuffers>; 2]>,
}
pub struct Renderer {
    output: RenderTarget,
    composite: volta::Shader,
    depth: mesh::Depth,

    pass: mesh::MeshPass,
    material: w::BindGroup,
    shapes: Vec<GeometryBuffers>,
    tracer: usize,
    rocket: usize,
    identity: w::Buffer,
    instances: FxHashMap<usize, w::Buffer>,
    surfaces: FxHashMap<usize, Surface>,
    effects: Vec<w::Buffer>,
    track_data: Vec<[f32; 19]>,
    belt_phase: FxHashMap<usize, [f32; 2]>,
}
// Two matrices, camera, options, one muzzle and four local lights.
const FRAME_FLOATS: usize = 40 + 5 * 8;
fn point_lights(sim: &Sim, frame: &mut [f32; FRAME_FLOATS]) {
    let mut lights = frame[40..].as_chunks_mut::<8>().0.iter_mut();
    let write = |slot: &mut [f32], pos: Vec3, reach: f32, rgb: Vec3, peak: f32| {
        slot[..4].copy_from_slice(&pos.extend(reach).to_array());
        slot[4..].copy_from_slice(&rgb.extend(peak).to_array());
    };
    let muzzle = lights.next().unwrap();
    if let Some((at, life)) = sim.combat.flash {
        write(
            muzzle,
            at,
            14.,
            vec3(255., 196., 106.) / 255.,
            1.5 + life * 40.,
        );
    }
    for p in sim
        .world
        .particles
        .iter()
        .rev()
        .filter(|p| p.kind == Kind::Light)
    {
        let Some(slot) = lights.next() else { return };
        write(
            slot,
            p.pos,
            p.size * 5.,
            p.color,
            (2.2 + 0.55 * p.size) * (1. - p.age / p.life).powi(2),
        );
    }
    if lights.len() == 0 || sim.world.fires.is_empty() {
        return;
    }
    // Group nearby burning cells. The brightest close clusters get the
    // remaining slots after blast flashes.
    let mut clusters = FxHashMap::<IVec3, (Vec3, f32)>::default();
    for f in &sim.world.fires {
        if let Some(i) = sim.world.find(f.id) {
            let b = &sim.world.bodies[i];
            if b.grid.cells[f.cell] == 0 {
                continue;
            }
            let pos = b.pos(f.cell);
            let (sum, count) = clusters.entry((pos / 3.).floor().as_ivec3()).or_default();
            *sum += pos;
            *count += 1.;
        }
    }
    let mut ranked: Vec<_> = clusters
        .into_values()
        .map(|(sum, n)| {
            let center = sum / n;
            let score = n / (1. + center.distance_squared(sim.camera.pos) / 400.);
            (center, n, score)
        })
        .collect();
    ranked.sort_unstable_by(|a, b| b.2.total_cmp(&a.2));
    let first = 4 - lights.len();
    for (i, (slot, (center, n, _))) in lights.zip(ranked).enumerate() {
        let phase = (first + i) as f32 * 1.7;
        let flicker = 0.7
            + 0.18 * (sim.time * 23. + phase).sin()
            + 0.12 * (sim.time * 7.3 + phase * 2.).sin();
        write(
            slot,
            center + Vec3::Y * 0.6,
            9.,
            vec3(255., 138., 58.) / 255.,
            (0.55 + n * 0.12).min(2.6) * flicker,
        );
    }
}
fn node_key(node: &Node) -> usize {
    std::ptr::from_ref(node).addr()
}
fn transform(pos: Vec3, q: Quat, size: Vec3) -> Mat4 {
    Mat4::from_scale_rotation_translation(size, q, pos)
}
impl Quality {
    fn shadow_size(self) -> Option<u32> {
        match self {
            Self::High => Some(2048),
            Self::Balanced => Some(1024),
            Self::Performance => None,
        }
    }

    fn render_scale(self, draw: &volta::Draw) -> f32 {
        draw.dpi().min(match self {
            Self::High => 2.,
            Self::Balanced => 1.5,
            Self::Performance => 1.,
        })
    }
}
impl Renderer {
    pub fn new(draw: &mut volta::Draw, level: &Level, quality: Quality) -> Result<Self, String> {
        let composite =
            draw.shader_named("src/composite.wgsl", include_str!("composite.wgsl"), &[]);
        let mut output = RenderTarget::scaled(quality.render_scale(draw));
        let gpu = output
            .prepare(draw)
            .ok_or("Volta mesh device unavailable")?;
        let device = gpu.device;
        let pass = mesh::MeshPass::new(
            device,
            gpu.surface.texture().format(),
            include_str!("city.wgsl"),
            (FRAME_FLOATS * 4) as u64,
            quality.shadow_size(),
        );
        let material = pass.material(&mesh::attachment(
            device,
            1,
            1,
            w::TextureFormat::Rgba8Unorm,
        ));
        let mut shapes: Vec<_> = level
            .geometry
            .iter()
            .map(|g| {
                let mut m = Mesh {
                    vertices: Vec::with_capacity(g.vertices.len() / 6 * 11),
                    indices: g.indices.clone(),
                };
                for v in g.vertices.as_chunks::<6>().0 {
                    m.vertex(Vec3::from_slice(v), Vec3::from_slice(&v[3..]), Vec3::ONE)
                }
                upload(device, &m)
            })
            .collect();
        let tracer = shapes.len();
        shapes.push(upload(device, &meshing::projectile(6, false)));
        let rocket = shapes.len();
        shapes.push(upload(device, &meshing::projectile(8, true)));
        let identity = buffer(
            device,
            &[instance(Mat4::IDENTITY, Vec3::ONE)],
            w::BufferUsages::VERTEX,
        );
        let mut instances = FxHashMap::default();
        for node in level
            .actors
            .iter()
            .flat_map(|a| a.parts.iter().flat_map(|p| &p.model))
            .chain(level.fleet.iter().flat_map(|f| &f.model))
        {
            if !node.instances.is_empty() {
                instances.insert(
                    node_key(node),
                    buffer(
                        device,
                        &node.instances,
                        w::BufferUsages::VERTEX | w::BufferUsages::COPY_DST,
                    ),
                );
            }
        }
        let effects = (0..5)
            .map(|_| {
                device.create_buffer(&w::BufferDescriptor {
                    label: Some("Particles"),
                    size: 19 * 4 * 8192,
                    usage: w::BufferUsages::VERTEX | w::BufferUsages::COPY_DST,
                    mapped_at_creation: false,
                })
            })
            .collect();
        Ok(Self {
            output,
            composite,
            depth: mesh::Depth::default(),
            pass,
            material,
            shapes,
            tracer,
            rocket,
            identity,
            instances,
            surfaces: Default::default(),
            effects,
            track_data: vec![],
            belt_phase: Default::default(),
        })
    }
    fn sync(&mut self, sim: &Sim) {
        self.surfaces.retain(|id, _| sim.world.find(*id).is_some());
        for b in &sim.world.bodies {
            let mut changed = Vec::new();
            let entry = self.surfaces.entry(b.grid.id).or_insert_with(|| {
                let n = (b.grid.size + 15) / 16;
                for x in 0..n.x {
                    for y in 0..n.y {
                        for z in 0..n.z {
                            changed.push(ivec3(x, y, z));
                        }
                    }
                }
                Surface {
                    chunks: Default::default(),
                    revision: b.revision,
                }
            });
            if entry.revision != b.revision {
                for (&key, &revision) in &b.chunk_revisions {
                    if revision > entry.revision {
                        changed.push(key);
                    }
                }
                entry.revision = b.revision;
            }
            for key in changed {
                let pair = meshing::chunk(b, &sim.world.palette, key)
                    .map(|m| (!m.indices.is_empty()).then(|| upload(&self.pass.device, &m)));
                if pair.iter().all(Option::is_none) {
                    entry.chunks.remove(&key);
                } else {
                    entry.chunks.insert(key, pair);
                }
            }
        }
    }
    pub fn draw(&mut self, draw: &mut volta::Draw, sim: &Sim, quality: Quality) {
        let alpha = draw.interpolation();
        let shadow_size = quality.shadow_size();
        self.pass.set_shadow_size(shadow_size);
        self.output.set_scale(quality.render_scale(draw));
        let Some(gpu) = self.output.prepare(draw) else {
            return;
        };
        let (w, h) = gpu.size;
        self.sync(sim);
        for (v, spec) in sim.vehicles.iter().zip(&sim.level.fleet) {
            let Some(track) = &spec.track else { continue };
            let Some(node) = spec.model.iter().find(|n| n.joint == "track") else {
                continue;
            };
            let key = node_key(node);
            if self.belt_phase.get(&key) == Some(&v.tracks) {
                continue;
            }
            self.track_data.clone_from(&node.instances);
            update_track(track, v.tracks, &mut self.track_data);
            gpu.queue.write_buffer(
                &self.instances[&key],
                0,
                bytemuck::cast_slice(&self.track_data),
            );
            self.belt_phase.insert(key, v.tracks);
        }
        let s = &sim.level;
        let cam = &sim.camera;
        let (position, eye) = sim.render_positions(alpha);
        let aspect = w as f32 / h as f32;
        let view = cam.projection(eye, aspect);
        let sun = directx::orthographic(-80., 80., -80., 80., 0.5, 220.)
            * view::look_at_mat4(vec3(40., 60., 25.), Vec3::ZERO, Vec3::Y);
        let mut frame = [0.; FRAME_FLOATS];
        frame[..16].copy_from_slice(&view.to_cols_array());
        frame[16..32].copy_from_slice(&sun.to_cols_array());
        if sim.player.hp < 30. {
            frame[36] = 0.75 - 0.2 * (sim.time * std::f32::consts::TAU / 0.9).cos();
        }
        frame[32..36].copy_from_slice(&[eye.x, eye.y, eye.z, h as f32]);
        frame[38] = (sim.player.hurt * 4.).max(0.);
        frame[39] = aspect;
        point_lights(sim, &mut frame);
        let mut draws = vec![];
        let mut scene = Scene {
            shapes: &self.shapes,
            material: &self.material,
            identity: &self.identity,
            instances: &self.instances,
            draws: &mut draws,
        };
        scene.shape(
            s.ball,
            transform(eye, Quat::IDENTITY, Vec3::splat(800.)),
            vec3(143., 184., 216.).extend(255.) / 255.,
            true,
        );
        // The plane was vertex-lit. Its four distant corners are outside
        // all local lights, so only apply the directional light and sky.
        scene.push(
            &self.shapes[s.plane],
            &self.identity,
            1,
            transform(
                Vec3::ZERO,
                Quat::from_rotation_x(-std::f32::consts::FRAC_PI_2),
                Vec3::splat(260.),
            ),
            vec3(111., 143., 79.).extend(255.) / 255.,
            [-1., 0., 0.],
        );
        for b in &sim.world.bodies {
            let alpha = if b.sleeping || b.grid.fixed {
                1.
            } else {
                ((sim.ticks % 2) as f32 + alpha) * 0.5
            };
            let model = transform(
                b.prev_origin.lerp(b.grid.origin, alpha),
                b.prev_rot.slerp(b.grid.rot, alpha),
                Vec3::splat(b.grid.step),
            );
            for pair in self.surfaces[&b.grid.id].chunks.values() {
                for (i, g) in pair.iter().enumerate() {
                    if let Some(g) = g {
                        scene.push(
                            g,
                            &self.identity,
                            1,
                            model,
                            Vec3::ONE.extend(if i == 0 && cam.faded.contains(&b.grid.id) {
                                0.14
                            } else if i == 1 {
                                0.38
                            } else {
                                1.
                            }),
                            [1., 0., 0.],
                        )
                    }
                }
            }
        }
        for (v, spec) in sim.vehicles.iter().zip(&s.fleet) {
            let model = Mat4::from_rotation_translation(v.rot, v.pos);
            for node in &spec.model {
                let rot = match node.joint.as_str() {
                    "steer" => Quat::from_rotation_z(-v.steer * 1.5),
                    "front" => Quat::from_rotation_y(v.steer) * Quat::from_rotation_x(v.wheels),
                    "wheel" => Quat::from_rotation_x(v.wheels),
                    "road" => Quat::from_rotation_x(
                        -v.tracks[usize::from(node.pivot.x > 0.)] / spec.wheel,
                    ),
                    "turret" => Quat::from_rotation_y(v.turret),
                    "rotory" => Quat::from_rotation_y(v.rotor),
                    "rotorx" => Quat::from_rotation_x(v.rotor),
                    "door" => {
                        Quat::from_rotation_x(v.spool * (1. - v.vel.length() / 25.).max(0.) * 1.2)
                    }
                    _ => Quat::IDENTITY,
                };
                let mut pivot = node.pivot;
                if matches!(node.joint.as_str(), "front" | "wheel") {
                    pivot.y += v.suspension
                        [2 * usize::from(node.pivot.x > 0.) + usize::from(node.pivot.z > 0.)];
                }
                if node.joint == "gear" {
                    if v.gear < 0.08 {
                        continue;
                    }
                    pivot.y += (1. - v.gear) * 0.65;
                }
                let joint = Mat4::from_rotation_translation(rot, pivot)
                    * Mat4::from_translation(-node.pivot);
                scene.node(node, model * joint * node.matrix);
            }
        }
        for (a, spec) in sim.combat.actors.iter().zip(&s.actors) {
            if a.hp <= 0. {
                continue;
            }
            for (j, part) in spec.parts.iter().enumerate() {
                if a.parts[j] > 0. {
                    scene.model(&part.model, a.pose(part))
                }
            }
        }
        for l in &sim.combat.loose {
            let model = Mat4::from_rotation_translation(l.body.rot.as_quat(), l.body.pos.as_vec3());
            for &(index, local) in &l.pieces {
                scene.model(&s.actors[l.actor].parts[index].model, model * local);
            }
        }
        for pack in &sim.combat.packs {
            if pack.respawn > 0. {
                continue;
            }
            let pos = pack.spec.pos + Vec3::Y * 0.5;
            let q = Quat::from_rotation_y(pack.yaw);
            if let Some(w) = pack.spec.kind.weapon() {
                let color = [
                    vec3(138., 106., 66.),
                    vec3(68., 74., 82.),
                    vec3(111., 84., 51.),
                ][w];
                let width = if w == 2 { 0.2 } else { 0.18 };
                scene.shape(
                    s.cube,
                    transform(pos, q, vec3(width, 0.4, width)),
                    (color / 255.).extend(1.),
                    false,
                );
                scene.shape(
                    s.cube,
                    transform(pos + Vec3::Y * 0.18, q, vec3(0.25, 0.05, 0.18)),
                    vec3(1., 0.83137, 0.47451).extend(1.),
                    false,
                );
            } else {
                scene.model(&s.pack, Mat4::from_rotation_translation(q, pos));
            }
        }
        scene.player(sim, position);
        for c in &sim.combat.charges {
            let q = Quat::from_rotation_arc(Vec3::Z, c.out.normalize_or_zero());
            scene.shape(
                s.cube,
                transform(c.pos, q, vec3(0.26, 0.16, 0.09)),
                vec3(0.788235, 0.72549, 0.541176).extend(1.),
                false,
            );
            if (c.phase
                + sim.time
                    * if sim.combat.sequence.is_some() {
                        30.
                    } else {
                        6.
                    })
            .sin()
                > 0.
            {
                scene.shape(
                    s.cube,
                    transform(
                        c.pos + q * vec3(0.07, 0.03, 0.05),
                        q,
                        vec3(0.05, 0.05, 0.03),
                    ),
                    vec3(1., 0.1647, 0.10196).extend(1.),
                    true,
                )
            }
        }
        for l in &sim.combat.lines {
            scene.line(
                self.tracer,
                l.a,
                l.b,
                l.thick,
                vec3(1., 0.94, 0.4).extend(l.life / 0.45),
            );
            let spark = (l.life - 0.17) / 0.28;
            if spark > 0. {
                scene.shape(
                    s.ball,
                    transform(l.b, Quat::IDENTITY, Vec3::splat(0.44)),
                    Vec3::ONE.extend(spark),
                    true,
                );
            }
        }
        for p in &sim.combat.shots {
            let dir = p.vel.normalize_or_zero();
            if p.rocket {
                scene.shape(
                    self.rocket,
                    transform(
                        p.pos,
                        Quat::from_rotation_arc(Vec3::Z, dir),
                        vec3(0.3, 0.3, 0.6),
                    ),
                    vec3(0.2902, 0.22745, 0.1647).extend(1.),
                    false,
                );
            } else {
                let lag = (1. - alpha) * STEP;
                let tip = p.pos - p.vel * lag;
                let len = ((2.5 - p.life - lag) * p.vel.length()).clamp(0.02, 1.1);
                scene.line(
                    self.tracer,
                    tip - dir * len,
                    tip,
                    0.0512,
                    vec3(1., 0.4157, 0.2078).extend(1.),
                );
            }
        }
        let facing = Quat::from_mat3(&Mat3::from_cols(
            cam.dir.cross(Vec3::Y).normalize(),
            cam.dir.cross(Vec3::Y).cross(cam.dir).normalize(),
            -cam.dir,
        ));
        let mut batches: [Vec<[f32; 19]>; 5] = Default::default();
        for p in &sim.world.particles {
            let t = p.age / p.life;
            let (i, q, scale) = match p.kind {
                Kind::Chip => (
                    0,
                    Quat::from_euler(
                        volta::glam::EulerRot::XYZ,
                        p.rotation.x,
                        p.rotation.y,
                        p.rotation.z,
                    ),
                    (p.life - p.age) / 1.2,
                ),
                Kind::Flame | Kind::Spark | Kind::Smoke | Kind::Dust => {
                    let batch = match p.kind {
                        Kind::Smoke => 2,
                        Kind::Dust => 3,
                        _ => 1,
                    };
                    (batch, facing * Quat::from_rotation_z(p.rotation.z), 1.)
                }
                Kind::Scorch => (4, Quat::from_rotation_x(-std::f32::consts::FRAC_PI_2), 1.),
                Kind::Flash => {
                    scene.shape(
                        s.ball,
                        transform(p.pos, Quat::IDENTITY, Vec3::splat(p.size * (0.6 + 1.2 * t))),
                        p.color.extend(0.7 * (1. - t)),
                        true,
                    );
                    continue;
                }
                Kind::Light => continue,
            };
            let size = p.size * if i == 0 { scale.min(1.) } else { scale };
            let mut data = instance(transform(p.pos, q, Vec3::splat(size)), p.color);
            // The affine transform's unused bottom-left element carries
            // per-sprite opacity without changing Volta's instance stride.
            if i != 0 {
                data[3] = if i == 4 {
                    0.68 * (1. - t)
                } else {
                    p.alpha * (t * 8.).min(1.) * (1. - t) * (1. - t * 0.35)
                };
            }
            batches[i].push(data);
        }
        for (i, batch) in batches.iter().enumerate() {
            if batch.is_empty() {
                continue;
            }
            gpu.queue
                .write_buffer(&self.effects[i], 0, bytemuck::cast_slice(batch));
            let g = &self.shapes[if i == 0 { s.cube } else { s.plane }];
            scene.push(
                g,
                &self.effects[i],
                batch.len() as u32,
                Mat4::IDENTITY,
                Vec3::ONE.extend(f32::from(i == 0)),
                [0., f32::from(i != 0), [0., 1., 2., 2., 1.][i]],
            );
        }
        // Keep the original mesh order for panes sharing a grid origin.
        // Glass on separate grids and faded walls blend back to front.
        draws.sort_by(|a, b| {
            let depth = |d: &mesh::Draw<'_>| (Vec3::from_slice(&d.object[12..]) - eye).dot(cam.dir);
            a.transparent.cmp(&b.transparent).then_with(|| {
                if a.transparent {
                    depth(b).total_cmp(&depth(a))
                } else {
                    std::cmp::Ordering::Equal
                }
            })
        });
        let depth = self.depth.prepare(&gpu);
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        let fragment = if shadow_size.is_some() {
            "fs_main"
        } else {
            "fs_unshadowed"
        };
        self.pass.render(
            gpu.queue,
            &mut encoder,
            gpu.surface.view(),
            depth,
            &frame,
            draws.into_iter().map(|draw| mesh::Batch {
                fragment,
                ..draw.into()
            }),
        );
        gpu.queue.submit([encoder.finish()]);
        draw.with_shader(self.composite, |draw| self.output.present(draw));
    }
}
struct Scene<'a, 'b> {
    shapes: &'a [GeometryBuffers],
    identity: &'a w::Buffer,
    instances: &'a FxHashMap<usize, w::Buffer>,
    material: &'a w::BindGroup,
    draws: &'b mut Vec<mesh::Draw<'a>>,
}
impl<'a> Scene<'a, '_> {
    fn push(
        &mut self,
        g: &'a GeometryBuffers,
        instances: &'a w::Buffer,
        copies: u32,
        model: Mat4,
        tint: Vec4,
        flags: [f32; 3],
    ) {
        let mut object = [0.; 28];
        object[..16].copy_from_slice(&model.to_cols_array());
        object[16..20].copy_from_slice(&tint.to_array());
        object[20..23].copy_from_slice(&flags);
        self.draws.push(mesh::Draw {
            vertices: &g.vertices,
            indices: Some((&g.indices, w::IndexFormat::Uint32)),
            count: g.count,
            instances,
            copies,
            object,
            material: self.material,
            transparent: tint.w < 1.,
            passes: if flags[1] == 0. && tint.w >= 1. {
                mesh::MeshPasses::Both
            } else {
                mesh::MeshPasses::Camera
            },
        });
    }
    fn shape(&mut self, id: usize, m: Mat4, c: Vec4, unlit: bool) {
        self.push(
            &self.shapes[id],
            self.identity,
            1,
            m,
            c,
            [0., unlit as u8 as f32, 0.],
        );
    }
    fn line(&mut self, id: usize, a: Vec3, b: Vec3, width: f32, c: Vec4) {
        let v = b - a;
        if v.length() < 0.001 {
            return;
        }
        self.shape(
            id,
            transform(
                (a + b) * 0.5,
                Quat::from_rotation_arc(Vec3::Z, v.normalize()),
                vec3(width, width, v.length()),
            ),
            c,
            true,
        )
    }
    fn node(&mut self, n: &Node, m: Mat4) {
        let instances = self.instances.get(&node_key(n)).unwrap_or(self.identity);
        self.push(
            &self.shapes[n.mesh],
            instances,
            n.instances.len().max(1) as u32,
            m,
            n.tint,
            [0., n.unlit as u8 as f32, 0.],
        );
    }
    fn model(&mut self, model: &Model, axis: Mat4) {
        for n in model {
            self.node(n, axis * n.matrix)
        }
    }
    fn pose(&mut self, clip: &[Model], axis: Mat4, t: f32, idle: Option<(&Level, f32)>) {
        let phase = t * (clip.len() - 1) as f32;
        let a = &clip[phase as usize];
        let b = &clip[(phase.ceil() as usize).min(clip.len() - 1)];
        for (i, node) in a.iter().enumerate() {
            let mut m = animation::interpolate(node.matrix, b[i].matrix, phase.fract());
            if let Some((level, weight)) = idle {
                if (level.arm_starts[0]..level.leg_starts[1] + 5).contains(&i) {
                    continue;
                }
                m = animation::interpolate(level.hang[i].matrix, m, weight);
            }
            self.node(node, axis * m);
        }
    }
    fn player(&mut self, sim: &Sim, position: Vec3) {
        let p = &sim.player;
        let s = &sim.level;
        let axis = Mat4::from_rotation_translation(Quat::from_rotation_y(p.heading), position);
        match p.mode {
            Mode::Drive(i) => {
                let v = &sim.vehicles[i];
                self.model(
                    &s.fleet[i].driver,
                    Mat4::from_rotation_translation(v.rot, v.pos),
                )
            }
            Mode::Climb(_) => {
                let phase = 1. - (2. * p.climb_phase - 1.).abs();
                self.pose(&s.transfer, axis, phase, Some((s, p.climb_weight * 0.48)));
                sim.climb_limbs(axis, |node, m| self.node(node, m));
            }
            Mode::Vault(v) => self.pose(&s.climb, axis, v.t, None),
            Mode::Free => {
                let sample = sim.sample();
                sample.for_each_bone(sim, axis, |node, matrix| self.node(node, matrix));
            }
        }
    }
}
