// The city uses the original display-space palette and blends glass, smoke,
// and fading walls in that space. Convert once when Volta draws the result.
@group(0) @binding(0) var scene: texture_2d<f32>;
@group(0) @binding(1) var linear_filter: sampler;
@group(1) @binding(0) var<uniform> view: mat4x4f;

struct Output {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
    @location(1) tint: vec4f,
}
@vertex fn vs_main(@location(0) p: vec2f, @location(1) color: vec4f, @location(2) uv: vec2f,
                   @location(3) axes: vec4f, @location(4) origin: vec3f, @location(5) tint: vec4f,
                   @location(6) region: vec4f) -> Output {
    let world=origin.xy+mat2x2f(axes.xy,axes.zw)*p;
    return Output(view*vec4f(world,-origin.z,1.), mix(region.xy,region.zw,uv), color*tint);
}
@fragment
fn fs_main(input: Output) -> @location(0) vec4<f32> {
    let pixel=textureSample(scene,linear_filter,input.uv);
    let rgb=pixel.rgb;
    let linear=select(rgb/12.92,pow((rgb+0.055)/1.055,vec3f(2.4)),rgb>vec3f(0.04045));
    return vec4f(linear,pixel.a)*input.tint;
}
