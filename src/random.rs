//! Mulberry32, the generator in the original deterministic game harness.
//! Weapon roll, effects, debris and actor decisions consume one stream.
pub struct Random {
    state: u32,
}
impl Random {
    pub fn new(seed: u64) -> Self {
        Self { state: seed as u32 }
    }
    pub fn unit(&mut self) -> f32 {
        self.state = self.state.wrapping_add(0x6d2b79f5);
        let mut x = self.state;
        x = (x ^ (x >> 15)).wrapping_mul(x | 1);
        x ^= x.wrapping_add((x ^ (x >> 7)).wrapping_mul(x | 61));
        ((x ^ (x >> 14)) as f64 / 4294967296.) as f32
    }
    pub fn range(&mut self, lo: f32, hi: f32) -> f32 {
        lo + (hi - lo) * self.unit()
    }
    pub fn chance(&mut self, prob: f32) -> bool {
        self.unit() < prob
    }
    pub fn index(&mut self, n: usize) -> usize {
        ((self.unit() * n as f32) as usize).min(n - 1)
    }
}
