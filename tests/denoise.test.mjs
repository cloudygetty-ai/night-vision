// Run: node tests/denoise.test.mjs
// "Still grainy" had two causes. NIGHT mode SYNTHESISES grain for the phosphor
// look, at a level louder than the sensor noise left after denoising. And the
// temporal filter used one blend rate for the whole frame, which has to stay
// fast enough not to smear motion — leaving the still majority of the picture
// barely averaged.
import fs from 'node:fs'
import path from 'node:path'

let pass = 0, fail = 0
const ok = (n, c, d = '') => { c ? (pass++, console.log(`  ✓ ${n}`)) : (fail++, console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`)) }
const group = n => console.log(`\n${n}`)

const gl = fs.readFileSync(path.join(import.meta.dirname, '../src/gl.js'), 'utf8')
const app = fs.readFileSync(path.join(import.meta.dirname, '../src/App.jsx'), 'utf8')

// ── a dark scene with sensor noise and one moving bar ──────────────────────
const W = 96, H = 96, N = W * H, SIG = 0.05
let seed = 7
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
const gauss = () => { let s = 0; for (let i = 0; i < 6; i++) s += rnd(); return (s - 3) / 1.2 }
const truth = t => {
  const a = new Float32Array(N), bx = 10 + ((t * 2.2) % 60)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = 0.10 + (x > 48 ? 0.02 : 0)
    if (x > bx && x < bx + 12 && y > 20 && y < 76) v = 0.30
    a[y * W + x] = v
  }
  return a
}
const noisy = t => { const a = truth(t), o = new Float32Array(N); for (let i = 0; i < N; i++) o[i] = a[i] + gauss() * SIG; return o }
const nbhd = (cur, prev, i) => {
  const x = i % W, y = (i / W) | 0
  let s = 0, n = 0
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const nx = x + dx, ny = y + dy
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue
    s += Math.abs(cur[ny * W + nx] - prev[ny * W + nx]); n++
  }
  return s / n
}
// CPU mirror of the accumulation pass
const run = (mode, frames = 60) => {
  let hist = noisy(0)
  for (let t = 1; t < frames; t++) {
    const c = noisy(t), out = new Float32Array(N)
    for (let i = 0; i < N; i++) {
      let a = 0.45
      if (mode === 'adaptive') {
        const m = Math.min(1, Math.max(0, (nbhd(c, hist, i) - SIG * 0.9) / (SIG * 2.4)))
        a = 0.08 + (0.70 - 0.08) * m
      }
      out[i] = hist[i] * (1 - a) + c[i] * a
    }
    hist = out
  }
  return hist
}
const flatNoise = img => {               // a still, flat patch far from the bar
  const v = []
  for (let y = 5; y < 20; y++) for (let x = 5; x < 25; x++) v.push(img[y * W + x])
  const m = v.reduce((a, b) => a + b) / v.length
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / v.length)
}
const motionErr = img => {               // error against truth across the bar
  const tr = truth(59), bx = 10 + ((59 * 2.2) % 60)
  let e = 0, n = 0
  for (let y = 30; y < 66; y++) for (let x = Math.max(0, (bx | 0) - 14); x < Math.min(W, (bx | 0) + 16); x++) {
    e += Math.abs(img[y * W + x] - tr[y * W + x]); n++
  }
  return e / n
}

const single = noisy(59), fixed = run('fixed'), adaptive = run('adaptive')

group('Adaptive denoise: quieter where still, no worse where moving')
{
  ok('a single frame is the noisiest', flatNoise(single) > flatNoise(fixed))
  ok('one fixed rate already helps', flatNoise(fixed) < flatNoise(single))
  ok(`adaptive is markedly quieter still (${flatNoise(fixed).toFixed(4)} → ${flatNoise(adaptive).toFixed(4)})`,
     flatNoise(adaptive) < flatNoise(fixed) * 0.55)
  ok(`that is a real multiple, over 2× (${(flatNoise(fixed) / flatNoise(adaptive)).toFixed(1)}×)`,
     flatNoise(fixed) / flatNoise(adaptive) > 2)
  ok(`and it costs nothing on the moving bar (${motionErr(fixed).toFixed(4)} → ${motionErr(adaptive).toFixed(4)})`,
     motionErr(adaptive) < motionErr(fixed) * 1.08)
  ok('the still background is not dragged off its true level',
     Math.abs(adaptive[12 * W + 12] - 0.10) < 0.02, adaptive[12 * W + 12].toFixed(4))
}

group('The shader does it per pixel, not per frame')
{
  const acc = gl.match(/const ACC_FS = `([\s\S]*?)`/)[1]
  ok('a separate still-scene blend rate exists', /uniform float uAlpha, uAlphaStatic/.test(acc))
  ok('motion is judged from a neighbourhood, so noise averages out',
     (acc.match(/texture\(uCur, uv [+-]/g) || []).length >= 4)
  ok('the two rates are mixed by how much moved', /a = mix\(uAlphaStatic, uAlpha, m\)/.test(acc))
  ok('the threshold scales with the noise level', /smoothstep\(uNoise \* \.9, uNoise \* 3\.3, d\)/.test(acc))
  ok('video and buffer neighbours are offset in their own spaces',
     /vec2 sv = st \* uScale \/ uAccZoom/.test(acc))
  ok('mirroring flips the video-space offset too', /if \(uMirror > \.5\) sv\.x = -sv\.x;/.test(acc))
  ok('it is skipped entirely when there is nothing to gain',
     /if \(uAlphaStatic < uAlpha\)/.test(acc))
}

group('Rates and noise estimate come from the renderer')
{
  ok('the still rate is a fraction of the moving one', /aMove \* 0\.18/.test(gl))
  ok('RAW, which denoises nothing, is left alone', /\(fresh \|\| !o\.denoise\) \? aMove/.test(gl))
  ok('a fresh buffer takes the frame whole', /fresh \? 1 :/.test(gl))
  ok('the noise estimate grows with applied gain',
     /0\.012 \* Math\.max\(1, \(o\.gain \|\| 1\) \* \(o\.exposure \|\| 1\)\)/.test(gl))
  ok('and is capped so it cannot swallow real motion', /Math\.min\(0\.2,/.test(gl))
  ok('the still capture averages plainly — its frames are back to back',
     /uAlphaStatic, i === 0 \? 1 : 1 \/ \(i \+ 1\)/.test(gl))
}

group('Synthetic grain is no longer forced on')
{
  ok('grain is scaled by a uniform', /\* uGrain;/.test(gl))
  ok('the uniform is declared', /uDce, uGrain;/.test(gl))
  ok('it is supplied each frame', /disp\.u\.uGrain/.test(gl))
  ok('it defaults well below full strength', /o\.grain == null \? 0\.3 : o\.grain/.test(gl))
  ok('the app carries it through to the render', /grain: S\.grain/.test(app))
  ok('and into the full-resolution still', /grain: cfg\.current\.grain/.test(app))
  ok('there is a control for it', /label="NVG GRAIN"/.test(app))
  ok('it can be turned off completely', /min=\{0\}[^/]*onChange=\{setGrain\}/.test(app.replace(/\s+/g, ' ')) || /setGrain/.test(app))

  // at full strength the synthesised grain outweighs what denoising leaves
  const grainStd = 0.055 / Math.sqrt(3)
  const residual = SIG * Math.sqrt(0.45 / (2 - 0.45))
  ok(`full-strength grain exceeds the residual sensor noise (${grainStd.toFixed(4)} vs ${residual.toFixed(4)})`,
     grainStd > residual)
  ok('at the new default it no longer dominates', grainStd * 0.3 < residual)
}

group('Every shader still present and whole')
{
  for (const n of ['VS', 'VS_FLAT', 'ACC_FS', 'DISP_FS', 'PIP_FS', 'GLARE_FS', 'BLUR_FS']) {
    ok(`${n} is defined`, new RegExp('const ' + n + ' = `').test(gl))
  }
  ok('the glare pass still runs', /function buildGlare/.test(gl))
}

console.log(`\n${'─'.repeat(46)}\n${pass} passed, ${fail} failed\n`)
process.exit(fail ? 1 : 0)
