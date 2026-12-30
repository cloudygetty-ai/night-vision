import { useState, useEffect, useRef, useCallback } from 'react'
import { MODES, createRenderer, videoToScreen } from './gl.js'
import { joinCast } from './cast.js'
import { createMotion, createAligner, vault, stamp, sha256, beep, recorderType, shareBlob, download, dataUrlToBlob, clipName,
         fitCanvas, pickBitrate, resLabel, autoExposure, qualityGovernor, memoryScale, initDetector, warmup,
         rankCameraModes, captureSize, usablePixels, classifyLenses, hardwareZoom } from './engine.js'
import { Sheet, Btn, Section, Toggle, Slider, Tool, FONT, DISPLAY, PANEL } from './ui.jsx'
import { initWatchBridge } from './watchBridge.js'
import { createTracker, followCamera } from './tracker.js'
import SaveAll from './SaveAll.jsx'

const PRESETS = [
  { id: 'SURVEIL', icon: '🛡', mode: 1, ev: 1,   zoom: 1, edge: false, ai: true,  sentry: true,  sens: 0.7 },
  { id: 'RECON',   icon: '🔭', mode: 7, ev: 0,   zoom: 2, edge: true,  ai: true,  sentry: false, sens: 0.5 },
  { id: 'ASTRO',   icon: '✨', mode: 9, ev: 2,   zoom: 1, edge: false, ai: false, sentry: false, sens: 0.3 },
  { id: 'SEARCH',  icon: '🔍', mode: 3, ev: 0.5, zoom: 1, edge: true,  ai: true,  sentry: false, sens: 0.85 },
]
const QUALITY_ORDER = ['ULTRA', 'HIGH', 'BALANCED', 'SAVER']

// ── camera ─────────────────────────────────────────────────────────────────
function useCamera(facing, attempt, lensId) {
  const [stream, setStream] = useState(null)
  const [error, setError] = useState(null)
  const [lenses, setLenses] = useState([])
  useEffect(() => {
    let live = true, s = null
    setError(null)
    ;(async () => {
      try {
        s = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: lensId
            // An explicit lens is an exact request: falling back to the wide
            // camera here would silently undo the optical zoom.
            ? { deviceId: { exact: lensId }, width: { ideal: 4032 }, height: { ideal: 3024 }, frameRate: { ideal: 30 } }
            : { facingMode: { ideal: facing }, width: { ideal: 4032 }, height: { ideal: 3024 }, frameRate: { ideal: 30 } },
        })
        if (!live) { s.getTracks().forEach(t => t.stop()); return }
        setStream(s)
        // Labels are blank until permission is granted, so enumerate after.
        try {
          const devs = await navigator.mediaDevices.enumerateDevices()
          if (live) setLenses(classifyLenses(devs, facing))
        } catch { /* no device list; one lens it is */ }
      } catch (e) {
        if (live) setError(e?.name === 'NotAllowedError'
          ? 'Camera permission was denied. Allow camera access in your browser settings, then retry.'
          : (e?.message || 'Camera unavailable on this device.'))
      }
    })()
    return () => { live = false; s?.getTracks().forEach(t => t.stop()); setStream(null) }
  }, [facing, attempt, lensId])
  return { stream, error, lenses }
}

// ── lazy AI detector ───────────────────────────────────────────────────────
function useDetector(enabled) {
  const model = useRef(null)
  const [state, setState] = useState('off') // off | loading | warming | ready | failed
  useEffect(() => {
    if (!enabled) return
    if (model.current) { setState('ready'); return }
    let dead = false
    setState('loading')
    ;(async () => {
      try {
        const { model: m } = await initDetector({
          // core + converter only: the full tfjs bundle ships the WebGL
          // backend, whose context is what crowded out the renderer.
          tfjs: () => import('@tensorflow/tfjs-core'),
          converter: () => import('@tensorflow/tfjs-converter'),
          wasm: () => import('@tensorflow/tfjs-backend-wasm'),
          coco: () => import('@tensorflow-models/coco-ssd'),
        })
        if (dead) return
        setState('warming')
        await warmup(m, (w, h) => {
          const c = document.createElement('canvas'); c.width = w; c.height = h
          const x = c.getContext('2d', { willReadFrequently: true }); x.fillStyle = '#222'; x.fillRect(0, 0, w, h)
          return c
        })
        if (!dead) { model.current = m; setState('ready') }
      } catch { if (!dead) setState('failed') }
    })()
    return () => { dead = true }
  }, [enabled])
  return { model, state }
}

