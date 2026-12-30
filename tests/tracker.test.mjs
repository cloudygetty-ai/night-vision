// Run: node tests/tracker.test.mjs
import fs from 'node:fs'
import path from 'node:path'
import { createTracker, followCamera, FOLLOW } from '../src/tracker.js'
import { videoToScreen, reproject } from '../src/gl.js'
import { analyzeMotion, sameFrame, MOTION_W as W, MOTION_H as H } from '../src/engine.js'

let pass = 0, fail = 0
const ok = (n, c, d = '') => { c ? (pass++, console.log(`  ✓ ${n}`)) : (fail++, console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`)) }
const group = n => console.log(`\n${n}`)
const near = (a, b, e = 1e-6) => Math.abs(a - b) < e
const B = (cx, cy, w = 0.1, h = 0.2, score = 100) => ({ x: cx - w / 2, y: cy - h / 2, w, h, score })

group('Locking on')
{
  const t = createTracker()
  ok('starts searching', t.update([], 0).state === 'search')
  ok('one sighting is not enough (a blip)', t.update([B(0.3, 0.5)], 100).state === 'search')
  ok('two are not enough either', t.update([B(0.31, 0.5)], 200).state === 'search')
  const r = t.update([B(0.31, 0.5)], 300)
  ok('three agreeing sightings lock', r.state === 'locked' && Math.abs(r.cx - 0.31) < 0.01)
  ok('not steady (no zoom) the moment it locks', !r.steady)
  const w = createTracker()
  for (let i = 0; i < 5; i++) w.update([B(0.5, 0.5, 0.1, 0.2, 10)], i * 100)
  ok('a faint box (few changed pixels) never starts a lock', w.state === 'search')
  const u = createTracker()
  u.update([B(0.2, 0.5)], 0); const r2 = u.update([B(0.8, 0.5)], 100)
  ok('two sightings far apart do not lock', r2.state === 'search')
}

group('Following a moving target')
{
  const t = createTracker()
  let r
  for (let i = 0; i < 20; i++) r = t.update([B(0.2 + i * 0.02, 0.5)], i * 100)   // 0.2 frame/s rightward
  ok('stays locked across the move', r.state === 'locked')
  ok('position follows it', Math.abs(r.cx - 0.58) < 0.03, r.cx.toFixed(3))
  ok('learns its velocity (≈0.2/s)', Math.abs(r.vx - 0.2) < 0.06, r.vx.toFixed(3))
}

group('Not distracted by a second mover')
{
  const t = createTracker()
  for (let i = 0; i < 8; i++) t.update([B(0.3 + i * 0.01, 0.5)], i * 100)
  // a bigger, stronger mover appears across the frame, listed first
  const r = t.update([B(0.85, 0.3, 0.2, 0.4, 900), B(0.38, 0.5)], 800)
  ok('keeps the target it was on', r.state === 'locked' && Math.abs(r.cx - 0.38) < 0.03, r.cx.toFixed(3))
  let r2
  for (let i = 0; i < 4; i++) r2 = t.update([B(0.85, 0.3, 0.2, 0.4, 900)], 900 + i * 100)
  ok('the other mover alone does not steal the lock', r2.state === 'hold' && r2.cx < 0.5, `${r2.state} ${r2.cx.toFixed(3)}`)
}

group('Holding through a stop or occlusion')
{
  const t = createTracker()
  for (let i = 0; i < 10; i++) t.update([B(0.4 + i * 0.01, 0.5)], i * 100)
  let r
  for (let i = 0; i < 10; i++) r = t.update([], 1000 + i * 100)
  ok('holds instead of dropping', r.state === 'hold')
  ok('comes to rest near where it was last seen', r.cx > 0.45 && r.cx < 0.56, r.cx.toFixed(3))
  r = t.update([B(r.cx + 0.01, 0.5)], 2000)
  ok('reacquires when it reappears nearby', r.state === 'locked')
  for (let i = 0; i < 31; i++) r = t.update([], 2100 + i * 100)
  ok('gives up after ~3 s unseen and searches again', r.state === 'search' && r.box === null)
}

group('Release')
{
  const t = createTracker()
  for (let i = 0; i < 3; i++) t.update([B(0.5, 0.5)], i * 100)
  t.reset()
  ok('reset returns to search', t.state === 'search')
}

group('Follow camera')
{
  const tgt = { box: B(0.7, 0.4, 0.1, 0.15), cx: 0.7, cy: 0.4, state: 'locked', steady: true }
  let cam = { px: 0, py: 0, z: 1 }
  for (let i = 0; i < 200; i++) cam = followCamera(cam, tgt, 16, { userZoom: 1, sx: 1, sy: 1 })
  ok('zooms in to frame it', cam.z > 2.2 && cam.z <= FOLLOW.maxZoom + 1e-9, cam.z.toFixed(2))
  ok('pans so the target sits at the centre', near(cam.px, 0.2, 0.02) && near(cam.py, -0.1, 0.02), `${cam.px.toFixed(3)},${cam.py.toFixed(3)}`)
  const [sx, sy] = videoToScreen(0.7, 0.4, { sx: 1, sy: 1, zoom: cam.z, mirror: false, pan: [cam.px, cam.py] })
  ok('…confirmed through the overlay transform', near(sx, 0.5, 0.06) && near(sy, 0.5, 0.06), `${sx.toFixed(3)},${sy.toFixed(3)}`)

  let m = { px: 0, py: 0, z: 1 }
  for (let i = 0; i < 200; i++) m = followCamera(m, tgt, 16, { userZoom: 1, mirror: true, sx: 1, sy: 1 })
  const [mx] = videoToScreen(0.7, 0.4, { sx: 1, sy: 1, zoom: m.z, mirror: true, pan: [m.px, m.py] })
  ok('mirrored (front camera) still centres it', near(mx, 0.5, 0.06), mx.toFixed(3))

  const edge = { box: B(0.98, 0.5, 0.05, 0.1), cx: 0.98, cy: 0.5, state: 'locked', steady: true }
  let e = { px: 0, py: 0, z: 1 }
  for (let i = 0; i < 300; i++) e = followCamera(e, edge, 16, { userZoom: 1, sx: 1, sy: 1 })
  ok('never pans past the edge of the sensor', e.px <= 0.5 - 0.5 / e.z + 1e-9, `${e.px.toFixed(3)} @${e.z.toFixed(2)}×`)

  let hz = { px: 0, py: 0, z: 1 }
  for (let i = 0; i < 200; i++) hz = followCamera(hz, { ...tgt, steady: false }, 16, { userZoom: 1, sx: 1, sy: 1 })
  ok('no zooming in until the lock is steady', near(hz.z, 1, 1e-9), hz.z.toFixed(2))
  let fr = { ...cam }
  for (let i = 0; i < 200; i++) fr = followCamera(fr, { box: B(0.2, 0.7, 0.1, 0.15), cx: 0.2, cy: 0.7, state: 'hold' }, 16, { userZoom: 1, sx: 1, sy: 1 })
  ok('holds still while the target is lost (no chasing a guess)', near(fr.px, cam.px, 1e-9) && near(fr.py, cam.py, 1e-9))
  let dz = { ...cam, moving: false }, j = { ...tgt, cx: tgt.cx + 0.015 }
  for (let i = 0; i < 100; i++) dz = followCamera(dz, j, 16, { userZoom: 1, sx: 1, sy: 1 })
  ok('small jitter of the target does not move the view', near(dz.px, cam.px, 1e-9))
  let h = { ...cam }
  for (let i = 0; i < 300; i++) h = followCamera(h, null, 16, { userZoom: 1, sx: 1, sy: 1 })
  ok('with no target it returns home', near(h.px, 0, 1e-3) && near(h.py, 0, 1e-3) && near(h.z, 1, 1e-2))
  ok('at home the zoom slider responds instantly', followCamera({ px: 0, py: 0, z: 1 }, null, 16, { userZoom: 2.5 }).z === 2.5)
  ok('never zooms out past the user\'s own zoom', followCamera({ px: 0, py: 0, z: 4 }, { box: B(0.5, 0.5, 0.5, 0.9), cx: 0.5, cy: 0.5, state: 'locked', steady: true }, 5000, { userZoom: 4 }).z >= 4 - 1e-9)
}

group('History reprojection (no smear while following)')
{
  const prev = { pan: [0.05, -0.02], z: 2 }, next = { pan: [0.08, 0.01], z: 2.4 }
  const rp = reproject(prev, next, 0.8, 1)
  // a scene point: where is it on screen now, and where was it last frame?
  const x = 0.6, y = 0.45
  const [nx, ny] = videoToScreen(x, y, { sx: 0.8, sy: 1, zoom: next.z, mirror: false, pan: next.pan })
  const [px, py] = videoToScreen(x, y, { sx: 0.8, sy: 1, zoom: prev.z, mirror: false, pan: prev.pan })
  ok('history is fetched from where the point was last frame',
     near((nx - 0.5) * rp.ratio + 0.5 + rp.off[0], px, 1e-9) && near((ny - 0.5) * rp.ratio + 0.5 + rp.off[1], py, 1e-9))
  ok('no movement, no offset', (r => r.ratio === 1 && r.off[0] === 0 && r.off[1] === 0)(reproject(prev, prev, 0.8, 1)))
  ok('fresh buffer needs none', reproject(null, next, 1, 1).ratio === 1)

  const gl = fs.readFileSync(path.join(import.meta.dirname, '../src/gl.js'), 'utf8')
  const acc = gl.match(/const ACC_FS = `([\s\S]*?)`/)[1]
  ok('shader samples history at the reprojected spot', /vec2 fb = \(vFbo - \.5\) \* uPrevZ \+ \.5 \+ vec2\(uPrevOff\.x, -uPrevOff\.y\);/.test(acc) && /texture\(uPrev, fb\)/.test(acc))
  ok('motion test uses the same reprojected neighbours', (acc.match(/texture\(uPrev, fb [+-]/g) || []).length === 4)
  ok('newly revealed edges take the live frame', /any\(lessThan\(fb, vec2\(0\.\)\)\)/.test(acc))
  ok('still capture does not reproject', /uniform1f\(acc\.u\.uPrevZ, 1\); gl\.uniform2f\(acc\.u\.uPrevOff, 0, 0\)/.test(gl))
}

group('Night simulation: 7 fps noisy camera, shaky hand, real motion detector')
{
  // A person walking across a textured scene, sampled at ~10 Hz while the
  // camera delivers 7 fps, with sensor noise and hand shake. This is the
  // case that made the first TRACK version jump all over the place.
  const run = seed => {
    let sd = seed; const rnd = () => (sd = (sd * 16807) % 2147483647) / 2147483647
    const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd())
    const frame = t => {
      const sx = Math.sin(t * 7.3) * 1.5 + gauss() * 0.4, sy = Math.cos(t * 5.1) * 1.2
      const px = 0.15 + 0.06 * t, py = 0.55, f = new Uint8Array(W * H)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const X = x + sx, Y = y + sy
        let v = 30 + 12 * Math.sin(X * 0.21) * Math.cos(Y * 0.17) + 8 * Math.sin(X * 0.05 + Y * 0.09)
        const dx = (X / W - px) / 0.035, dy = (Y / H - py) / 0.16
        if (dx * dx + dy * dy < 1) v += 28 + 6 * Math.sin(Y * 0.9 + t * 9)
        f[y * W + x] = Math.max(0, Math.min(255, v + gauss() * 10))
      }
      return { f, px, py }
    }
    const tr = createTracker(); let prev = null, cur = null, lastF = -1, last = null, locked = 0, n = 0
    const err = [], jump = []
    for (let t = 0; t < 10; t += 0.095) {
      const ft = Math.floor(t * 7) / 7
      if (ft !== lastF) { lastF = ft; cur = frame(ft) }
      let m
      if (!prev) { prev = new Uint8Array(cur.f); m = { boxes: [] } }
      else if (sameFrame(cur.f, prev)) m = { boxes: [], stale: true }
      else { m = analyzeMotion(cur.f, prev, 0.6); prev.set(cur.f) }
      const r = tr.update(m.boxes, t * 1000, m)
      if (m.stale || t < 2) continue
      n++
      if (r.box) { locked++; err.push(Math.hypot(r.cx - cur.px, r.cy - cur.py)); if (last) jump.push(Math.hypot(r.cx - last[0], r.cy - last[1])); last = [r.cx, r.cy] }
      else last = null
    }
    const p95 = a => a.slice().sort((x, y) => x - y)[Math.floor(a.length * 0.95)]
    return { on: locked / n, off: err.filter(e => e > 0.1).length / err.length, jump: p95(jump) }
  }
  for (const seed of [1, 2]) {
    const r = run(seed)
    ok(`seed ${seed}: stays locked on the walker`, r.on > 0.95, r.on.toFixed(2))
    ok(`seed ${seed}: reticle rarely strays off them (≤8% of the time)`, r.off <= 0.08, r.off.toFixed(2))
    ok(`seed ${seed}: reticle moves smoothly (95% of steps ≤ 4% of frame; was 7–10%)`, r.jump <= 0.04, r.jump.toFixed(3))
  }
}

group('Duplicate-frame detection')
{
  const a = new Uint8Array(W * H).map((_, i) => i % 251), b = new Uint8Array(a)
  ok('the same frame twice is recognised', sameFrame(a, b))
  b[300] ^= 1
  ok('any real change is not', !sameFrame(a, b))
}

group('App wiring')
{
  const app = fs.readFileSync(path.join(import.meta.dirname, '../src/App.jsx'), 'utf8')
  ok('TRACK tool exists', /label="TRACK"/.test(app))
  ok('tracker hears about stale frames and shake', /trackerRef\.current\.update\(m\.boxes \|\| \[\], t, m\)/.test(app))
  ok('tracking keeps motion detection running', /needMotion: sentry \|\| !ai \|\| track/.test(app))
  ok('render uses the follow camera', /zoom: cam\.z, pan: \[cam\.px, cam\.py\]/.test(app))
  ok('overlays use the live pan/zoom', /const G = \{ zoom, \.\.\.geomRef\.current, mirror \}/.test(app))
  ok('stills capture what is framed', /captureSize\(c\.width, c\.height, v\.videoWidth, v\.videoHeight, cam\.z\)/.test(app))
  ok('lock can be released', /TAP TO RELEASE/.test(app))
}

console.log(`\n${'─'.repeat(50)}\n# ${pass} passed, ${fail} failed`)
if (fail) process.exit(1)
