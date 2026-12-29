//! Greedy surface extraction. Face keys include material, scorch and
//! ambient occlusion at all four corners. Glass gets a separate depth pass.
use crate::*;
use voxel::*;
#[derive(Default)]
pub struct Mesh {
    pub vertices: Vec<f32>,
    pub indices: Vec<u32>,
}
impl Mesh {
    pub fn vertex(&mut self, p: Vec3, n: Vec3, color: Vec3) {
        self.vertices.extend_from_slice(&[
            p.x, p.y, p.z, n.x, n.y, n.z, 0., 0., color.x, color.y, color.z,
        ])
    }
}
#[derive(Clone, Copy, Default, PartialEq)]
struct Face {
    color: u8,
    tint: u8,
    ao: [u8; 4],
}
pub fn chunk(b: &Body, pal: &Palette, chunk: IVec3) -> [Mesh; 2] {
    let mut meshes = [Mesh::default(), Mesh::default()];
    let base = chunk * 16;
    let size = (b.grid.size - base).min(IVec3::splat(16));
    for axis in 0..3 {
        let u = (axis + 1) % 3;
        let v = (axis + 2) % 3;
        let du = IVec3::AXES[u];
        let dv = IVec3::AXES[v];
        for sign in [-1, 1] {
            let n = IVec3::AXES[axis] * sign;
            for slice in 0..size[axis] {
                let mut mask = [Face::default(); 256];
                let mut root = base;
                root[axis] += slice;
                for y in 0..size[v] {
                    for x in 0..size[u] {
                        let cell = root + du * x + dv * y;
                        let i = b.index(cell).unwrap();
                        let c = b.grid.cells[i];
                        if c == 0 {
                            continue;
                        }
                        let other = cell + n;
                        let neighbor = b.get(other);
                        if neighbor != 0
                            && (pal[neighbor as usize][0] != 1 || pal[c as usize][0] == 1)
                        {
                            continue;
                        }
                        let mut ao = [0; 4];
                        let opaque = |at| {
                            let v = b.get(at);
                            v != 0 && pal[v as usize][0] != 1
                        };
                        for (k, (a, d)) in
                            [(-1, -1), (1, -1), (1, 1), (-1, 1)].into_iter().enumerate()
                        {
                            let s = opaque(other + du * a);
                            let t = opaque(other + dv * d);
                            ao[k] = if s && t {
                                3
                            } else {
                                s as u8 + t as u8 + u8::from(opaque(other + du * a + dv * d))
                            };
                        }
                        mask[(y * 16 + x) as usize] = Face {
                            color: c,
                            tint: b.tint[i],
                            ao,
                        };
                    }
                }
                for y in 0..size[v] as usize {
                    for x in 0..size[u] as usize {
                        let start = y * 16 + x;
                        let face = mask[start];
                        if face.color == 0 {
                            continue;
                        }
                        let mut width = 1;
                        let mut height = 1;
                        while x + width < size[u] as usize && mask[start + width] == face {
                            width += 1
                        }
                        while y + height < size[v] as usize
                            && (0..width).all(|i| mask[start + height * 16 + i] == face)
                        {
                            height += 1
                        }
                        for j in 0..height {
                            mask[start + j * 16..start + j * 16 + width].fill(Face::default())
                        }
                        let material = pal[face.color as usize];
                        let mesh = &mut meshes[usize::from(material[0] == 1)];
                        let color = rgb(material) * (255. - 0.86 * face.tint as f32);
                        let i = (mesh.vertices.len() / 11) as u32;
                        let p = root + du * x as i32 + dv * y as i32 + n.max(IVec3::ZERO);
                        let a = du * width as i32;
                        let d = dv * height as i32;
                        for (k, corner) in [p, p + a, p + a + d, p + d].into_iter().enumerate() {
                            mesh.vertex(
                                corner.as_vec3(),
                                n.as_vec3(),
                                (color * [1., 0.83, 0.66, 0.47][face.ao[k] as usize]).floor()
                                    / 255.,
                            )
                        }
                        let tri = if sign > 0 {
                            [0, 1, 2, 0, 2, 3]
                        } else {
                            [0, 2, 1, 0, 3, 2]
                        };
                        // Joining the more occluded pair avoids a bright seam
                        // through an inside corner, for either face winding.
                        let [a, b, c, d] = face.ao;
                        let flip = u32::from(a + c < b + d);
                        mesh.indices.extend(tri.map(|j| i + (j + flip) % 4));
                    }
                }
            }
        }
    }
    meshes
}

/// Unit diameter and length along +Z. Rockets taper to a point and the
/// six-sided tracer keeps a constant width along the whole segment.
pub fn projectile(sides: u32, cone: bool) -> Mesh {
    let mut mesh = Mesh::default();
    let ring = |i: u32| {
        let (sin, cos) = (i as f32 * std::f32::consts::TAU / sides as f32).sin_cos();
        vec3(cos, sin, 0.) * 0.5
    };
    let end = Vec3::Z * 0.5;
    let mut triangle = |a: Vec3, b: Vec3, c: Vec3| {
        let normal = (b - a).cross(c - a).normalize();
        for p in [a, b, c] {
            mesh.indices.push(mesh.indices.len() as u32);
            mesh.vertex(p, normal, Vec3::ONE);
        }
    };
    for i in 0..sides {
        let (a, b) = (ring(i), ring(i + 1));
        triangle(-end, b - end, a - end);
        if cone {
            triangle(a - end, b - end, end);
        } else {
            triangle(a - end, b - end, b + end);
            triangle(a - end, b + end, a + end);
            triangle(end, a + end, b + end);
        }
    }
    mesh
}