export default function App() {
  // ── settings ──
  const [mode, setMode] = useState(1)
  const [ev, setEv] = useState(0.5)
  const [dce, setDce] = useState(0)              // Zero-DCE-style low-light curve strength, 0 = off
  const [denoise, setDenoise] = useState(null)   // null = auto per mode
  const [zoom, setZoom] = useState(1)
  const [edge, setEdge] = useState(false)
  const [grid, setGrid] = useState(false)
  const [ai, setAi] = useState(false)
  const [sentry, setSentry] = useState(false)
  const [track, setTrack] = useState(false)           // lock onto a mover and follow it
  const [trk, setTrk] = useState({ state: 'search', box: null })
  const [sens, setSens] = useState(0.6)
  const [alerts, setAlerts] = useState(true)
  const [stampOn, setStampOn] = useState(true)
  const [vaultOn, setVaultOn] = useState(true)
  const [quality, setQuality] = useState('ULTRA')
  const [agc, setAgc] = useState(true)
  const [grain, setGrain] = useState(0.3)   // synthetic NVG texture
  const [bsp, setBsp] = useState(0)        // bright source protection, 0..1
  const [adaptive, setAdaptive] = useState(true)
  const [govScale, setGovScale] = useState(1)
  const [preset, setPreset] = useState(null)

  // ── runtime ──
  const [facing, setFacing] = useState('environment')
  const [attempt, setAttempt] = useState(0)
  const [needsTap, setNeedsTap] = useState(false)
  const [fps, setFps] = useState(0)
  const [motion, setMotion] = useState({ frac: 0, boxes: [] })
  const [dets, setDets] = useState([])
  const [recording, setRecording] = useState(false)
  const [torch, setTorch] = useState(false)
  const [torchOk, setTorchOk] = useState(false)
  const [flash, setFlash] = useState(false)
  const [shots, setShots] = useState([])
  const [clips, setClips] = useState([])
  const [sheet, setSheet] = useState(null)
  const [viewer, setViewer] = useState(null)
  const [gps, setGps] = useState(null)
  const [glFail, setGlFail] = useState(false)
  const [renderRes, setRenderRes] = useState({ w: 0, h: 0 })
  const [glReady, setGlReady] = useState(0)
  const [glEpoch, setGlEpoch] = useState(0)
  const sizeRef = useRef({ w: 0, h: 0 })
  const expRef = useRef(1)
  const scaleRef = useRef(1)
  const [expShow, setExpShow] = useState(1)
  const [camRes, setCamRes] = useState({ w: 0, h: 0 })
  const [sensorMode, setSensorMode] = useState(null)
  const [shotRes, setShotRes] = useState(null)
  const [clock, setClock] = useState('')
  const [alertFlash, setAlertFlash] = useState(false)
  const [cast, setCast] = useState({ on: false, code: '', viewers: 0, status: 'idle', error: '' })
  const [storage, setStorage] = useState(null)
  const [toast, setToast] = useState(null)
  const [dual, setDual] = useState(false)
  const [dualOk, setDualOk] = useState(false)
  const [sr, setSr] = useState(false)
  const [srFrames, setSrFrames] = useState(0)
  const [stealth, setStealth] = useState(false)

  const M = MODES[mode]
  const color = M.color
  const mirror = facing === 'user'
  const [lensId, setLensId] = useState(null)
  const { stream, error, lenses } = useCamera(facing, attempt, lensId)
  const [hwZoom, setHwZoom] = useState(null)   // { value, remaining } or null
  const hwCapsRef = useRef(null)
  const { model, state: aiState } = useDetector(ai)

  const videoRef = useRef(null), video2Ref = useRef(null), canvasRef = useRef(null), stageRef = useRef(null)
  const alignRef = useRef(null), srRef = useRef({ n: 0, shift: [0, 0] })
  const rendererRef = useRef(null), geomRef = useRef({ sx: 1, sy: 1 })
  const motionFn = useRef(null), recRef = useRef(null), stopAtRef = useRef(0)
  const lastTrigger = useRef(0), gpsRef = useRef(null), castRef = useRef(null)
  const trackerRef = useRef(createTracker()), trkRef = useRef({ state: 'search', box: null })
  const camRef = useRef({ px: 0, py: 0, z: 1 })
  const cfg = useRef({})
  cfg.current = {
    mode: M.idx, ev, zoom: hwZoom ? hwZoom.remaining : zoom, uiZoom: zoom,
    edge, mirror, sens, sentry, alerts, vaultOn,
    denoise: sr ? 0.93 : (denoise ?? M.denoise), needMotion: sentry || !ai || track, track,
    dual: dualOk, ai, mirror2: facing !== 'user', pipColor: color, sr, quality, agc, adaptive, bsp, grain, dce, recording,
  }

  const say = useCallback(msg => { setToast(msg); clearTimeout(say.t); say.t = setTimeout(() => setToast(null), 2200) }, [])

  // ── clock ──
  useEffect(() => {
    const tick = () => setClock(new Date().toLocaleTimeString('en-US', { hour12: false }))
    tick(); const i = setInterval(tick, 1000); return () => clearInterval(i)
  }, [])

  // ── restore vault ──
  useEffect(() => {
    ;(async () => {
      const [s, c] = await Promise.all([vault.all('shots'), vault.all('clips')])
      setShots(s.sort((a, b) => b.ts - a.ts)); setClips(c.sort((a, b) => b.ts - a.ts))
      setStorage(await vault.usage())
      try { await navigator.storage?.persist?.() } catch { /* optional */ }
    })()
  }, [])

  // ── wake lock ──
  useEffect(() => {
    let lock = null
    const get = async () => { try { lock = await navigator.wakeLock?.request('screen') } catch { /* optional */ } }
    get()
    const vis = () => document.visibilityState === 'visible' && get()
    document.addEventListener('visibilitychange', vis)
    return () => { document.removeEventListener('visibilitychange', vis); lock?.release?.() }
  }, [])

  // ── attach stream ──
  useEffect(() => {
    const v = videoRef.current
    if (!v || !stream) return
    v.srcObject = stream
    v.play().then(() => setNeedsTap(false)).catch(() => setNeedsTap(true))
    const meta = () => setCamRes({ w: v.videoWidth, h: v.videoHeight })
    v.addEventListener('loadedmetadata', meta); if (v.videoWidth) meta()
    const track = stream.getVideoTracks()[0]
    setTorchOk(!!track?.getCapabilities?.()?.torch); setTorch(false)
    const ended = () => setAttempt(a => a + 1)
    track?.addEventListener('ended', ended)
    // True sensor zoom where the camera has it (mostly Android); anything it
    // cannot reach is left to the sensor-space digital zoom.
    ;(async () => {
      try {
        hwCapsRef.current = track?.getCapabilities?.() || {}
        const hz = hardwareZoom(hwCapsRef.current, cfg.current.zoom)
        setHwZoom(hz)
        if (hz && hz.value > 1) await track.applyConstraints({ advanced: [{ zoom: hz.value }] })
      } catch { hwCapsRef.current = null; setHwZoom(null) }
    })()

    // Pick the sensor mode with the most pixels SURVIVING the portrait
    // cover-crop. A 16:9 "4K" mode loses about half its width to that crop,
    // so a 4:3 mode at the same long edge carries far more real detail.
    ;(async () => {
      try {
        const caps = track?.getCapabilities?.()
        if (!caps?.width?.max) return
        const el = stageRef.current?.getBoundingClientRect()
        const aspect = el && el.height ? el.width / el.height : 9 / 16
        let best = null
        for (const m of rankCameraModes(caps, aspect).slice(0, 3)) {
          try {
            await track.applyConstraints({ width: { ideal: m.width }, height: { ideal: m.height } })
            const g = track.getSettings?.() || {}
            if (!g.width || !g.height) continue
            const got = usablePixels(g.width, g.height, aspect)
            if (!best || got > best.usable) best = { usable: got, width: g.width, height: g.height }
            if (got >= m.usable * 0.97) break        // got what we asked for
          } catch { /* mode unsupported, try the next */ }
        }
        if (best) {
          await track.applyConstraints({ width: { ideal: best.width }, height: { ideal: best.height } })
          setSensorMode({ ...best })
        }
      } catch {}
    })()
    rendererRef.current?.reset()
    // GPS starts only once the camera is live
    let gid = null
    if (navigator.geolocation) {
      gid = navigator.geolocation.watchPosition(
        p => { const g = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }; gpsRef.current = g; setGps(g) },
        () => {}, { enableHighAccuracy: true, maximumAge: 5000 })
    }
    return () => { track?.removeEventListener('ended', ended); if (gid != null) navigator.geolocation.clearWatch(gid) }
  }, [stream])

  // ── second camera — verify the browser really runs both at once ──
  useEffect(() => {
    if (!dual || !stream) return
    let dead = false, s2 = null
    const other = facing === 'user' ? 'environment' : 'user'
    ;(async () => {
      try {
        s2 = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { exact: other }, width: { ideal: 1280 }, height: { ideal: 720 } } })
        if (dead) { s2.getTracks().forEach(t => t.stop()); return }
        const v2 = video2Ref.current
        v2.srcObject = s2
        await v2.play().catch(() => {})
        const v = videoRef.current, t0 = v?.currentTime
        await new Promise(r => setTimeout(r, 1300))
        if (dead) return
        const main = stream.getVideoTracks()[0]
        if (!(main?.readyState === 'live' && !main.muted && v && v.currentTime !== t0 && v2.videoWidth > 0)) {
          s2.getTracks().forEach(t => t.stop()); v2.srcObject = null
          setDual(false); setDualOk(false)
          say('This browser can only run one camera at a time')
          setAttempt(a => a + 1)
          return
        }
        setDualOk(true)
      } catch { if (!dead) { setDual(false); setDualOk(false); say('Second camera not available here') } }
    })()
    return () => { dead = true; s2?.getTracks().forEach(t => t.stop()); if (video2Ref.current) video2Ref.current.srcObject = null; setDualOk(false) }
  }, [dual, facing, stream, say])

  // ── renderer: exactly one live context at a time ──
  // glEpoch is the ONLY permitted dep: a second createRenderer() on the same
  // canvas without disposing the first draws a ghosted double image. The
  // cleanup below disposes before any rebuild, so recovery stays safe.
  useEffect(() => {
    const cv = canvasRef.current
    if (!cv) return
    let r
    try {
      r = createRenderer(cv, {
        onLost: () => { say('Display context reset — recovering'); setGlEpoch(n => n + 1) },
      })
    } catch { r = null }
    if (!r) { setGlFail(true); return }
    rendererRef.current = r
    motionFn.current = createMotion()
    alignRef.current = createAligner()
    sizeRef.current = { w: 0, h: 0 }       // force a resize on the new context
    setGlReady(n => n + 1)
    return () => { r.dispose(); if (rendererRef.current === r) rendererRef.current = null }
  }, [glEpoch])

  // Context loss is reported BY the renderer (see createRenderer's onLost).
  // A second listener here used to catch the loseContext() that dispose()
  // fires, rebuild, dispose again, and loop forever.

  // ── sizing: re-runs freely, touches only the drawing buffer ──
  useEffect(() => {
    const stage = stageRef.current, r = rendererRef.current
    if (!stage || !r) return
    const fit = () => {
      const b = stage.getBoundingClientRect()
      const v = videoRef.current
      const { w, h } = fitCanvas(b.width, b.height, window.devicePixelRatio || 1,
        cfg.current.quality, v?.videoWidth || 0, v?.videoHeight || 0, cfg.current.sr,
        memoryScale(scaleRef.current, { ai: cfg.current.ai, dual: cfg.current.dual, recording: !!recRef.current }))
      if (w === sizeRef.current.w && h === sizeRef.current.h) return
      sizeRef.current = { w, h }
      r.resize(w, h)
      r.reset(); alignRef.current?.reset()        // stale accumulation is a ghost
      setRenderRes({ w, h })
    }
    fit()
    const ro = new ResizeObserver(fit); ro.observe(stage)
    return () => ro.disconnect()
  }, [quality, sr, camRes.w, camRes.h, glReady, govScale, ai, dualOk])

  useEffect(() => {
    // Zoom now changes WHICH pixels the accumulation buffer holds, so the
    // stacked history no longer lines up and has to be dropped.
    rendererRef.current?.reset(); alignRef.current?.reset()
    srRef.current = { n: 0, shift: [0, 0] }; setSrFrames(0)
  }, [mode, facing, sr, zoom, lensId])

  // Push zoom to the sensor as the slider moves; digital zoom then only has
  // to cover whatever the sensor could not reach.
  useEffect(() => {
    const track = stream?.getVideoTracks?.()[0]
    if (!track || !hwCapsRef.current) return
    const hz = hardwareZoom(hwCapsRef.current, zoom)
    if (!hz) return
    let dead = false
    ;(async () => {
      try { await track.applyConstraints({ advanced: [{ zoom: hz.value }] }); if (!dead) setHwZoom(hz) }
      catch { /* camera refused this step; digital zoom covers it */ }
    })()
    return () => { dead = true }
  }, [zoom, stream])

  // Flipping cameras invalidates a back-lens id.
  useEffect(() => { setLensId(null) }, [facing])


  // ── recording ──
  const startRec = useCallback(async (auto = false) => {
    const c = canvasRef.current
    if (!c || recRef.current || !window.MediaRecorder) return
    const type = recorderType()
    const rec = new MediaRecorder(c.captureStream(30), type ? { mimeType: type, videoBitsPerSecond: pickBitrate(c.width, c.height, 30) } : undefined)
    const chunks = [], t0 = Date.now()
    rec.ondataavailable = e => { if (e.data?.size) chunks.push(e.data) }
    rec.onstop = async () => {
      const blob = new Blob(chunks, { type: rec.mimeType || type || 'video/webm' })
      if (!blob.size) return
      const clip = { ts: Date.now(), blob, dur: Math.max(1, Math.round((Date.now() - t0) / 1000)), auto, mode: MODES[cfg.current.mode].label, size: blob.size }
      setClips(x => [clip, ...x])
      if (cfg.current.vaultOn) { await vault.put('clips', clip); setStorage(await vault.usage()) }
    }
    rec.start(1000)
    recRef.current = { rec, auto }
    setRecording(true)
  }, [])
  const stopRec = useCallback(() => {
    const r = recRef.current; if (!r) return
    try { r.rec.stop() } catch { /* already stopped */ }
    recRef.current = null; setRecording(false)
  }, [])

  // ── watch bridge: no-op outside the native iOS host app (see watchBridge.js) ──
  // Registered once; reads live values from cfg.current / recRef rather than
  // closing over state, so it never needs to be torn down and rebuilt.
  useEffect(() => initWatchBridge({
    canvasRef, rendererRef,
    getStatus: () => ({
      mode: cfg.current.mode, modeLabel: MODES[cfg.current.mode].label, color: cfg.current.pipColor,
      recording: cfg.current.recording, sentry: cfg.current.sentry, dce: cfg.current.dce, zoom: cfg.current.zoom,
    }),
    remote: {
      setMode: idx => { if (idx >= 0 && idx < MODES.length) { setMode(idx); setPreset(null) } },
      cycleMode: dir => { setMode(m => (m + (dir < 0 ? -1 : 1) + MODES.length) % MODES.length); setPreset(null) },
      toggleRecording: () => (recRef.current ? stopRec() : startRec(false)),
      toggleSentry: () => setSentry(s => !s),
      setDce: v => setDce(Math.max(0, Math.min(0.5, v))),
      setZoom: v => setZoom(Math.max(1, Math.min(8, v))),
    },
  }), [startRec, stopRec])

  // ── sentry trigger ──
  const trigger = useCallback(reason => {
    const now = Date.now()
    stopAtRef.current = now + 15000
    if (now - lastTrigger.current < 3000) return
    lastTrigger.current = now
    if (cfg.current.alerts) beep(reason === 'person' ? 988 : 784, 0.14, 2)
    setAlertFlash(true); setTimeout(() => setAlertFlash(false), 600)
    if (!recRef.current) startRec(true)
  }, [startRec])

  // ── the render loop ──
  useEffect(() => {
    let raf, frames = 0, last = performance.now(), lastUi = 0, lastExp = 0, lastSample = 0, deadFrames = 0, lastT = 0, lastTrkUi = 0
    const loop = t => {
      const v = videoRef.current, r = rendererRef.current, S = cfg.current
      if (v && r && v.readyState >= 2) {
        let shift = null, sharp = 0
        if (S.sr && alignRef.current) {
          const a = alignRef.current.estimate(v), st = srRef.current
          if (a.lost) { alignRef.current.reset(); r.reset(); st.n = 0; st.shift = [0, 0] }
          else { st.shift = [-a.dx, -a.dy]; st.n++ }
          shift = st.shift
          sharp = Math.min(1.6, 0.25 + st.n * 0.05)
          if ((st.n & 7) === 0 || a.lost) setSrFrames(Math.min(st.n, 40))
        }
        // TRACK: ease the digital camera toward the locked target, or back home
        const geo = geomRef.current, dt = lastT ? Math.min(100, t - lastT) : 16
        lastT = t
        const cam = camRef.current = followCamera(camRef.current, S.track ? trkRef.current : null, dt,
          { userZoom: S.zoom, mirror: S.mirror, sx: geo.sx, sy: geo.sy })
        const g = r.render(v, { mode: S.mode, gain: Math.pow(2, S.ev), denoise: S.denoise, zoom: cam.z, pan: [cam.px, cam.py], edge: S.edge, mirror: S.mirror, time: t / 1000, shift, sharp, exposure: S.agc ? expRef.current : 1, dce: S.dce, bsp: S.bsp, grain: S.grain })
        if (g) geomRef.current = { ...g, pan: [cam.px, cam.py], zoom: cam.z }
        else if (v.readyState >= 2 && r.isLost?.()) {
          // silent context death — the event does not always fire
          if (++deadFrames > 20) { deadFrames = 0; setGlEpoch(n => n + 1) }
        } else deadFrames = 0
        const v2 = video2Ref.current
        if (S.dual && v2 && v2.readyState >= 2) {
          const cv = canvasRef.current, w = 0.30
          r.renderPip(v2, { x: 0.67, y: 0.12, w, h: w * (cv.width / cv.height) * (4 / 3) }, S.mirror2, hexRgb(S.pipColor))
        }
        frames++
        // One downsample serves both AGC and motion detection. This is a
        // GPU→CPU readback, so run it on a clock (~10Hz), not per frame.
        if ((S.needMotion || S.agc) && t - lastSample > 95 && motionFn.current) {
          lastSample = t
          const m = motionFn.current(v, S.sens)
          if (S.agc && m.luma) {
            expRef.current = autoExposure(m.luma, expRef.current, 0.12, undefined, { bsp: S.bsp > 0 })
            if (t - lastExp > 400) { lastExp = t; setExpShow(expRef.current) }
          }
          if (S.needMotion) {
            if (S.sentry && m.frac > 0.006 + (1 - S.sens) * 0.02 && m.boxes.length) trigger('motion')
            if (S.track) {
              const prev = trkRef.current.state
              trkRef.current = trackerRef.current.update(m.boxes || [], t, m)   // m.stale / m.panning steer it
              if (prev === 'search' && trkRef.current.state === 'locked') navigator.vibrate?.(40)
              if (t - lastTrkUi > 100 || prev !== trkRef.current.state) { lastTrkUi = t; setTrk(trkRef.current) }
            }
            if (!m.stale && t - lastUi > 200) { lastUi = t; setMotion(m) }
          }
        }
        const rr = recRef.current
        if (rr?.auto && Date.now() > stopAtRef.current) stopRec()
      }
      if (t - last >= 1000) {
        setFps(frames)
        if (cfg.current.adaptive) {
          const next = qualityGovernor(frames, scaleRef.current)
          if (Math.abs(next - scaleRef.current) > 0.005) { scaleRef.current = next; setGovScale(next) }
        }
        frames = 0; last = t
      }
      raf = requestAnimationFrame(loop)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [trigger, stopRec])

  // ── AI detection (off the render loop, 1.6 Hz) ──
  useEffect(() => {
    if (!ai || aiState !== 'ready') { setDets([]); return }
    const small = document.createElement('canvas')
    // willReadFrequently: model.detect() reads this canvas's pixels back every
    // tick (coco-ssd's tf.browser.fromPixels does a getImageData-style read).
    // Without this hint, Safari re-backs the canvas between GPU and software
    // storage on every readback instead of keeping one software buffer —
    // extra allocation/copy churn on every single detection tick, which is
    // exactly the kind of thing that adds up to real memory pressure on iOS
    // while the renderer is already holding its own large GPU buffers.
    const smallCtx = small.getContext('2d', { willReadFrequently: true })
    let busy = false
    const id = setInterval(async () => {
      const v = videoRef.current
      if (busy || !v || v.readyState < 2 || !model.current) return
      busy = true
      try {
        small.width = 320; small.height = Math.round(320 * v.videoHeight / v.videoWidth)
        smallCtx.drawImage(v, 0, 0, small.width, small.height)
        const preds = await model.current.detect(small, 8, 0.45)
        const d = preds.map(p => ({
          label: p.class, score: p.score,
          x: p.bbox[0] / small.width, y: p.bbox[1] / small.height,
          w: p.bbox[2] / small.width, h: p.bbox[3] / small.height,
        }))
        setDets(d)
        if (cfg.current.sentry && d.some(o => o.label === 'person')) trigger('person')
      } catch { /* skip frame */ }
      busy = false
    }, 600)
    return () => clearInterval(id)
  }, [ai, aiState, model, trigger])

  // ── capture ──
  const snap = useCallback(async () => {
    const c = canvasRef.current
    if (!c) return
    setFlash(true); setTimeout(() => setFlash(false), 140)
    const r = rendererRef.current, v = videoRef.current
    let url = null, shotW = c.width, shotH = c.height
    // Render the still at the sensor's true crop resolution rather than
    // reading back the screen-sized preview buffer.
    if (r?.captureFull && v?.videoWidth) {
      const cam = camRef.current   // shoot what's framed on screen, including a TRACK follow
      const size = captureSize(c.width, c.height, v.videoWidth, v.videoHeight, cam.z)
      const big = r.captureFull(v, {
        mode: cfg.current.mode, gain: Math.pow(2, cfg.current.ev),
        denoise: cfg.current.denoise, zoom: cam.z, pan: [cam.px, cam.py], edge: cfg.current.edge,
        mirror: cfg.current.mirror, time: performance.now() / 1000, sharp: 0,
        exposure: cfg.current.agc ? expRef.current : 1, bsp: cfg.current.bsp, grain: cfg.current.grain,
      }, size, { frames: cfg.current.denoise > 0.4 ? 6 : 3 })
      if (big) { url = big.toDataURL('image/jpeg', 0.95); shotW = big.width; shotH = big.height }
    }
    if (!url) { r?.redraw(); url = c.toDataURL('image/jpeg', 0.95) }
    setShotRes({ w: shotW, h: shotH })
    const now = new Date()
    const meta = { utc: now.toISOString().replace('T', ' ').slice(0, 19) + 'Z', mode: M.label, zoom, gps: gpsRef.current }
    if (stampOn) { try { url = await stamp(url, meta) } catch { /* keep unstamped */ } }
    const hash = await sha256(url)
    const shot = { ts: now.getTime(), url, hash, mode: M.label, utc: meta.utc, gps: meta.gps, w: shotW, h: shotH }
    setShots(s => [shot, ...s])
    if (vaultOn) { await vault.put('shots', shot); setStorage(await vault.usage()) }
  }, [M.label, zoom, stampOn, vaultOn])

  // ── torch ──
  const toggleTorch = useCallback(async () => {
    const track = stream?.getVideoTracks()[0]
    if (!track) return
    try { await track.applyConstraints({ advanced: [{ torch: !torch }] }); setTorch(t => !t) }
    catch { say('Torch not supported on this camera') }
  }, [stream, torch, say])



  // ── cast ──
  const startCast = useCallback(async () => {
    const c = canvasRef.current
    if (!c?.captureStream) { say('Casting not supported in this browser'); return }
    // Always exactly 4 characters. Math.random().toString(36) can be short for
    // the rare exactly-representable value (0.5 -> "0.i"), which would print a
    // broken code nobody could join.
    const AL = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'   // no 0/O/1/I to misread aloud
    const code = Array.from({ length: 4 }, () => AL[(Math.random() * AL.length) | 0]).join('')
    setCast({ on: true, code, viewers: 0, status: 'connecting' })
    // Grab the stream BEFORE joining: onPeerJoin can fire during the await,
    // and referencing `out` from the handler before assignment would throw.
    const out = c.captureStream(24)
    let room = null                       // declared first: the handlers close over it
    try {
      room = await joinCast(code, {
        onPeerJoin: id => {
          try { room?.addStream(out, id) } catch { /* peer vanished */ }
          setCast(s => ({ ...s, viewers: s.viewers + 1, status: 'live' }))
        },
        onPeerLeave: () => setCast(s => ({ ...s, viewers: Math.max(0, s.viewers - 1) })),
      })
      room.addStream(out)
      castRef.current = room
      setCast(s => ({ ...s, status: 'waiting', via: room.transports.join('+') }))
    } catch (e) {
      // Keep the code on screen with the real reason rather than wiping the
      // session, which made a relay failure look like a vanishing code.
      setCast({ on: true, code, viewers: 0, status: 'failed', error: String(e?.message || e).slice(0, 160) })
      say('Cast failed to connect')
    }
  }, [say])
  const stopCast = useCallback(() => {
    try { castRef.current?.leave() } catch { /* noop */ }
    castRef.current = null
    setCast({ on: false, code: '', viewers: 0, status: 'idle' })
  }, [])

  // ── presets ──
  const applyPreset = p => {
    setMode(p.mode); setEv(p.ev); setZoom(p.zoom); setEdge(p.edge); setAi(p.ai)
    setSentry(p.sentry); setSens(p.sens); setDenoise(null); setPreset(p.id)
    say(`${p.id} preset loaded`)
  }

  // ── gestures ──
  const gRef = useRef({})
  const onTouchStart = e => {
    const g = gRef.current
    if (e.touches.length === 2) {
      const [a, b] = e.touches
      g.kind = 'pinch'; g.d0 = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY); g.z0 = zoom
    } else if (e.touches.length === 1) {
      g.kind = 'swipe'; g.x0 = e.touches[0].clientX; g.y0 = e.touches[0].clientY; g.t0 = Date.now(); g.ev0 = ev
    }
  }
  const onTouchMove = e => {
    const g = gRef.current
    if (g.kind === 'pinch' && e.touches.length === 2) {
      const [a, b] = e.touches
      const d = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY)
      setZoom(Math.min(8, Math.max(1, +(g.z0 * d / g.d0).toFixed(2))))
    } else if (g.kind === 'swipe' && e.touches.length === 1) {
      const dx = e.touches[0].clientX - g.x0, dy = e.touches[0].clientY - g.y0
      if (Math.abs(dy) > 24 && Math.abs(dy) > Math.abs(dx) * 1.4) {
        g.vertical = true
        setEv(Math.min(3, Math.max(-2, +(g.ev0 - dy / 120).toFixed(1))))
      }
    }
  }
  const onTouchEnd = e => {
    const g = gRef.current
    if (g.kind === 'swipe' && !g.vertical) {
      const t = e.changedTouches[0], dx = t.clientX - g.x0, dy = t.clientY - g.y0, dt = Date.now() - g.t0
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5 && dt < 600) {
        setMode(m => (m + (dx < 0 ? 1 : -1) + MODES.length) % MODES.length); setPreset(null)
      } else if (Math.abs(dx) < 12 && Math.abs(dy) < 12 && dt < 300) {
        const now = Date.now()
        if (now - (g.lastTap || 0) < 300) { setZoom(1); g.lastTap = 0 } else g.lastTap = now
      }
    }
    g.kind = null; g.vertical = false
  }

  // ── overlay geometry ──
  const box = (x, y, w, h) => {
    const G = { zoom, ...geomRef.current, mirror }   // live zoom + pan, TRACK included
    const [ax, ay] = videoToScreen(x, y, G), [bx, by] = videoToScreen(x + w, y + h, G)
    const l = Math.max(0, Math.min(ax, bx)), t = Math.max(0, Math.min(ay, by))
    const r = Math.min(1, Math.max(ax, bx)), b = Math.min(1, Math.max(ay, by))
    if (r <= l || b <= t) return null
    return { left: `${l * 100}%`, top: `${t * 100}%`, width: `${(r - l) * 100}%`, height: `${(b - t) * 100}%` }
  }

  const lastShot = shots[0]
  const watchUrl = cast.code ? `${location.origin}/?watch=${cast.code}` : ''

  return (
    <div style={{ position: 'fixed', inset: 0, background: '#000', overflow: 'hidden', fontFamily: FONT, color: '#e9f1ec' }}>
      <video ref={videoRef} muted playsInline autoPlay style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <video ref={video2Ref} muted playsInline autoPlay style={{ position: 'absolute', width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />

      {/* ══ STAGE ══ */}
      <div ref={stageRef} onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd}
        style={{ position: 'absolute', inset: 0, touchAction: 'none' }}>
        <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block' }} />

        {grid && (
          <svg style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}>
            {[33.33, 66.66].map(p => <line key={'v' + p} x1={`${p}%`} y1="0" x2={`${p}%`} y2="100%" stroke={color} strokeOpacity=".3" />)}
            {[33.33, 66.66].map(p => <line key={'h' + p} x1="0" y1={`${p}%`} x2="100%" y2={`${p}%`} stroke={color} strokeOpacity=".3" />)}
            <circle cx="50%" cy="50%" r="22" fill="none" stroke={color} strokeOpacity=".7" strokeWidth="1.5" />
            <line x1="50%" y1="calc(50% - 34px)" x2="50%" y2="calc(50% - 10px)" stroke={color} strokeOpacity=".8" />
          </svg>
        )}

        {/* motion boxes */}
        {!ai && !(track && trk.box) && motion.boxes.map((b, i) => {
          const s = box(b.x, b.y, b.w, b.h); if (!s) return null
          return <div key={i} style={{ position: 'absolute', ...s, border: `2px solid ${i ? `${color}99` : color}`, borderRadius: 4, pointerEvents: 'none', boxShadow: i ? 'none' : `0 0 12px ${color}88` }} />
        })}

        {/* TRACK reticle */}
        {track && trk.box && (() => {
          const s = box(trk.box.x, trk.box.y, trk.box.w, trk.box.h); if (!s) return null
          const c = trk.state === 'locked' ? '#ff3b5c' : '#ffb347', arm = 'max(14px, 22%)'
          const corner = (pos) => <span style={{ position: 'absolute', width: arm, height: arm, borderColor: c, borderStyle: 'solid', borderWidth: 0, ...pos }} />
          return (
            <div style={{ position: 'absolute', ...s, pointerEvents: 'none', filter: `drop-shadow(0 0 6px ${c})`, transition: 'all .1s linear' }}>
              {corner({ left: 0, top: 0, borderLeftWidth: 3, borderTopWidth: 3 })}
              {corner({ right: 0, top: 0, borderRightWidth: 3, borderTopWidth: 3 })}
              {corner({ left: 0, bottom: 0, borderLeftWidth: 3, borderBottomWidth: 3 })}
              {corner({ right: 0, bottom: 0, borderRightWidth: 3, borderBottomWidth: 3 })}
              <span style={{ position: 'absolute', left: '50%', top: '50%', width: 10, height: 10, marginLeft: -5, marginTop: -5, border: `2px solid ${c}`, borderRadius: '50%' }} />
              <span style={{ position: 'absolute', top: -24, left: 0, background: c, color: '#000', fontFamily: FONT, fontSize: 12, fontWeight: 800,
                padding: '2px 7px', borderRadius: 4, letterSpacing: 1, whiteSpace: 'nowrap' }}>{trk.state === 'locked' ? '⌖ LOCKED' : '⌖ HOLDING'}</span>
            </div>
          )
        })()}

        {/* AI detections */}
        {ai && dets.map((d, i) => {
          const s = box(d.x, d.y, d.w, d.h); if (!s) return null
          const c = d.label === 'person' ? '#ff4d6d' : '#ffd23f'
          return (
            <div key={i} style={{ position: 'absolute', ...s, border: `2.5px solid ${c}`, borderRadius: 5, pointerEvents: 'none', boxShadow: `0 0 14px ${c}77` }}>
              <span style={{ position: 'absolute', top: -26, left: -2, background: c, color: '#000', fontFamily: FONT,
                fontSize: 13, fontWeight: 800, padding: '3px 8px', borderRadius: 5, whiteSpace: 'nowrap', letterSpacing: .5 }}>
                {d.label.toUpperCase()} {Math.round(d.score * 100)}%
              </span>
            </div>
          )
        })}

        {dualOk && (
          <button onClick={() => setFacing(f => f === 'user' ? 'environment' : 'user')} aria-label="Swap cameras"
            style={{ position: 'absolute', left: '67%', top: '12%', width: '30%', aspectRatio: '3/4', background: 'transparent', border: 'none', padding: 0, zIndex: 5 }}>
            <span style={{ position: 'absolute', bottom: 6, left: '50%', transform: 'translateX(-50%)', fontFamily: FONT, fontSize: 11, fontWeight: 800,
              color: '#fff', background: 'rgba(0,0,0,.65)', borderRadius: 7, padding: '3px 8px', whiteSpace: 'nowrap' }}>⇄ TAP TO SWAP</span>
          </button>
        )}
        {flash && <div style={{ position: 'absolute', inset: 0, background: '#fff', opacity: .7, pointerEvents: 'none' }} />}
        {alertFlash && <div style={{ position: 'absolute', inset: 0, boxShadow: 'inset 0 0 0 6px #ff3b5c', pointerEvents: 'none' }} />}
      </div>

      {/* ══ CAMERA STATES ══ */}
      {glFail && (
        <Center>
          <div style={{ fontSize: 16, fontWeight: 700, color: '#ffb347' }}>GPU RENDERING UNAVAILABLE</div>
          <div style={{ fontSize: 13, opacity: .8, maxWidth: 300, textAlign: 'center', lineHeight: 1.5 }}>This browser does not support WebGL2. Try the latest Safari or Chrome.</div>
        </Center>
      )}
      {!glFail && error && (
        <Center>
          <div style={{ fontSize: 34 }}>📷</div>
          <div style={{ fontSize: 15, maxWidth: 310, textAlign: 'center', lineHeight: 1.55 }}>{error}</div>
          <Btn color={color} onClick={() => setAttempt(a => a + 1)}>↻ RETRY CAMERA</Btn>
        </Center>
      )}
      {!glFail && !error && (needsTap || !stream) && (
        <Center onClick={() => { videoRef.current?.play().then(() => setNeedsTap(false)).catch(() => {}); if (!stream) setAttempt(a => a + 1) }}>
          <div style={{ width: 88, height: 88, borderRadius: '50%', border: `3px solid ${color}`, display: 'grid', placeItems: 'center', fontSize: 34, color }}>▶</div>
          <div style={{ fontSize: 15, fontWeight: 700, color, letterSpacing: 2 }}>{stream ? 'TAP TO START' : 'STARTING CAMERA…'}</div>
        </Center>
      )}

      {/* ══ TOP STATUS ══ */}
      <div style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 20,
        padding: 'calc(env(safe-area-inset-top,0px) + 10px) 14px 14px',
        background: 'linear-gradient(to bottom, rgba(0,0,0,.92), rgba(0,0,0,.5) 65%, transparent)',
        display: 'flex', alignItems: 'center', gap: 12 }}>
        <img src="/icon.svg" alt="" style={{ width: 30, height: 30, borderRadius: 8, filter: `drop-shadow(0 0 8px ${color}66)` }} />
        <span style={{ fontFamily: DISPLAY, fontSize: 19, fontWeight: 900, color, letterSpacing: 3, textShadow: `0 0 16px ${color}77` }}>NVS</span>
        <span style={{ fontSize: 14, fontWeight: 700, color }}>{M.label}</span>
        <span style={{ flex: 1 }} />
        {recording && <Pill c="#ff4d4d" blink>● REC</Pill>}
        {sentry && <Pill c="#ff3b5c">🛡 ARMED</Pill>}
        {sr && <Pill c="#ffaaff">🔬 SR</Pill>}
        {dualOk && <Pill c="#c89bff">⧉ DUAL</Pill>}
        {cast.on && <Pill c="#5cd6ff">📡 {cast.viewers}</Pill>}
        {bsp > 0 && <Pill c="#ffd27a">GLARE {Math.round(bsp * 100)}</Pill>}
        {ai && <Pill c={aiState === 'ready' ? '#7dff9a' : '#ffd23f'} blink={aiState === 'loading' || aiState === 'warming'}>{aiState === 'ready' ? 'AI ✓' : aiState === 'failed' ? 'AI ✗' : aiState === 'warming' ? 'AI WARM' : 'AI …'}</Pill>}
        <span style={{ fontSize: 13, color: 'rgba(233,241,236,.8)' }}>{clock}</span>
      </div>

      {/* ══ READOUT CHIP ══ */}
      <div style={{ position: 'absolute', left: 14, zIndex: 20, bottom: 'calc(env(safe-area-inset-bottom,0px) + 318px)',
        display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Chip>EV {ev > 0 ? '+' : ''}{ev.toFixed(1)}</Chip>
        {agc && <Chip>AGC {expShow.toFixed(1)}×</Chip>}
        {zoom > 1.01 && <Chip>{zoom.toFixed(1)}×{hwZoom && hwZoom.value > 1.01 ? ' OPT' : ''}</Chip>}
        <Chip>{fps} FPS</Chip>
        {track && (trk.state === 'search'
          ? <Chip>⌖ SEARCHING FOR MOVEMENT</Chip>
          : <button onClick={() => { trackerRef.current.reset(); trkRef.current = { state: 'search', box: null }; setTrk(trkRef.current); say('Lock released — searching') }}
              style={{ background: 'rgba(255,59,92,.9)', color: '#000', border: 'none', borderRadius: 8, padding: '5px 10px', fontFamily: FONT, fontSize: 12, fontWeight: 800, letterSpacing: 1 }}>
              ⌖ {trk.state === 'locked' ? 'LOCKED' : 'HOLDING'} · TAP TO RELEASE</button>)}
        {gps && <Chip>📍 ±{Math.round(gps.acc)}m</Chip>}
        {sr && <Chip>🔬 {srFrames < 32 ? `SUPER-RES ${Math.round(srFrames / 32 * 100)}% · HOLD STILL` : 'SUPER-RES READY'}</Chip>}
      </div>

      {toast && (
        <div style={{ position: 'absolute', left: '50%', top: 'calc(env(safe-area-inset-top,0px) + 64px)', transform: 'translateX(-50%)',
          zIndex: 40, background: PANEL, border: `1.5px solid ${color}66`, borderRadius: 12, padding: '10px 16px',
          fontSize: 14, fontWeight: 700, color, whiteSpace: 'nowrap' }}>{toast}</div>
      )}

      {/* ══ DOCK ══ */}
      <div style={{ position: 'absolute', left: 0, right: 0, bottom: 0, zIndex: 20,
        paddingBottom: 'calc(env(safe-area-inset-bottom,0px) + 8px)',
        background: 'linear-gradient(to top, rgba(0,0,0,.97) 70%, rgba(0,0,0,.6) 88%, transparent)' }}>

        {/* mode wheel */}
        {lenses.length > 1 && (
          <div style={{ display: 'flex', gap: 8, justifyContent: 'center', padding: '0 0 10px' }}>
            {lenses.map(l => {
              const on = lensId ? lensId === l.deviceId : l.kind === 'wide'
              return (
                <button key={l.deviceId} onClick={() => { setLensId(l.deviceId); setZoom(1); say(`${l.label} lens`) }}
                  style={{ fontFamily: FONT, fontSize: 11, letterSpacing: 1.5, padding: '7px 14px', borderRadius: 999,
                    border: `1.5px solid ${on ? color : 'rgba(255,255,255,.18)'}`, color: on ? color : 'rgba(233,241,236,.7)',
                    background: on ? `${color}1c` : 'rgba(0,0,0,.42)' }}>{l.label}</button>
              )
            })}
          </div>
        )}
        <div style={{ display: 'flex', gap: 4, overflowX: 'auto', padding: '14px 12px 6px', scrollbarWidth: 'none' }}>
          {MODES.map((m, i) => (
            <button key={m.id} onClick={() => { setMode(i); setPreset(null) }} style={{
              flexShrink: 0, padding: '9px 14px', borderRadius: 10,
              background: i === mode ? `${m.color}22` : 'transparent',
              border: `1.5px solid ${i === mode ? m.color : 'transparent'}`,
              fontFamily: FONT, fontSize: i === mode ? 15 : 13, fontWeight: i === mode ? 800 : 600,
              color: i === mode ? m.color : 'rgba(233,241,236,.72)', letterSpacing: 1.2, whiteSpace: 'nowrap',
            }}>{m.label}</button>
          ))}
        </div>

        {/* shutter row */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 22px 12px' }}>
          <button onClick={() => setSheet('gallery')} style={{ width: 56, height: 56, borderRadius: 14, overflow: 'hidden',
            border: '2px solid rgba(255,255,255,.3)', background: '#111', padding: 0 }}>
            {lastShot ? <img src={lastShot.url} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
              : <span style={{ fontSize: 22 }}>🖼</span>}
          </button>
          <Round onClick={() => setFacing(f => f === 'user' ? 'environment' : 'user')} label="FLIP">⟲</Round>
          <button onClick={snap} aria-label="Capture" style={{ width: 82, height: 82, borderRadius: '50%', padding: 0,
            border: `4px solid ${color}`, background: 'transparent', display: 'grid', placeItems: 'center',
            boxShadow: `0 0 26px ${color}55` }}>
            <span style={{ width: 64, height: 64, borderRadius: '50%', background: color }} />
          </button>
          <Round onClick={() => recording ? stopRec() : startRec(false)} label={recording ? 'STOP' : 'VIDEO'} active={recording} c="#ff4d4d">
            {recording ? '■' : '●'}
          </Round>
          <Round onClick={toggleTorch} label="TORCH" active={torch} c="#ffd27a" dim={!torchOk}>🔦</Round>
        </div>

        {/* tool strip — two rows */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '0 12px' }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <Tool icon="⚙" label="SETTINGS" c={color} on onClick={() => setSheet('settings')} />
            <Tool icon="◎" label="AI" c="#7dff9a" on={ai} onClick={() => setAi(a => !a)} />
            <Tool icon="🛡" label="SENTRY" c="#ff3b5c" on={sentry} onClick={() => { setSentry(x => !x); say(sentry ? 'Sentry disarmed' : 'Sentry armed — records on motion') }} />
            <Tool icon="⧉" label="DUAL" c="#c89bff" on={dual} onClick={() => { setDual(d => !d); if (!dual) say('Starting second camera…') }} />
            <Tool icon="⌖" label="TRACK" c="#ff3b5c" on={track} onClick={() => {
              trackerRef.current.reset(); trkRef.current = { state: 'search', box: null }; setTrk(trkRef.current)
              setTrack(x => !x); say(track ? 'Tracking off' : 'Tracking — locks onto the first thing that moves')
            }} />
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Tool icon="🔬" label="SUPER-RES" c="#ffaaff" on={sr} onClick={() => { setSr(x => !x); if (!sr) say('Super-res — hold the phone still') }} />
            <Tool icon="🌑" label="STEALTH" c="#9aa4b2" onClick={() => setStealth(true)} />
            <Tool icon="◑" label="GLARE" c="#ffd27a" on={bsp > 0}
                  onClick={() => { const v = bsp > 0 ? 0 : 0.7; setBsp(v); say(v ? 'Headlight suppression on' : 'Headlight suppression off') }} />
            <Tool icon="📡" label="CAST" c="#5cd6ff" on={cast.on} onClick={() => setSheet('cast')} />
            <Tool icon="?" label="HELP" c={color} onClick={() => setSheet('help')} />
          </div>
        </div>
      </div>

      {stealth && <Stealth recording={recording} sentry={sentry} cast={cast.on} onWake={() => setStealth(false)} />}

      {/* ══ SETTINGS ══ */}
      {sheet === 'settings' && (
        <Sheet title="SETTINGS" color={color} onClose={() => setSheet(null)}>
          <Section color={color}>MISSION PRESETS</Section>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
            {PRESETS.map(p => (
              <Btn key={p.id} color={color} active={preset === p.id} onClick={() => applyPreset(p)} style={{ padding: '15px 8px', fontSize: 14 }}>
                {p.icon} {p.id}
              </Btn>
            ))}
          </div>

          <Section color={color}>IMAGE</Section>
          <Slider color={color} label="EXPOSURE" value={ev} min={-2} max={3} step={0.1} onChange={setEv} fmt={v => `${v > 0 ? '+' : ''}${v.toFixed(1)} EV`} />
          <Slider color={color} label="NOISE REDUCTION" value={denoise ?? M.denoise} min={0} max={0.95} step={0.05}
            onChange={setDenoise} fmt={v => denoise === null ? `AUTO ${Math.round(v * 100)}%` : `${Math.round(v * 100)}%`} />
          {denoise !== null && <Btn color={color} onClick={() => setDenoise(null)}>RESET NOISE TO AUTO</Btn>}
          <Slider color={color} label="NVG GRAIN" value={grain} min={0} max={1} step={0.05} onChange={setGrain}
                  fmt={v => v === 0 ? 'OFF' : `${Math.round(v * 100)}%`} />
          <div style={{ fontSize: 12.5, color: 'rgba(233,241,236,.62)', lineHeight: 1.5, padding: '0 4px 6px' }}>
            Phosphor texture added for the look of a real tube. At full strength it is louder than the
            sensor noise left after denoising, so turn it down if the picture looks grainy.
          </div>
          <Slider color={color} label="HEADLIGHT SUPPRESSION" value={bsp} min={0} max={1} step={0.05} onChange={setBsp}
                  fmt={v => v === 0 ? 'OFF' : `${Math.round(v * 100)}%`} />
          <div style={{ fontSize: 12.5, color: 'rgba(233,241,236,.62)', lineHeight: 1.5, padding: '0 4px 6px' }}>
            Splits the frame into the glare field and the detail riding on it, then compresses the glare
            and amplifies the detail — so oncoming headlights stop dominating and what is beside them stays readable.
            Exposure metering also ignores blown pixels while this is on.
          </div>
          <Slider color={color} label="ZOOM" value={zoom} min={1} max={8} step={0.1} onChange={setZoom} fmt={v => `${v.toFixed(1)}×`} />
          <Slider color={color} label="LOW-LIGHT ENHANCE" hint="Zero-DCE-style curve: lifts shadow detail without blowing out highlights"
            value={dce} min={0} max={0.5} step={0.01} onChange={setDce} fmt={v => v === 0 ? 'OFF' : `${Math.round(v * 200)}%`} />
          <Toggle color={color} label="SUPER-RESOLUTION" hint="Aligns and stacks frames on the GPU to recover real detail. Hold still." on={sr} onClick={() => setSr(x => !x)} c="#ffaaff" />
          <Toggle color={color} label="DUAL CAMERA" hint="Front + rear together, where the browser allows it" on={dual} onClick={() => setDual(d => !d)} c="#c89bff" />

          <Section color={color}>OVERLAYS</Section>
          <Toggle color={color} label="AI OBJECT DETECTION" hint="Names 80 object types. Downloads ~2MB once." on={ai} onClick={() => setAi(a => !a)} c="#7dff9a" />
          <Toggle color={color} label="ADAPTIVE RESOLUTION" hint="Holds the frame rate by trading resolution when the GPU is loaded, and climbs back when it frees up." on={adaptive} onClick={() => setAdaptive(a => !a)} c="#8ad6ff" />
          <Toggle color={color} label="AUTO EXPOSURE" hint="Measures the scene and normalises brightness so modes never blow out. Turn off for manual EV only." on={agc} onClick={() => setAgc(a => !a)} c="#ffe08a" />
          <Toggle color={color} label="EDGE HIGHLIGHT" hint="Outlines shapes in gold" on={edge} onClick={() => setEdge(e => !e)} c="#ffd23f" />
          <Toggle color={color} label="GRID & RETICLE" on={grid} onClick={() => setGrid(g => !g)} />

          <Section color={color}>SECURITY</Section>
          <Toggle color={color} label="SENTRY" hint="Auto-records 15s clips when motion or a person appears" on={sentry} onClick={() => setSentry(s => !s)} c="#ff3b5c" />
          <Slider color={color} label="MOTION SENSITIVITY" value={sens} min={0.1} max={1} step={0.05} onChange={setSens} fmt={v => `${Math.round(v * 100)}%`} />
          <Toggle color={color} label="ALERT SOUND" on={alerts} onClick={() => setAlerts(a => !a)} c="#ffb347" />

          <Section color={color}>CAPTURE</Section>
          <Toggle color={color} label="GEO-STAMP" hint="Burns UTC time + GPS into photos, stores a SHA-256 hash" on={stampOn} onClick={() => setStampOn(s => !s)} c="#4dffc3" />
          <Toggle color={color} label="SAVE TO VAULT" hint="Keeps photos & videos on this device after closing" on={vaultOn} onClick={() => setVaultOn(v => !v)} c="#4dffc3" />
          {storage && (
            <div style={{ fontSize: 13, color: 'rgba(233,241,236,.7)', padding: '2px 4px' }}>
              Storage used: {(storage.usage / 1048576).toFixed(1)} MB of {(storage.quota / 1073741824).toFixed(1)} GB
            </div>
          )}

          <Section color={color}>PERFORMANCE</Section>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr 1fr', gap: 8 }}>
            {QUALITY_ORDER.map(q => (
              <Btn key={q} color={color} active={quality === q} onClick={() => setQuality(q)} style={{ fontSize: 12, padding: '12px 4px' }}>{q}</Btn>
            ))}
          </div>
          <div style={{ fontSize: 12.5, color: 'rgba(233,241,236,.62)', lineHeight: 1.5, padding: '0 4px' }}>
            Sensor {camRes.w ? `${camRes.w}×${camRes.h} (${resLabel(camRes.w, camRes.h)})` : '—'}
            {camRes.w ? ` · ${(usablePixels(camRes.w, camRes.h, renderRes.w / renderRes.h || 0.46) / 1e6).toFixed(1)}MP usable after crop` : ''}
            {shotRes ? ` · last photo ${shotRes.w}×${shotRes.h}` : ''} · rendering {renderRes.w ? `${renderRes.w}×${renderRes.h}` : '—'}{adaptive && govScale < 0.995 ? ` (${Math.round(govScale * 100)}%)` : ''} at {fps} FPS · {rendererRef.current?.halfFloat ? 'high-precision' : 'standard'} GPU buffers.
            Photos are rendered at the sensor's full crop resolution, not the on-screen buffer. Choose SAVER on older phones or to save battery.
          </div>
        </Sheet>
      )}

      {/* ══ GALLERY ══ */}
      {sheet === 'gallery' && (
        <Gallery color={color} shots={shots} clips={clips} onClose={() => setSheet(null)} onOpen={setViewer}
          onDeleteShot={async s => { setShots(x => x.filter(y => y.ts !== s.ts)); await vault.del('shots', s.ts) }}
          onDeleteClip={async c => { setClips(x => x.filter(y => y.ts !== c.ts)); await vault.del('clips', c.ts) }} />
      )}

      {viewer && (
        <div style={{ position: 'fixed', inset: 0, zIndex: 120, background: '#000', display: 'flex', flexDirection: 'column' }}>
          <img src={viewer.url} alt="" style={{ flex: 1, minHeight: 0, objectFit: 'contain', width: '100%' }} />
          <div style={{ padding: '14px 16px calc(env(safe-area-inset-bottom,0px) + 16px)', background: PANEL, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ fontSize: 13, color: 'rgba(233,241,236,.8)' }}>{viewer.utc} · {viewer.mode}</div>
            {viewer.hash && <div style={{ fontSize: 11, color: 'rgba(233,241,236,.55)', wordBreak: 'break-all' }}>SHA-256 {viewer.hash}</div>}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 8 }}>
              <Btn color={color} onClick={async () => { if (!(await shareBlob(await dataUrlToBlob(viewer.url), `nvs-${viewer.ts}.jpg`, `NVS ${viewer.utc}`))) download(viewer.url, `nvs-${viewer.ts}.jpg`) }}>SHARE</Btn>
              <Btn color={color} onClick={() => download(viewer.url, `nvs-${viewer.ts}.jpg`)}>SAVE</Btn>
              <Btn color={color} onClick={() => setViewer(null)}>CLOSE</Btn>
            </div>
          </div>
        </div>
      )}

      {/* ══ CAST ══ */}
      {sheet === 'cast' && (
        <Sheet title="REMOTE CAST" color={color} onClose={() => setSheet(null)}>
          <div style={{ fontSize: 14, lineHeight: 1.6, color: 'rgba(233,241,236,.85)' }}>
            Stream this processed view live to another device — peer-to-peer, no server, no account.
          </div>
          {!cast.on ? (
            <Btn color="#5cd6ff" onClick={startCast} style={{ padding: '16px', fontSize: 15 }}>📡 START CASTING</Btn>
          ) : (
            <>
              <div style={{ textAlign: 'center', padding: '18px', borderRadius: 16, border: '1.5px solid #5cd6ff66', background: 'rgba(92,214,255,.08)' }}>
                <div style={{ fontSize: 13, color: 'rgba(233,241,236,.7)', letterSpacing: 2 }}>CAST CODE</div>
                <div style={{ fontFamily: DISPLAY, fontSize: 46, fontWeight: 900, color: '#5cd6ff', letterSpacing: 10, margin: '6px 0' }}>{cast.code}</div>
                <div style={{ fontSize: 13, color: '#5cd6ff' }}>
                  {cast.status === 'failed' ? 'Could not reach the relay — tap RETRY'
                    : cast.status === 'connecting' ? 'Connecting…'
                    : cast.viewers ? `${cast.viewers} watching` : 'Waiting for a viewer'}
                  {cast.via && cast.status !== 'failed' ? ` · via ${cast.via}` : ''}
                </div>
              </div>
              <div style={{ fontSize: 13.5, lineHeight: 1.6, color: 'rgba(233,241,236,.85)' }}>
                On the other device, open:<br />
                <span style={{ color: '#5cd6ff', wordBreak: 'break-all' }}>{watchUrl}</span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <Btn color="#5cd6ff" onClick={() => { navigator.clipboard?.writeText(watchUrl); say('Link copied') }}>COPY LINK</Btn>
                {cast.status === 'failed' && cast.error && (
                  <div style={{ fontSize: 12, opacity: .7, wordBreak: 'break-word', margin: '2px 0 8px' }}>{cast.error}</div>
                )}
                <div style={{ display: 'flex', gap: 10 }}>
                  {cast.status === 'failed' && (
                    <Btn color="#5cd6ff" onClick={() => { stopCast(); setTimeout(startCast, 60) }}>RETRY</Btn>
                  )}
                  <Btn color="#5cd6ff" danger onClick={stopCast}>STOP</Btn>
                </div>
              </div>
            </>
          )}
        </Sheet>
      )}

      {/* ══ HELP ══ */}
      {sheet === 'help' && (
        <Sheet title="FIELD GUIDE" color={color} onClose={() => setSheet(null)}>
          {[
            ['Track', 'Tap TRACK. The first thing that moves gets a red reticle, and the view zooms in and pans to keep it centred while it moves. If it stops or hides, the reticle holds for about 3 seconds. Tap the LOCKED chip to release it and lock onto something else.'],
            ['Gestures', 'Swipe left/right on the view to change mode. Swipe up/down to change exposure. Pinch to zoom. Double-tap to reset zoom.'],
            ['Seeing in the dark', 'Use NIGHT and raise exposure. Noise reduction blends recent frames on the GPU — hold steady for the cleanest image. For stars and extreme darkness use ASTRO and brace the phone.'],
            ['Thermal modes', 'THERMAL, WHT-HOT, BLK-HOT, RAINBOW and ARCTIC map brightness to false color. Phone cameras see light, not heat — these are visualizations, not real thermal imaging.'],
            ['AI detection', 'Turn on AI to name objects (person, car, dog…) with confidence scores. The model downloads once, then works offline.'],
            ['Super-resolution', 'Turn on SUPER-RES and hold still. Each frame is aligned to the first on the GPU, then averaged and sharpened, so detail builds up and noise cancels out. The chip shows progress; moving too far restarts the stack.'],
            ['Headlight suppression', 'GLARE splits the image into the slow-moving glare field and the fine detail on top of it, then compresses the glare and amplifies the detail. Oncoming headlights stop blowing out the frame and what sits beside them stays readable. Exposure metering ignores blown pixels while it is on. Tune the strength in SETTINGS.'],
            ['Stealth', 'STEALTH blacks out the screen so it emits no light, while the camera, sentry, recording and cast keep running. Double-tap anywhere to wake.'],
            ['Dual camera', 'DUAL shows front and rear together, with the second camera as an inset that is included in photos, videos and casts. Tap the inset to swap. Works where the browser allows two cameras at once (Chrome on many Android phones). Safari on iPhone stops the first camera when a second opens, so there DUAL will tell you and fall back to FLIP. Native apps like Snapchat use iOS multi-camera APIs that websites cannot reach.'],
            ['Sentry', 'Arm SENTRY and set the phone down. Motion or a person triggers an alert and a 15-second clip that extends while activity continues.'],
            ['Evidence', 'GEO-STAMP burns UTC time and GPS into every photo and stores a SHA-256 hash, so you can later prove the image was not altered.'],
            ['Your data', 'Photos and videos stay on this device in the vault. Nothing is uploaded. Cast is direct device-to-device.'],
            ['Offline', 'Add to Home Screen. After the first load the app runs with no signal.'],
          ].map(([t, b]) => (
            <div key={t} style={{ padding: '15px 16px', borderRadius: 14, background: 'rgba(255,255,255,.05)', border: '1.5px solid rgba(255,255,255,.1)' }}>
              <div style={{ fontSize: 15, fontWeight: 800, color, marginBottom: 6 }}>{t}</div>
              <div style={{ fontSize: 14, lineHeight: 1.6, color: 'rgba(233,241,236,.85)' }}>{b}</div>
            </div>
          ))}
        </Sheet>
      )}
    </div>
  )
}

function hexRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255] }

function Stealth({ recording, sentry, cast, onWake }) {
  const last = useRef(0)
  const tap = () => { const n = Date.now(); if (n - last.current < 350) onWake(); last.current = n }
  return (
    <div onClick={tap} style={{ position: 'fixed', inset: 0, zIndex: 300, background: '#000', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 14 }}>
      <div style={{ fontFamily: FONT, fontSize: 12, letterSpacing: 3, color: 'rgba(120,255,160,.14)' }}>STEALTH · DOUBLE-TAP TO WAKE</div>
      <div style={{ display: 'flex', gap: 16, fontFamily: FONT, fontSize: 11, letterSpacing: 2 }}>
        {recording && <span style={{ color: 'rgba(255,80,80,.3)', animation: 'blink 1.6s steps(1) infinite' }}>● REC</span>}
        {sentry && <span style={{ color: 'rgba(255,60,90,.26)' }}>ARMED</span>}
        {cast && <span style={{ color: 'rgba(92,214,255,.26)' }}>CASTING</span>}
      </div>
    </div>
  )
}

// ── small pieces ───────────────────────────────────────────────────────────
function Center({ children, onClick }) {
  return (
    <div onClick={onClick} style={{ position: 'absolute', inset: 0, zIndex: 15, display: 'flex', flexDirection: 'column',
      alignItems: 'center', justifyContent: 'center', gap: 16, background: 'rgba(0,0,0,.82)', cursor: onClick ? 'pointer' : 'default' }}>
      {children}
    </div>
  )
}
function Pill({ c, children, blink }) {
  return <span style={{ fontSize: 12.5, fontWeight: 800, color: c, border: `1.5px solid ${c}88`, borderRadius: 8, padding: '4px 8px',
    whiteSpace: 'nowrap', animation: blink ? 'blink 1s steps(1) infinite' : 'none' }}>{children}</span>
}
function Chip({ children }) {
  return <span style={{ fontSize: 13, fontWeight: 700, color: '#e9f1ec', background: 'rgba(0,0,0,.72)', border: '1px solid rgba(255,255,255,.2)',
    borderRadius: 9, padding: '6px 10px' }}>{children}</span>
}
function Round({ children, onClick, label, active, c = '#e9f1ec', dim }) {
  return (
    <button onClick={onClick} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 5, background: 'transparent', border: 'none', opacity: dim ? .45 : 1 }}>
      <span style={{ width: 52, height: 52, borderRadius: '50%', display: 'grid', placeItems: 'center', fontSize: 21,
        color: active ? '#041008' : c, background: active ? c : 'rgba(255,255,255,.1)', border: `1.5px solid ${active ? c : 'rgba(255,255,255,.25)'}` }}>{children}</span>
      <span style={{ fontFamily: FONT, fontSize: 11, fontWeight: 700, letterSpacing: 1, color: active ? c : 'rgba(233,241,236,.85)' }}>{label}</span>
    </button>
  )
}

