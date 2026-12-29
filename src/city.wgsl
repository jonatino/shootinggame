struct LocalLight {
    position_range: vec4f,
    color_intensity: vec4f,
}
struct Scene {
    view: mat4x4f,
    sun: mat4x4f,
    camera: vec4f,
    options: vec4f,
    lights: array<LocalLight,5>,
}
struct Object {
    model: mat4x4f,
    tint: vec4f,
    flags: vec4f,
    extra: vec4f,
}
@group(0) @binding(0) var<uniform> scene: Scene;
@group(0) @binding(1) var<uniform> obj: Object;
@group(1) @binding(2) var shadows: texture_depth_2d;
@group(1) @binding(3) var comparison: sampler_comparison;

struct Vertex {
    @location(0) p: vec3f,
    @location(1) n: vec3f,
    @location(2) uv: vec2f,
    @location(3) rgb: vec3f,
    @location(4) x: vec4f,
    @location(5) y: vec4f,
    @location(6) z: vec4f,
    @location(7) w: vec4f,
    @location(8) color: vec3f,
}
struct Output {
    @builtin(position) position: vec4f,
    @location(0) world: vec3f,
    @location(1) normal: vec3f,
    @location(2) rgb: vec3f,
    @location(3) cell: vec3f,
}
@vertex fn vs_shadow(v: Vertex) -> @builtin(position) vec4f {
    return scene.sun * obj.model * mat4x4f(v.x,v.y,v.z,v.w) * vec4f(v.p,1.);
}
@vertex fn vs_main(v: Vertex) -> Output {
    let model = obj.model * mat4x4f(v.x,v.y,v.z,v.w);
    let world = model * vec4f(v.p,1.);
    var out: Output;
    out.position = scene.view * world;
    out.world = world.xyz;
    let m = mat3x3f(model[0].xyz,model[1].xyz,model[2].xyz);
    out.normal = normalize(m * (v.n / vec3f(dot(m[0],m[0]),dot(m[1],m[1]),dot(m[2],m[2]))));
    out.rgb = v.rgb * v.color * obj.tint.rgb;
    out.cell = v.p - v.n * 0.5;
    return out;
}
fn voxel_hash(p: vec3f) -> f32 {
    var h=fract(p*vec3f(0.1031,0.1030,0.0973));
    h+=vec3f(dot(h,h.yxz+33.33));
    return fract((h.x+h.y)*h.z);
}
fn shade(world:vec3f) -> f32 {
    let projected = scene.sun * vec4f(world,1.);
    let uv = projected.xy * vec2f(0.5,-0.5) + 0.5;
    if scene.options.x<0.5 || any(uv<vec2f(0.)) || any(uv>vec2f(1.)) || projected.z>1. || projected.z<0. {
        return 1.;
    }
    var sum=0.;
    for(var i=0; i<4; i++){
        let offset=(vec2f(f32(i&1),f32(i>>1))-0.5)*scene.options.y;
        sum+=textureSampleCompareLevel(shadows,comparison,uv+offset,projected.z-0.0004);
    }
    return sum*0.25;
}
fn glass_specular(n:vec3f,l:vec3f,v:vec3f) -> vec3f {
    let half_dir=normalize(l+v);
    let reflectance=vec3f(159.,180.,196.)/255.;
    let fresnel=mix(reflectance,vec3f(1.),pow(1.-clamp(dot(v,half_dir),0.,1.),5.));
    return fresnel * 11.5 * pow(max(0.,dot(n,half_dir)),90.);
}
@fragment fn fs_main(in: Output) -> @location(0) vec4f {
    let sky=vec3f(143.,184.,216.)/255.;
    var col=in.rgb;
    var alpha=obj.tint.a;
    var n=normalize(in.normal);
    let light=normalize(vec3f(40.,60.,25.));
    let eye=scene.camera.xyz-in.world;
    if obj.flags.x>0.5 {
        col*=0.86+0.26*voxel_hash(floor(in.cell+0.0005));
    }
    if obj.flags.y<0.5 {
        let glass=obj.flags.x>0.5 && alpha>0.3 && alpha<1.;
        if glass && dot(n,eye)<0. { n=-n; }
        let sun=vec3f(255.,242.,216.)*(1.15/255.)*shade(in.world)*max(0.,dot(n,light));
        let ambient=mix(vec3f(107.,91.,69.),vec3f(207.,232.,255.),0.5+0.5*n.y)*(0.85/255.);
        var diffuse=ambient+sun;
        var spec=vec3f(0.);
        if glass { spec=sun*glass_specular(n,light,normalize(eye)); }
        if obj.flags.x>=0. {
            for(var i=0; i<5; i++){
                let l=scene.lights[i];
                let delta=l.position_range.xyz-in.world;
                let d=length(delta);
                if d>=l.position_range.w || d<0.00001 { continue; }
                let dir=delta/d;
                let attenuation=1.-d/l.position_range.w;
                let direct=l.color_intensity.rgb*l.color_intensity.w*attenuation*attenuation*max(0.,dot(n,dir));
                diffuse+=direct;
                if glass { spec+=direct*glass_specular(n,dir,normalize(eye)); }
            }
        }
        col=col*diffuse+spec;
    }
    if obj.flags.z>0.5 {
        let r=length(in.cell.xy*2.);
        alpha*=1.-smoothstep(0.15,1.,r);
    }
    col=mix(col,sky,smoothstep(90.,260.,1./in.position.w));
    if scene.options.z>0.5 {
        col=mix(col,vec3f(0.86,0.06,0.04),scene.options.z*0.4*smoothstep(0.32,0.76,length(in.position.xy/scene.camera.ww-vec2f(scene.options.w,1.)*0.5)));
    }
    // Volta samples the color target in linear space.
    let linear=select(col/12.92,pow((max(col,vec3f(0.))+0.055)/1.055,vec3f(2.4)),col>vec3f(0.04045));
    return vec4f(linear,alpha);
}
