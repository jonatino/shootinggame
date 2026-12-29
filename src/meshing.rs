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
                        for (k, (a, d)) in
                            [(-1, -1), (1, -1), (1, 1), (-1, 1)].into_iter().enumerate()
                        {
                            let s = b.get(other + du * a) != 0;
                            let t = b.get(other + dv * d) != 0;
                            ao[k] = if s && t {
                                3
                            } else {
                                s as u8 + t as u8 + u8::from(b.get(other + du * a + dv * d) != 0)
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
                        let color = rgb(material) * (1. - face.tint as f32 / 255.);
                        let i = (mesh.vertices.len() / 11) as u32;
                        let p = root + du * x as i32 + dv * y as i32 + n.max(IVec3::ZERO);
                        let a = du * width as i32;
                        let d = dv * height as i32;
                        for (k, corner) in [p, p + a, p + a + d, p + d].into_iter().enumerate() {
                            mesh.vertex(
                                corner.as_vec3(),
                                n.as_vec3(),
                                color * (1. - face.ao[k] as f32 * 0.13),
                            )
                        }
                        let tri = if sign > 0 {
                            [0, 1, 2, 0, 2, 3]
                        } else {
                            [0, 2, 1, 0, 3, 2]
                        };
                        mesh.indices.extend(tri.map(|j| i + j));
                    }
                }
            }
        }
    }
    meshes
}
