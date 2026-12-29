use crate::*;
use game::*;
use level::*;
use meshing::Mesh;
use rustc_hash::FxHashMap;
use volta::glam::camera::rh::{proj::directx, view};
use volta::{
    Color, RenderContext,
    mesh::{self, wgpu as w},
    render_context::RenderTargetHandle,
    texture::TextureRegion,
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
struct GeometryBuffers {
    vertices: w::Buffer,
    indices: w::Buffer,
    count: u32,
}
impl GeometryBuffers {
    fn new(device: &w::Device, m: &Mesh) -> Self {
        Self {
            vertices: buffer(device, &m.vertices, w::BufferUsages::VERTEX),
            indices: buffer(device, &m.indices, w::BufferUsages::INDEX),
            count: m.indices.len() as u32,
        }
    }
}
fn instance(matrix: Mat4, color: Vec3) -> [f32; 19] {
    let mut data = [0.; 19];
    data[..16].copy_from_slice(&matrix.to_cols_array());
    data[16..].copy_from_slice(&color.to_array());
    data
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
    chunks: FxHashMap<IVec3, [Option<GeometryBuffers>; 2]>,
}
pub struct Renderer {
    output: RenderTargetHandle,
    depth: w::TextureView,
    size: (u32, u32),
    quality: u8,
    pass: mesh::MeshPass,
    material: w::BindGroup,
    shapes: Vec<GeometryBuffers>,
    identity: w::Buffer,
    instances: FxHashMap<usize, w::Buffer>,
    surfaces: FxHashMap<usize, Surface>,
    effects: Vec<w::Buffer>,
    belt_phase: FxHashMap<usize, [f32; 2]>,
}
const SHADOW: [u32; 3] = [2048, 1024, 1];
fn node_key(node: &Node) -> usize {
    std::ptr::from_ref(node).addr()
}
fn transform(pos: Vec3, q: Quat, size: Vec3) -> Mat4 {
    Mat4::from_scale_rotation_translation(size, q, pos)
}
impl Renderer {
    pub fn new(rc: &mut dyn RenderContext, level: &Level, quality: u8) -> Self {
        let output = rc.create_smooth_render_target(1, 1);
        let gpu = rc.gpu_target(&output).expect("Volta mesh device");
        let device = gpu.device;
        let pass = mesh::MeshPass::new(
            device,
            gpu.surface.texture().format(),
            include_str!("city.wgsl"),
            56 * 4,
            SHADOW[quality as usize],
        );
        let material = pass.material(&mesh::attachment(
            device,
            1,
            1,
            w::TextureFormat::Rgba8Unorm,
        ));
        let depth = mesh::attachment(device, 1, 1, w::TextureFormat::Depth24Plus);
        let shapes = level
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
                GeometryBuffers::new(device, &m)
            })
            .collect();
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
        Self {
            output,
            depth,
            size: (1, 1),
            quality,
            pass,
            material,
            shapes,
            identity,
            instances,
            surfaces: Default::default(),
            effects,
            belt_phase: Default::default(),
        }
    }
    fn sync(&mut self, sim: &mut Sim) {
        self.surfaces.retain(|id, _| sim.world.find(*id).is_some());
        for b in &mut sim.world.bodies {
            let entry = self.surfaces.entry(b.grid.id).or_insert_with(|| {
                let n = (b.grid.size + 15) / 16;
                for x in 0..n.x {
                    for y in 0..n.y {
                        for z in 0..n.z {
                            b.dirty.insert(ivec3(x, y, z));
                        }
                    }
                }
                Surface {
                    chunks: Default::default(),
                }
            });
            let dirty = std::mem::take(&mut b.dirty);
            for key in dirty {
                let pair = meshing::chunk(b, &sim.world.palette, key).map(|m| {
                    (!m.indices.is_empty()).then(|| GeometryBuffers::new(&self.pass.device, &m))
                });
                if pair.iter().all(Option::is_none) {
                    entry.chunks.remove(&key);
                } else {
                    entry.chunks.insert(key, pair);
                }
            }
        }
    }
    pub fn draw(&mut self, rc: &mut dyn RenderContext, sim: &mut Sim) {
        let (width, height) = rc.screen_size();
        let dpi = rc.dpi_scale();
        let scale = match self.quality {
            0 => dpi.min(2.),
            1 => dpi.min(1.5),
            _ => dpi.min(1.) * 0.8,
        };
        let (w, h) = (
            (width * scale).round().max(1.) as u32,
            (height * scale).round().max(1.) as u32,
        );
        if self.size != (w, h) {
            self.size = (w, h);
            rc.resize_smooth_render_target(&mut self.output, w, h);
            self.depth = mesh::attachment(&self.pass.device, w, h, w::TextureFormat::Depth24Plus);
        }
        self.sync(sim);
        let gpu = rc.gpu_target(&self.output).unwrap();
        for (v, spec) in sim.vehicles.iter().zip(&mut sim.level.fleet) {
            let Some(track) = &spec.track else { continue };
            let Some(node) = spec.model.iter_mut().find(|n| n.joint == "track") else {
                continue;
            };
            let key = node_key(node);
            if self.belt_phase.get(&key) == Some(&v.tracks) {
                continue;
            }
            update_track(track, v.tracks, &mut node.instances);
            gpu.queue.write_buffer(
                &self.instances[&key],
                0,
                bytemuck::cast_slice(&node.instances),
            );
            self.belt_phase.insert(key, v.tracks);
        }
        let s = &sim.level;
        let cam = &sim.camera;
        let eye = cam.pos;
        let aspect = w as f32 / h as f32;
        let view = directx::perspective(cam.fov.to_radians(), aspect, 0.1, 500.)
            * view::look_to_mat4(eye, cam.dir, Vec3::Y);
        let sun = directx::orthographic(-80., 80., -80., 80., 0.5, 220.)
            * view::look_at_mat4(vec3(40., 60., 25.), Vec3::ZERO, Vec3::Y);
        let mut frame = [0.; 56];
        frame[..16].copy_from_slice(&view.to_cols_array());
        frame[16..32].copy_from_slice(&sun.to_cols_array());
        let hurt = (sim.player.hurt * 3.).max(if sim.player.hp <= 25. {
            0.75 + 0.2 * (sim.time * 7.).sin()
        } else {
            0.
        });
        frame[32..40].copy_from_slice(&[
            eye.x,
            eye.y,
            eye.z,
            h as f32,
            (self.quality < 2) as u8 as f32,
            1. / SHADOW[self.quality as usize] as f32,
            hurt,
            aspect,
        ]);
        let mut lights = 0;
        for p in sim
            .world
            .particles
            .iter()
            .rev()
            .filter(|p| p.kind == Kind::Light)
            .take(4)
        {
            frame[40 + lights * 4..44 + lights * 4]
                .copy_from_slice(&p.pos.extend(p.size * (1. - p.age / p.life)).to_array());
            lights += 1;
        }
        for f in sim.world.fires.iter().take(4 - lights) {
            if let Some(i) = sim.world.find(f.id) {
                let p = sim.world.bodies[i].pos(f.cell);
                frame[40 + lights * 4..44 + lights * 4]
                    .copy_from_slice(&p.extend(2. + (sim.time * 23.).sin()).to_array());
                lights += 1;
            }
        }
        let mut draws = vec![];
        let mut scene = Scene {
            shapes: &self.shapes,
            material: &self.material,
            identity: &self.identity,
            instances: &self.instances,
            draws: &mut draws,
            shadows: self.quality < 2,
        };
        scene.shape(
            s.ball,
            transform(eye, Quat::IDENTITY, Vec3::splat(800.)),
            vec3(143., 184., 216.).extend(255.) / 255.,
            true,
        );
        scene.shape(
            s.plane,
            transform(
                Vec3::ZERO,
                Quat::from_rotation_x(-std::f32::consts::FRAC_PI_2),
                Vec3::splat(260.),
            ),
            vec3(111., 143., 79.).extend(255.) / 255.,
            false,
        );
        for b in &sim.world.bodies {
            let alpha = if b.sleeping || b.grid.fixed {
                1.
            } else {
                ((sim.ticks % 2) as f32 + sim.alpha) * 0.5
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
                            Vec3::ONE.extend(if cam.faded.contains(&b.grid.id) {
                                0.18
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
            let p = &s.actors[l.actor].parts[l.part];
            scene.model(
                &p.model,
                Mat4::from_rotation_translation(l.rot, l.pos - l.rot * p.center),
            );
        }
        for &(p, t) in &sim.combat.packs {
            if t <= 0. {
                scene.model(
                    &s.pack,
                    Mat4::from_rotation_translation(
                        Quat::from_rotation_y(sim.time * 1.2),
                        p + Vec3::Y * 0.5,
                    ),
                )
            }
        }
        scene.player(sim);
        for c in &sim.combat.charges {
            let q = Quat::from_rotation_arc(Vec3::Z, c.out.normalize_or_zero());
            scene.shape(
                s.cube,
                transform(c.pos, q, vec3(0.26, 0.16, 0.08)),
                vec3(0.21, 0.25, 0.16).extend(1.),
                false,
            );
            if (sim.time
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
                    transform(c.pos + q * vec3(0.07, 0.03, 0.05), q, Vec3::splat(0.035)),
                    vec3(1., 0.05, 0.02).extend(1.),
                    true,
                )
            }
        }
        for l in &sim.combat.lines {
            scene.line(
                s.cube,
                l.a,
                l.b,
                l.thick,
                vec3(1., 0.94, 0.4).extend(l.life / 0.45),
            )
        }
        for p in &sim.combat.shots {
            let dir = p.vel.normalize_or_zero();
            if p.rocket {
                scene.shape(
                    s.cube,
                    transform(
                        p.pos,
                        Quat::from_rotation_arc(Vec3::Z, dir),
                        vec3(0.12, 0.12, 0.7),
                    ),
                    vec3(0.29, 0.36, 0.17).extend(1.),
                    false,
                )
            } else {
                scene.line(
                    s.cube,
                    p.pos - dir * 0.48,
                    p.pos,
                    0.025,
                    vec3(1., 0.42, 0.2).extend(1.),
                )
            }
        }
        let facing = Quat::from_rotation_arc(Vec3::Z, -cam.dir);
        let mut batches: [Vec<[f32; 19]>; 5] = Default::default();
        for p in &sim.world.particles {
            let t = p.age / p.life;
            let (i, q, scale) = match p.kind {
                Kind::Chip => (
                    0,
                    Quat::from_rotation_x(p.age * 4.) * Quat::from_rotation_z(p.age * 3.),
                    (1. - t) * 3.,
                ),
                Kind::Flame | Kind::Spark => (1, facing, 1. - t),
                Kind::Smoke => (2, facing, (1. + t * 2.) * (1. - t)),
                Kind::Dust => (3, facing, 1. - t),
                Kind::Scorch => (
                    4,
                    Quat::from_rotation_x(-std::f32::consts::FRAC_PI_2),
                    1. - t,
                ),
                Kind::Light => continue,
            };
            let size = p.size * if i == 0 { scale.min(1.) } else { scale };
            batches[i].push(instance(transform(p.pos, q, Vec3::splat(size)), p.color));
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
                Vec3::ONE.extend([1., 0.85, 0.26, 0.36, 0.68][i]),
                [0., (i != 0) as u8 as f32, (i != 0) as u8 as f32],
            );
        }
        draws.sort_by_key(|d| d.transparent);
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        self.pass.render(
            gpu.queue,
            &mut encoder,
            gpu.surface.view(),
            &self.depth,
            &frame,
            &draws,
        );
        gpu.queue.submit([encoder.finish()]);
        TextureRegion::from_handle(self.output.texture).draw_wh(
            0.,
            0.,
            width,
            height,
            Color::from_hex(0xffffff),
            rc,
        );
    }
}
struct Scene<'a, 'b> {
    shapes: &'a [GeometryBuffers],
    identity: &'a w::Buffer,
    instances: &'a FxHashMap<usize, w::Buffer>,
    material: &'a w::BindGroup,
    draws: &'b mut Vec<mesh::Draw<'a>>,
    shadows: bool,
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
            casts_shadow: self.shadows && flags[1] == 0. && tint.w >= 1.,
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
    fn player(&mut self, sim: &Sim) {
        let p = &sim.player;
        let s = &sim.level;
        let axis = Mat4::from_rotation_translation(Quat::from_rotation_y(p.heading), sim.presented);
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