// The <video> mounts only when tapped: 59 players at once (a real vault) ran
// iOS out of memory. flexShrink 0: inside the Sheet's flex scroller the
// cards were squashed to hairlines, so the list looked empty.
function ClipCard({ clip, color, onDelete }) {
  const [url, setUrl] = useState(null)
  useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])
  const play = () => setUrl(u => u || URL.createObjectURL(clip.blob))
  const share = async () => {
    if (await shareBlob(clip.blob, clipName(clip), 'NVS clip')) return
    const u = URL.createObjectURL(clip.blob); download(u, clipName(clip)); setTimeout(() => URL.revokeObjectURL(u), 60000)
  }
  return (
    <div style={{ flexShrink: 0, borderRadius: 14, overflow: 'hidden', border: '1.5px solid rgba(255,255,255,.12)', background: 'rgba(255,255,255,.04)' }}>
      {url
        ? <video src={url} controls autoPlay playsInline style={{ width: '100%', display: 'block', background: '#000' }} />
        : <button onClick={play} aria-label="Play clip" style={{ width: '100%', aspectRatio: '16/9', display: 'grid', placeItems: 'center',
            background: '#000', border: 'none', color, fontSize: 30 }}>▶</button>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px' }}>
        <div style={{ flex: 1, fontSize: 13 }}>
          <div style={{ fontWeight: 700, color: clip.auto ? '#ff3b5c' : color }}>{clip.auto ? '🛡 SENTRY' : '● MANUAL'} · {clip.mode}</div>
          <div style={{ color: 'rgba(233,241,236,.6)', fontSize: 12 }}>{new Date(clip.ts).toLocaleString()} · {clip.dur}s · {(clip.size / 1048576).toFixed(1)}MB</div>
        </div>
        <Btn color={color} onClick={share} style={{ padding: '8px 12px' }}>⤴</Btn>
        <Btn color={color} danger onClick={() => onDelete(clip)} style={{ padding: '8px 12px' }}>✕</Btn>
      </div>
    </div>
  )
}

