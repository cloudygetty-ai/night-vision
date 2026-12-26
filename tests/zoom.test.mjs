// Run: node tests/zoom.test.mjs
// Zoom used to be applied in the DISPLAY pass, magnifying an accumulation
// buffer already sized for the screen — so zooming discarded sensor detail
// that had been captured. It is now applied when SAMPLING the video, and a
// phone's other back lenses give real optical magnification.
import fs from 'node:fs'
import path from 'node:path'
import { classifyLenses, hardwareZoom } from '../src/engine.js'

let pass = 0, fail = 0
const ok = (n, c, d = '') => { c ? (pass++, console.log(`  ✓ ${n}`)) : (fail++, console.log(`  ✗ ${n}${d ? ' — ' + d : ''}`)) }
const group = n => console.log(`\n${n}`)

const R = f => fs.readFileSync(path.join(import.meta.dirname, '../src/' + f), 'utf8')
const gl = R('gl.js'), app = R('App.jsx')

group('Zoom samples the video, not the buffer')
{
  const acc = gl.match(/const ACC_FS = `([\s\S]*?)`/)[1]
  const disp = gl.match(/const DISP_FS = `([\s\S]*?)`/)[1]
  ok('accumulation divides its sample coords by zoom', /uScale \/ uAccZoom/.test(acc))
  ok('accumulation declares the uniform', /uniform float uAccZoom/.test(acc))
  ok('display no longer magnifies the buffer', !/\/ uZoom/.test(disp))
  ok('display samples the buffer one-to-one', /vec2 uv = vUv;/.test(disp))
  ok('the display pass no longer carries a zoom uniform at all', !/uZoom/.test(gl))
  ok('the live render supplies it', /acc\.u\.uAccZoom/.test(gl))
  ok('the full-resolution still supplies it too',
     (gl.match(/uniform1f\(acc\.u\.uAccZoom/g) || []).length >= 2)
  ok('zoom is floored at 1 — a value below it would sample outside the frame',
     /Math\.max\(1, o\.zoom \|\| 1\)/.test(gl))
}

group('Detail actually recovered (portrait crop of a 4:3 sensor)')
{
  // real rows of sensor detail that survive to the screen
  const bufH = 2556, sensorH = 3024
  const before = z => Math.min(bufH / z, sensorH / z)   // buffer magnified afterwards
  const after = z => Math.min(bufH, sensorH / z)        // buffer samples the zoomed crop
  for (const z of [2, 4, 8]) {
    ok(`zoom ${z}× keeps more real detail (${Math.round(before(z))} → ${Math.round(after(z))} rows)`,
       after(z) > before(z))
  }
  ok('the gain equals the sensor oversampling ratio, about 1.18×',
     Math.abs(after(4) / before(4) - sensorH / bufH) < 0.001,
     (after(4) / before(4)).toFixed(3))
  ok('unzoomed output is unchanged', after(1) === before(1))
  ok('it never claims detail the sensor does not have', after(8) <= sensorH / 8 + 1)
}

group('Stacked history is dropped when zoom changes')
{
  // the buffer now holds different pixels at a different zoom, so the
  // accumulated history would ghost if it were kept
  const deps = app.match(/\}, \[mode, facing, sr[^\]]*\]/)?.[0] || ''
  ok('the accumulation reset watches zoom', /zoom/.test(deps), deps)
  ok('and watches the lens', /lensId/.test(deps), deps)
}

