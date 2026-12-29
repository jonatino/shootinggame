// Bake the existing Web Audio envelopes as short Vorbis effects for Volta.
const fs=require('node:fs');
const {execFileSync}=require('node:child_process');
const vm=require('node:vm');
const rate=44100;
const source=fs.readFileSync('js/core.js','utf8');
const specs=source.slice(source.indexOf('    pistol(){'),source.indexOf('\n  };\n})();'));
const folder='assets/sfx';
fs.mkdirSync(folder,{recursive:true});
let seed=0x6d2b79f5, samples;
function synth(delay,attack,dur,peak,wave){
  const start=Math.round(rate*(delay||0));
  for(let i=0;i<rate*(attack+dur);i++){
    const t=i/rate;
    const env=t<attack?t/attack:1-(t-attack)/dur;
    const value=0.0001*Math.pow(peak/0.0001,env)*0.5*wave(t);
    samples[start+i]=(samples[start+i]||0)+value;
  }
}
function osc(type,a,b,dur,peak,delay,attack=0.004){
  let phase=0;
  synth(delay,attack,dur,peak,t=>{
    phase=(phase+a*Math.pow(b/a,Math.min(t/dur,1))/rate)%1;
    if(type==='sine')return Math.sin(phase*Math.PI*2);
    if(type==='triangle')return 1-4*Math.abs(phase-0.5);
    if(type==='square')return phase<0.5?1:-1;
    return phase*2-1;
  });
}
function noise(dur,peak,a,b,delay){
  let l=0;
  synth(delay,0.004,dur,peak,t=>{
    seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;
    const white=((seed>>>0)/2147483648-1)*(1-t/dur);
    l+=(white-l)*(1-Math.exp(-2*Math.PI*a*Math.pow(b/a,t/dur)/rate));
    return l;
  });
}
const sounds=vm.runInNewContext('({'+specs+'})',{osc,noise});
for(const [name,play] of Object.entries(sounds)){
  if(name==='reload')continue; // All weapons have unlimited ammo.
  samples=[];play(0.85);
  const pcm=Float32Array.from(samples,v=>v||0);
  execFileSync('ffmpeg',['-loglevel','error','-y','-f','f32le','-ar',String(rate),'-ac','1','-i','-',
    '-c:a','libvorbis','-q:a','5','-fflags','+bitexact',folder+'/'+name+'.ogg'],{input:Buffer.from(pcm.buffer)});
}
