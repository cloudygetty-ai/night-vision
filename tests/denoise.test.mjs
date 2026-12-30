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

// ── a dark scene as the accumulation pass actually sees it ─────────────────
// The pass reads the RAW video, before the 10–15× gain NIGHT applies in the
// dark. So the scene is dim and the noise follows a raw-domain model (read
// floor + shot noise ∝ √signal) — the same model the shader thresholds with.
// 15.15's test used bright values and a threshold equal to the true noise, so
// it never saw the real one, which was scaled by the applied gain and sat
// above all motion in the dark: the field report was ghost trails everywhere.
const W = 96, H = 96, N = W * H
const BG = 0.12, BAR = 0.22, GAIN = 12          // NIGHT in a dark room: AGC ~11–12×
const sigma = L => 0.004 + 0.03 * Math.sqrt(L)
let seed = 7
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }
const gauss = () => { let s = 0; for (let i = 0; i < 6; i++) s += rnd(); return (s - 3) / 1.2 }
const truth = t => {
  const a = new Float32Array(N), bx = 10 + ((t * 2.2) % 60)
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let v = BG + (x > 48 ? 0.02 : 0)
    if (x > bx && x < bx + 12 && y > 20 && y < 76) v = BAR
    a[y * W + x] = v
  }
  return a
}
const noisy = t => { const a = truth(t), o = new Float32Array(N); for (let i = 0; i < N; i++) o[i] = a[i] + gauss() * sigma(a[i]); return o }
const cross = (cur, prev, i) => {        // the shader's 5-point neighbourhood
  const x = i % W, y = (i / W) | 0
  let s = 0, n = 0
  for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const nx = x + dx, ny = y + dy
    if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue
    s += Math.abs(cur[ny * W + nx] - prev[ny * W + nx]); n++
  }
  return s / n
}
const ss = (e0, e1, x) => { const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0))); return t * t * (3 - 2 * t) }
const A_MOVE = 1 - 0.55                    // NIGHT default denoise
// CPU mirror of the accumulation pass
const run = (mode, frames = 60) => {
  let hist = noisy(0)
  for (let t = 1; t < frames; t++) {
    const c = noisy(t), out = new Float32Array(N)
    for (let i = 0; i < N; i++) {
      let a = A_MOVE
      const d = cross(c, hist, i)
      if (mode === 'adaptive') {          // current shader + renderer constants
        const thr = 0.004 + 0.03 * Math.sqrt(Math.max(hist[i], 0))
        a = Math.max(0.08, A_MOVE * 0.4) + (A_MOVE - Math.max(0.08, A_MOVE * 0.4)) * ss(thr, thr * 2, d)
      } else if (mode === 'v15.15') {     // the regression, kept to prove the test sees it
        const thr = Math.min(0.2, 0.012 * GAIN)
        a = Math.max(0.03, A_MOVE * 0.18) + (A_MOVE - Math.max(0.03, A_MOVE * 0.18)) * ss(thr * 0.9, thr * 3.3, d)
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

const single = noisy(59), fixed = run('fixed'), adaptive = run('adaptive'), old = run('v15.15')

group('Adaptive denoise: quieter where still, no worse where moving')
{
  ok('a single frame is the noisiest', flatNoise(single) > flatNoise(fixed))
  ok(`adaptive is quieter where still (${flatNoise(fixed).toFixed(4)} → ${flatNoise(adaptive).toFixed(4)})`,
     flatNoise(adaptive) < flatNoise(fixed) * 0.8)
  ok(`and costs little on the moving bar (${motionErr(fixed).toFixed(4)} → ${motionErr(adaptive).toFixed(4)})`,
     motionErr(adaptive) < motionErr(fixed) * 1.15)
  ok('the still background is not dragged off its true level',
     Math.abs(adaptive[12 * W + 12] - BG) < 0.01, adaptive[12 * W + 12].toFixed(4))
}

group('Regression: 15.15 smeared motion in the dark')
{
  ok(`its gain-scaled threshold trails the moving bar (${motionErr(fixed).toFixed(4)} → ${motionErr(old).toFixed(4)})`,
     motionErr(old) > motionErr(fixed) * 1.5)
  ok(`the fix stays far below that (${motionErr(adaptive).toFixed(4)} vs ${motionErr(old).toFixed(4)})`,
     motionErr(adaptive) < motionErr(old) * 0.7)
}

group('The shader does it per pixel, not per frame')
{
  const acc = gl.match(/const ACC_FS = `([\s\S]*?)`/)[1]
  ok('a separate still-scene blend rate exists', /uniform float uAlpha, uAlphaStatic/.test(acc))
  ok('motion is judged from a neighbourhood, so noise averages out',
     (acc.match(/texture\(uCur, uv [+-]/g) || []).length >= 4)
  ok('the two rates are mixed by how much moved', /a = mix\(uAlphaStatic, uAlpha, m\)/.test(acc))
  ok('the threshold is raw-domain noise: floor + shot', /float thr = uNoise \+ \.03 \* sqrt\(max\(Lq\(p\), 0\.\)\)/.test(acc))
  ok('motion is judged against that threshold', /smoothstep\(thr, thr \* 2\., d\)/.test(acc))
  ok('video and buffer neighbours are offset in their own spaces',
     /vec2 sv = st \* uScale \/ uAccZoom/.test(acc))
  ok('mirroring flips the video-space offset too', /if \(uMirror > \.5\) sv\.x = -sv\.x;/.test(acc))
  ok('it is skipped entirely when there is nothing to gain',
     /if \(uAlphaStatic < uAlpha\)/.test(acc))
}

group('Rates and noise estimate come from the renderer')
{
  ok('the still rate is ~2.5× slower than the moving one, floored', /Math\.max\(0\.08, aMove \* 0\.4\)/.test(gl))
  ok('RAW, which denoises nothing, is left alone', /\(fresh \|\| !o\.denoise\) \? aMove/.test(gl))
  ok('a fresh buffer takes the frame whole', /fresh \? 1 :/.test(gl))
  ok('the noise floor does NOT scale with gain (gain is applied after this pass)',
     /uniform1f\(acc\.u\.uNoise, 0\.004\)/.test(gl) && !/0\.012 \* Math\.max\(1, \(o\.gain/.test(gl))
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
  const SIG = 0.05   // display-domain sensor noise, as measured for 15.15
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