function Gallery({ color, shots, clips, onClose, onOpen, onDeleteShot, onDeleteClip }) {
  const [tab, setTab] = useState('photos')
  return (
    <Sheet title="GALLERY" color={color} onClose={onClose}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
        <Btn color={color} active={tab === 'photos'} onClick={() => setTab('photos')}>PHOTOS ({shots.length})</Btn>
        <Btn color={color} active={tab === 'videos'} onClick={() => setTab('videos')}>VIDEOS ({clips.length})</Btn>
      </div>
      {tab === 'photos' && (shots.length === 0
        ? <Empty>No photos yet. Tap the shutter.</Empty>
        : <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3,1fr)', gap: 6 }}>
            {shots.map(s => (
              <div key={s.ts} style={{ position: 'relative', aspectRatio: '1', borderRadius: 10, overflow: 'hidden', background: '#111' }}>
                <img src={s.url} alt="" onClick={() => onOpen(s)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                <button onClick={() => onDeleteShot(s)} style={{ position: 'absolute', top: 4, right: 4, width: 28, height: 28, borderRadius: 8,
                  background: 'rgba(0,0,0,.75)', border: '1px solid rgba(255,90,90,.6)', color: '#ff7a7a', fontSize: 13 }}>✕</button>
              </div>
            ))}
          </div>)}
      {tab === 'videos' && (clips.length === 0
        ? <Empty>No videos yet. Tap VIDEO or arm SENTRY.</Empty>
        : <>
            <SaveAll color={color} clips={clips} />
            {clips.map(c => <ClipCard key={c.ts} clip={c} color={color} onDelete={onDeleteClip} />)}
          </>)}
    </Sheet>
  )
}
function Empty({ children }) {
  return <div style={{ padding: '34px 10px', textAlign: 'center', fontSize: 14, color: 'rgba(233,241,236,.6)' }}>{children}</div>
}