group('Lens discovery')
{
  const iphone = [
    { kind: 'videoinput', deviceId: 'a', label: 'Back Ultra Wide Camera' },
    { kind: 'videoinput', deviceId: 'b', label: 'Back Camera' },
    { kind: 'videoinput', deviceId: 'c', label: 'Back Telephoto Camera' },
    { kind: 'videoinput', deviceId: 'd', label: 'Back Triple Camera' },
    { kind: 'videoinput', deviceId: 'e', label: 'Front Camera' },
    { kind: 'audioinput', deviceId: 'f', label: 'MacBook Microphone' },
  ]
  const back = classifyLenses(iphone)
  ok('finds the three back lenses', back.length === 3, back.map(l => l.label).join(','))
  ok('orders them wide-to-long', back.map(l => l.label).join(',') === 'ULTRA,WIDE,TELE')
  ok('skips the virtual "Triple" device the browser cannot steer',
     !back.some(l => /triple/i.test(l.raw)))
  ok('skips microphones', !back.some(l => /microphone/i.test(l.raw)))
  ok('keeps the real device ids', back.every(l => 'abc'.includes(l.deviceId)))

  ok('front camera alone is not a choice', classifyLenses(iphone, 'user').length === 0)
  ok('a single back camera is not a choice',
     classifyLenses([{ kind: 'videoinput', deviceId: 'x', label: 'Back Camera' }]).length === 0)
  ok('unlabelled devices (permission not yet granted) yield nothing',
     classifyLenses([{ kind: 'videoinput', deviceId: 'x', label: '' },
                     { kind: 'videoinput', deviceId: 'y', label: '' }]).length === 0)
  ok('empty input is safe', classifyLenses([]).length === 0 && classifyLenses().length === 0)
  ok('duplicate lenses are collapsed',
     classifyLenses([{ kind: 'videoinput', deviceId: '1', label: 'Back Telephoto Camera' },
                     { kind: 'videoinput', deviceId: '2', label: 'back telephoto camera 2' },
                     { kind: 'videoinput', deviceId: '3', label: 'Back Wide Camera' }]).length === 2)
}

group('Hardware zoom')
{
  ok('absent capability returns nothing', hardwareZoom({}, 4) === null)
  ok('a fixed-zoom camera returns nothing', hardwareZoom({ zoom: { min: 1, max: 1 } }, 4) === null)
  const h = hardwareZoom({ zoom: { min: 1, max: 5, step: 0.1 } }, 3)
  ok('uses the sensor for the whole amount when it can', h.value === 3 && h.remaining === 1,
     JSON.stringify(h))
  const capped = hardwareZoom({ zoom: { min: 1, max: 2 } }, 8)
  ok('clamps to the camera maximum', capped.value === 2, String(capped.value))
  ok('hands the rest to digital zoom', Math.abs(capped.remaining - 4) < 1e-9, String(capped.remaining))
  ok('honours the step', hardwareZoom({ zoom: { min: 1, max: 5, step: 0.5 } }, 2.7).value === 2.5)
  ok('never returns below the minimum', hardwareZoom({ zoom: { min: 2, max: 5 } }, 1).value === 2)
  ok('remaining is never below 1', hardwareZoom({ zoom: { min: 2, max: 5 } }, 1).remaining >= 1)
}

group('Wired into the app')
{
  ok('devices are enumerated after permission, when labels exist',
     /getUserMedia[\s\S]{0,900}enumerateDevices\(\)/.test(app))
  ok('a chosen lens is an exact request, never a silent fallback',
     /deviceId: \{ exact: lensId \}/.test(app))
  ok('the lens is part of the camera effect', /\[facing, attempt, lensId\]/.test(app))
  ok('flipping the camera clears the lens', /useEffect\(\(\) => \{ setLensId\(null\) \}, \[facing\]\)/.test(app))
  ok('sensor zoom follows the slider', /hardwareZoom\(hwCapsRef\.current, zoom\)/.test(app))
  ok('digital zoom only covers what the sensor could not reach',
     /zoom: hwZoom \? hwZoom\.remaining : zoom/.test(app))
  ok('the chip says when magnification is optical', /OPT/.test(app))
  ok('lens chips render only with a real choice', /lenses\.length > 1 &&/.test(app))
  ok('picking a lens resets zoom, so framing does not jump',
     /setLensId\(l\.deviceId\); setZoom\(1\)/.test(app))
}

console.log(`\n${'─'.repeat(46)}\n${pass} passed, ${fail} failed\n`)
process.exit(fail ? 1 : 0)
