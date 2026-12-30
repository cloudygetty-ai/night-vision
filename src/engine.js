// ═════════════════════════════════════════════════════════════════════════
// NVS-15 ENGINE — cheap CPU-side services (everything heavy lives in gl.js)
// ═════════════════════════════════════════════════════════════════════════


// ── LENSES ────────────────────────────────────────────────────────────────
// Digital zoom can only divide up detail the sensor already gave us. A phone
// with several back cameras has real optical magnification sitting unused:
// selecting the telephoto by deviceId gives a zoomed view at FULL sensor
// resolution instead of a magnified crop.
//
// The label is all the web exposes — it does not say the telephoto's factor,
// so we never silently remap the zoom slider onto it (the framing would jump
// by an unknown amount). The lenses are offered as a choice instead.
const LENS_PATTERNS = [
  { kind: 'ultrawide', re: /ultra[\s-]?wide/i, order: 0, label: 'ULTRA' },
  { kind: 'tele', re: /tele(photo)?/i, order: 2, label: 'TELE' },
  { kind: 'wide', re: /(^|[^a-z])(wide|back|rear|main|standard)([^a-z]|$)/i, order: 1, label: 'WIDE' },
]

// Turn enumerateDevices output into the distinct back lenses we can select.
export function classifyLenses(devices = [], facing = 'environment') {
  const front = facing === 'user'
  const out = []
  for (const d of devices) {
    if (d.kind !== 'videoinput') continue
    const label = d.label || ''
    const isFront = /front|face|selfie|user/i.test(label)
    if (front !== isFront) continue
    // a "dual"/"triple" device is a virtual camera the browser cannot steer;
    // picking it gives no control over which lens is used
    if (/dual|triple|virtual/i.test(label)) continue
    const m = LENS_PATTERNS.find(p => p.re.test(label))
    if (!m) continue
    if (out.some(o => o.kind === m.kind)) continue
    out.push({ deviceId: d.deviceId, kind: m.kind, order: m.order, label: m.label, raw: label })
  }
  out.sort((a, b) => a.order - b.order)
  // one lens is not a choice
  return out.length > 1 ? out : []
}

// A track's own zoom capability is true sensor zoom where it exists (mostly
// Android). Returns what to request, or null when the camera has none.
export function hardwareZoom(caps = {}, want = 1) {
  const z = caps.zoom
  if (!z || typeof z.max !== 'number' || z.max <= (z.min ?? 1)) return null
  const min = z.min ?? 1
  const step = z.step || 0
  let v = Math.min(z.max, Math.max(min, want))
  if (step > 0) v = min + Math.round((v - min) / step) * step
  v = Math.min(z.max, Math.max(min, v))
  return { value: v, remaining: Math.max(1, want / Math.max(v, 1e-6)) }
}

// ── SENSOR MODE SELECTION ─────────────────────────────────────────────────
// The camera hands us landscape frames; the app cover-crops them to a portrait
// screen, so most of a 16:9 frame's width is thrown away. What matters is not
// the sensor's headline resolution but the pixels that survive that crop:
//   4K 16:9  3840x2160 -> 996x2160  = 2.15MP usable
//   12MP 4:3 4032x3024 -> 1395x3024 = 4.22MP usable
// Asking for "4K" therefore costs roughly half the real detail on a phone.
export const ASPECTS = [[4, 3], [3, 2], [16, 10], [16, 9]]

// Pixels that survive a cover-crop of srcW x srcH into a frame of aspect
// `displayAspect` (width / height).
export function usablePixels(srcW, srcH, displayAspect) {
  if (!srcW || !srcH || !displayAspect) return 0
  const srcAspect = srcW / srcH
  // cover: scale until both axes are filled, then crop the overflowing one
  const w = srcAspect > displayAspect ? srcH * displayAspect : srcW
  const h = srcAspect > displayAspect ? srcH : srcW / displayAspect
  return Math.round(w) * Math.round(h)
}

// Candidate capture modes ranked by usable detail, best first. Capabilities
// give ranges rather than a mode list, so we probe standard aspect ratios at
// the sensor's maximum and let the camera snap to its nearest real mode.
export function rankCameraModes(caps = {}, displayAspect = 9 / 16, opts = {}) {
  const maxW = caps.width?.max || opts.fallbackW || 1920
  const maxH = caps.height?.max || opts.fallbackH || 1080
  const cap = Math.max(maxW, maxH)
  const seen = new Set(), out = []
  for (const [aw, ah] of ASPECTS) {
    // longest edge at the sensor maximum, in this aspect ratio
    let w = cap, h = Math.round((cap * ah) / aw)
    if (h > Math.max(maxW, maxH)) { h = Math.max(maxW, maxH); w = Math.round((h * aw) / ah) }
    // cameras report landscape; keep width the long edge
    if (w < h) { const t = w; w = h; h = t }
    if (w > maxW && maxW >= maxH) w = maxW
    if (h > maxH && maxH >= maxW) h = maxH
    const key = w + 'x' + h
    if (seen.has(key) || w < 320 || h < 240) continue
    seen.add(key)
    out.push({ width: w, height: h, aspect: `${aw}:${ah}`, usable: usablePixels(w, h, displayAspect) })
  }
  return out.sort((a, b) => b.usable - a.usable)
}

// The resolution a still should be rendered at: every pixel the sensor really
// offers in the current framing, with no upscaling beyond it.
export function captureSize(previewW, previewH, srcW, srcH, zoom = 1, maxPixels = 24e6) {
  if (!previewW || !previewH || !srcW || !srcH) return { w: previewW || 2, h: previewH || 2, upscaled: false }
  const a = previewW / previewH
  const srcAspect = srcW / srcH
  // the crop rectangle actually sampled, shrinking further as zoom increases
  const cropW = (srcAspect > a ? srcH * a : srcW) / Math.max(1, zoom)
  const cropH = (srcAspect > a ? srcH : srcW / a) / Math.max(1, zoom)
  // Anchor to the sensor's real crop height, then derive width from it:
  // deriving height from a rounded width loses a pixel off the true size.
  let h = Math.round(Math.max(cropH, previewH)), w = Math.round(h * a)
  if (w * h > maxPixels) {
    const k = Math.sqrt(maxPixels / (w * h))
    w = Math.floor(w * k); h = Math.floor(h * k)          // floor: rounding up re-breaches the cap
    while (w * h > maxPixels && h > 2) { h -= 1; w = Math.floor(h * a) }
  }
  return { w: Math.max(2, w), h: Math.max(2, h), upscaled: h > cropH + 1 }
}

// ── AI DETECTOR BOOTSTRAP ─────────────────────────────────────────────────
// Runs on the WASM backend, never WebGL. TF.js's WebGL backend would create a
// SECOND GL context on the page; with the renderer already holding large
// half-float ping-pong buffers, iOS evicts one of them under memory pressure
// and whichever context loses is dead — which looked like the camera freezing
// the moment AI was switched on. WASM keeps the GPU entirely for rendering.
export const TF_WASM_CDN = 'https://cdn.jsdelivr.net/npm/@tensorflow/tfjs-backend-wasm@4.22.0/dist/'

export async function initDetector(importers, opts = {}) {
  const { tfjs, wasm, coco, converter } = importers
  const tf = await tfjs()
  if (converter) await converter()          // coco-ssd needs the graph executor
  const w = await wasm()
  if (w.setWasmPaths) w.setWasmPaths(opts.wasmPath || TF_WASM_CDN)
  // Select the backend BEFORE tf.ready(): ready() initialises whatever is
  // current, and the default is webgl — which is what we must never touch.
  try {
    await tf.setBackend('wasm')
    await tf.ready()
  } catch {
    await tf.setBackend('cpu')          // slow but will not fight the renderer
    await tf.ready()
  }
  const model = await (await coco()).load({ base: 'lite_mobilenet_v2' })
  return { model, backend: tf.getBackend() }
}

// First inference compiles kernels and allocates buffers — hundreds of ms of
// blocking work. Do it once here, on a dummy frame, so it never lands on a
// live frame and stalls the render loop.
export async function warmup(model, makeCanvas) {
  const c = makeCanvas(320, 240)
  try { await model.detect(c, 1, 0.9) } catch { /* warmup is best-effort */ }
  return true
}

// ── AUTO EXPOSURE (AGC) ───────────────────────────────────────────────────
// The mode shaders used to hard-code a fixed boost (NIGHT was l * 2.4), which
// clips to flat colour the moment the scene is not near-black. Instead we
// measure the frame and hand the shader a normalising multiplier.
//
// Uses a MEDIAN, not a mean: a streetlight or torch reflection drags a mean
// upward and makes the shader crush the whole scene to black.
export const AGC_TARGET = 0.34, AGC_MIN = 0.35, AGC_MAX = 12

export const BLOWN = 236          // a headlight core sits here; it carries no detail

// Fraction of the frame occupied by sources bright enough to be a lamp.
export function glareLoad(luma, cutoff = BLOWN) {
  if (!luma || !luma.length) return 0
  let n = 0
  for (let i = 0; i < luma.length; i++) if (luma[i] >= cutoff) n++
  return n / luma.length
}

export function autoExposure(luma, prev = 1, rate = 0.12, target = AGC_TARGET, opts = {}) {
  if (!luma || !luma.length) return prev
  const step = Math.max(1, (luma.length / 4096) | 0)
  let s = []
  for (let i = 0; i < luma.length; i += step) s.push(luma[i])
  // With bright-source protection on, meter the scene we actually want to see:
  // drop blown pixels before measuring, so an oncoming headlight cannot pull
  // the whole frame down. Keep them if that is nearly all there is.
  if (opts.bsp) {
    const kept = s.filter(v => v < (opts.cutoff || BLOWN))
    if (kept.length > s.length * 0.25) s = kept
  }
  s.sort((a, b) => a - b)
  const med = s[(s.length * 0.5) | 0] / 255
  // Guard on the 90th percentile, not the 98th: a lamp or torch reflection
  // occupies a few percent of pixels, and guarding on the extreme tail let a
  // single bright spot crush exposure for the whole dark frame.
  const hi = s[(s.length * 0.90) | 0] / 255
  let want = target / Math.max(med, 0.004)
  // only pull back once a broad area (not just the tail) would blow out
  const ceiling = opts.bsp ? 2.6 : 2.0     // BSP compresses highlights downstream
  if (hi * want > ceiling) want = Math.min(want, ceiling / Math.max(hi, 0.02))
  want = Math.min(AGC_MAX, Math.max(AGC_MIN, want))
  const r = Math.min(1, Math.max(0.01, rate))
  const next = prev + (want - prev) * r                // temporal smoothing
  return Math.min(AGC_MAX, Math.max(AGC_MIN, next))
}

// ── ADAPTIVE QUALITY GOVERNOR ─────────────────────────────────────────────
// Full-sensor rendering is worth it only while the GPU keeps up. Rather than
// forcing the user to pick a tier, scale the render buffer toward a target
// frame rate: back off fast when frames are being dropped, recover slowly so
// the resolution does not visibly pump.
export const GOV_MIN = 0.45, GOV_MAX = 1, GOV_TARGET = 30

export function qualityGovernor(fps, scale = 1, target = GOV_TARGET, opts = {}) {
  const down = opts.down ?? 0.90, up = opts.up ?? 1.03
  const lo = opts.lo ?? target * 0.94         // below this, shrink
  const hi = opts.hi ?? target * 1.02         // above this, grow
  if (!Number.isFinite(fps) || fps <= 0) return clampScale(scale)
  let next = scale
  if (fps < lo) next = scale * (fps < target * 0.55 ? down * down : down)
  else if (fps > hi && scale < GOV_MAX) next = scale * up
  return clampScale(next)
}
const clampScale = v => Math.min(GOV_MAX, Math.max(GOV_MIN, Math.round(v * 1000) / 1000))

// GPU memory headroom. Two RGBA16F ping-pong buffers cost w*h*8*2 bytes; at
// full sensor resolution that is tens of MB, and a second consumer (an ML
// backend, a PIP stream) can tip the browser into evicting a GL context —
// which presents to the user as the camera freezing. Cap the buffer when
// other consumers are active.
export const GPU_BUDGET_MP = 3.2

export function memoryScale(baseScale, { ai = false, dual = false, recording = false } = {}) {
  let k = baseScale
  if (ai) k *= 0.8
  if (dual) k *= 0.9
  if (recording) k *= 0.95
  return Math.min(1, Math.max(0.35, Math.round(k * 1000) / 1000))
}

// ── RESOLUTION: pure helpers (unit-tested in tests/resolution.test.mjs) ────
// Quality ladder: long-edge pixel cap for the render target.
export const QUALITY_CAP = { ULTRA: 4096, HIGH: 2560, BALANCED: 1600, SAVER: 1100 }
export const QUALITY_DPR = { ULTRA: 3, HIGH: 2.5, BALANCED: 2, SAVER: 1.5 }

// Size the WebGL drawing buffer. Never render above the source resolution
// (pure upscale costs GPU and adds nothing) unless super-res is stacking
// frames, which genuinely creates detail beyond one frame.
export function fitCanvas(cssW, cssH, dpr, quality = 'HIGH', srcW = 0, srcH = 0, sr = false, scale = 1) {
  const cap = QUALITY_CAP[quality] || QUALITY_CAP.HIGH
  const d = Math.min(Math.max(dpr || 1, 1), QUALITY_DPR[quality] || 2)
  const k = Math.min(1, Math.max(0.3, scale || 1))     // governor
  let w = Math.round(cssW * d * k), h = Math.round(cssH * d * k)
  // Bound by the detail that SURVIVES the cover-crop, not by the sensor's
  // headline size: cropping a landscape frame to a portrait screen discards
  // most of its width, so the raw long edge overstates what is really there.
  let srcLong = 0
  if (srcW && srcH) {
    const a = (cssW || 1) / (cssH || 1), sa = srcW / srcH
    const cw = sa > a ? srcH * a : srcW
    const ch = sa > a ? srcH : srcW / a
    srcLong = Math.max(cw, ch)
  }
  // super-res stacks frames, which does create detail beyond one frame
  const ceiling = srcLong ? Math.round(srcLong * (sr ? 1.5 : 1)) : cap
  const limit = Math.min(cap, ceiling)
  const long = Math.max(w, h)
  if (long > limit) { const k = limit / long; w = Math.round(w * k); h = Math.round(h * k) }
  return { w: Math.max(2, w), h: Math.max(2, h), dpr: d }
}

// Bitrate scaled to pixel count — 6 Mbps is fine at 1080p and mush at 4K.
export function pickBitrate(w, h, fps = 30) {
  const bpp = 0.10                                   // bits per pixel per frame
  return Math.round(Math.min(120e6, Math.max(4e6, w * h * fps * bpp)))
}

export function resLabel(w, h) {
  const long = Math.max(w, h)
  if (long >= 3400) return '4K'
  if (long >= 2500) return 'QHD'
  if (long >= 1800) return 'FHD'
  if (long >= 1200) return 'HD'
  return `${long}p`
}

// ── MOTION DETECTION ──────────────────────────────────────────────────────
// analyzeMotion is pure (arrays in, boxes out) so it can be unit-tested.
//  1. adaptive threshold from the frame's own noise floor
//  2. 20×10 cell occupancy grid
//  3. morphological close (dilate → erode) to merge a target split across cells
//  4. 8-connected labelling, tight pixel-accurate bounds
//  5. camera-pan suppression when the whole grid lights up
export const MOTION_W = 160, MOTION_H = 90, CELL_W = 8, CELL_H = 9
export const GRID_X = MOTION_W / CELL_W, GRID_Y = MOTION_H / CELL_H   // 20 × 10

export function analyzeMotion(cur, prev, sensitivity = 0.6, opts = {}) {
  const W = opts.W || MOTION_W, H = opts.H || MOTION_H
  const CW = opts.CW || CELL_W, CH = opts.CH || CELL_H
  const GX = W / CW, GY = H / CH
  const n = W * H

  // Noise floor from a LOW PERCENTILE of the frame difference, not the mean:
  // a large moving object (or a pan) inflates the mean and would otherwise
  // raise the threshold high enough to hide the very thing we want to see.
  const samp = []
  for (let i = 0; i < n; i += 7) samp.push(Math.abs(cur[i] - prev[i]))
  samp.sort((a, b) => a - b)
  const p = q => samp[Math.min(samp.length - 1, Math.floor(samp.length * q))]
  const floor20 = p(0.20), mid = p(0.5)
  const thr = Math.max(6, floor20 * 2.0 + 5 + (1 - sensitivity) * 30)

  const diff = new Uint8Array(n)
  const cells = new Uint16Array(GX * GY)
  let changed = 0
  for (let y = 0; y < H; y++) {
    const row = y * W, cy = (y / CH) | 0
    for (let x = 0; x < W; x++) {
      if (Math.abs(cur[row + x] - prev[row + x]) > thr) {
        diff[row + x] = 1; changed++; cells[cy * GX + ((x / CW) | 0)]++
      }
    }
  }

  const need = CW * CH * (0.10 + (1 - sensitivity) * 0.18)
  let on = new Uint8Array(GX * GY)
  for (let i = 0; i < cells.length; i++) on[i] = cells[i] >= need ? 1 : 0
  const activeCells = on.reduce((a, b) => a + b, 0)

  // a pan or shake lights up nearly everything — not a target
  // Pan/shake vs. a large subject: both change a lot of pixels, but a pan
  // changes them EVERYWHERE while a subject changes one region. Judge by
  // spatial spread across rows and columns, not by raw area.
  const frac = changed / n
  const colUsed = new Uint8Array(GX), rowUsed = new Uint8Array(GY)
  for (let i = 0; i < on.length; i++) if (on[i]) { colUsed[i % GX] = 1; rowUsed[(i / GX) | 0] = 1 }
  const cols = colUsed.reduce((a, b) => a + b, 0), rows = rowUsed.reduce((a, b) => a + b, 0)
  const spread = cols >= GX * 0.8 && rows >= GY * 0.8
  if (activeCells > GX * GY * 0.6 || (spread && activeCells > GX * GY * 0.35) || (mid > thr && spread))
    return { frac, boxes: [], panning: true }

  const morph = (src, grow) => {
    const out = new Uint8Array(src.length)
    for (let y = 0; y < GY; y++) for (let x = 0; x < GX; x++) {
      let hit = grow ? 0 : 1
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy
        const v = (nx < 0 || ny < 0 || nx >= GX || ny >= GY) ? 0 : src[ny * GX + nx]
        if (grow) hit |= v; else hit &= v
      }
      out[y * GX + x] = hit
    }
    return out
  }
  on = morph(morph(on, true), false)   // close: bridges a target split across cells

  const seen = new Uint8Array(GX * GY), boxes = []
  for (let s0 = 0; s0 < on.length; s0++) {
    if (!on[s0] || seen[s0]) continue
    const stack = [s0]; seen[s0] = 1
    const members = []
    while (stack.length) {
      const k = stack.pop(); members.push(k)
      const x = k % GX, y = (k / GX) | 0
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy
        if (nx < 0 || ny < 0 || nx >= GX || ny >= GY) continue
        const nk = ny * GX + nx
        if (on[nk] && !seen[nk]) { seen[nk] = 1; stack.push(nk) }
      }
    }
    if (members.length < 2) continue                       // single cell = noise

    // tighten to the actual changed pixels inside the cell cluster
    let x0 = W, y0 = H, x1 = -1, y1 = -1, hits = 0
    for (const k of members) {
      const cx = (k % GX) * CW, cy = ((k / GX) | 0) * CH
      for (let y = cy; y < cy + CH; y++) for (let x = cx; x < cx + CW; x++) {
        if (!diff[y * W + x]) continue
        hits++
        if (x < x0) x0 = x; if (x > x1) x1 = x
        if (y < y0) y0 = y; if (y > y1) y1 = y
      }
    }
    if (x1 < 0 || hits < 24) continue
    const w = (x1 - x0 + 1) / W, h = (y1 - y0 + 1) / H
    if (w < 0.03 || h < 0.03) continue                     // too small to be real
    boxes.push({ x: x0 / W, y: y0 / H, w, h, score: hits })
  }
  boxes.sort((a, b) => b.score - a.score)
  return { frac: changed / n, boxes: boxes.slice(0, 5), panning: false }
}

// Identical downsampled frames = the camera hasn't delivered a new one (live
// sensor noise makes a genuinely new frame differ somewhere)
export function sameFrame(a, b) {
  for (let i = 0; i < a.length; i += 3) if (a[i] !== b[i]) return false
  return true
}

export function createMotion() {
  const c = document.createElement('canvas'); c.width = MOTION_W; c.height = MOTION_H
  const ctx = c.getContext('2d', { willReadFrequently: true })
  const cur = new Uint8Array(MOTION_W * MOTION_H)
  let prev = null
  return function detect(video, sensitivity) {
    ctx.drawImage(video, 0, 0, MOTION_W, MOTION_H)
    const d = ctx.getImageData(0, 0, MOTION_W, MOTION_H).data
    for (let i = 0, j = 0; j < cur.length; i += 4, j++) cur[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8
    if (!prev) { prev = new Uint8Array(cur); return { frac: 0, boxes: [], panning: false, luma: cur } }
    // In low light the camera delivers fewer frames (~7 fps) than we sample
    // (~10 Hz). Comparing a frame with itself would report "nothing moved";
    // say instead that there's no news, so trackers don't read it as a loss.
    if (sameFrame(cur, prev)) return { frac: 0, boxes: [], panning: false, luma: cur, stale: true }
    const out = analyzeMotion(cur, prev, sensitivity)
    prev.set(cur)
    out.luma = cur
    return out
  }
}

// ── VAULT: IndexedDB persistence for captures + clips ─────────────────────
const DB = 'nvs15', VER = 1
function open() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER)
    r.onupgradeneeded = () => {
      const db = r.result
      for (const s of ['shots', 'clips']) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'ts' })
    }
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error)
  })
}
const tx = async (store, mode, fn) => {
  try {
    const db = await open()
    return await new Promise(res => {
      const t = db.transaction(store, mode); const out = fn(t.objectStore(store))
      t.oncomplete = () => res(out?.result ?? true); t.onerror = () => res(null)
    })
  } catch { return null }
}
export const vault = {
  put: (s, v) => tx(s, 'readwrite', o => o.put(v)),
  del: (s, k) => tx(s, 'readwrite', o => o.delete(k)),
  clear: s => tx(s, 'readwrite', o => o.clear()),
  all: async s => (await tx(s, 'readonly', o => o.getAll())) || [],
  usage: async () => { try { return await navigator.storage?.estimate?.() } catch { return null } },
}

// ── EVIDENCE: burned-in stamp + SHA-256 ───────────────────────────────────
export async function stamp(dataUrl, meta) {
  const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = dataUrl })
  const c = document.createElement('canvas'); c.width = img.width; c.height = img.height
  const x = c.getContext('2d'); x.drawImage(img, 0, 0)
  const fs = Math.max(11, Math.round(c.width * 0.02)), pad = Math.round(fs * 0.8)
  const lines = [
    `${meta.utc}  ·  ${meta.mode}${meta.zoom > 1 ? `  ·  ${meta.zoom.toFixed(1)}×` : ''}`,
    meta.gps ? `${meta.gps.lat.toFixed(6)}, ${meta.gps.lon.toFixed(6)}  ±${Math.round(meta.gps.acc || 0)}m` : 'GPS UNAVAILABLE',
  ]
  const bh = lines.length * fs * 1.4 + pad * 1.2
  x.fillStyle = 'rgba(0,0,0,.62)'; x.fillRect(0, c.height - bh, c.width, bh)
  x.fillStyle = 'rgba(80,255,130,.95)'; x.font = `${fs}px "DM Mono",monospace`; x.textBaseline = 'top'
  lines.forEach((t, i) => x.fillText(t, pad, c.height - bh + pad * 0.6 + i * fs * 1.4))
  return c.toDataURL('image/jpeg', 0.92)
}
export async function sha256(dataUrl) {
  try {
    const buf = await (await fetch(dataUrl)).arrayBuffer()
    const h = await crypto.subtle.digest('SHA-256', buf)
    return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('')
  } catch { return null }
}

// ── ALERT TONE ────────────────────────────────────────────────────────────
let actx = null
export function beep(freq = 880, dur = 0.16, count = 1) {
  try {
    actx = actx || new (window.AudioContext || window.webkitAudioContext)()
    for (let i = 0; i < count; i++) {
      const t = actx.currentTime + i * (dur + 0.07)
      const o = actx.createOscillator(), g = actx.createGain()
      o.type = 'square'; o.frequency.value = freq; o.connect(g); g.connect(actx.destination)
      g.gain.setValueAtTime(0.14, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur)
      o.start(t); o.stop(t + dur + 0.02)
    }
  } catch { /* audio blocked until user gesture */ }
}

// ── RECORDER MIME (iOS needs mp4) ─────────────────────────────────────────
export function recorderType() {
  const opts = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
  return opts.find(t => window.MediaRecorder?.isTypeSupported?.(t)) || ''
}

// ── SHARE ─────────────────────────────────────────────────────────────────
// Result of one share attempt:
//   'shared'      — the sheet completed
//   'cancelled'   — the user closed the sheet (do nothing more)
//   'unsupported' — no file sharing here; the caller may fall back
//   Error         — the share failed; show it. iOS reports some failures as
//                   AbortError too ("Abort due to error while reading files"),
//                   so only an AbortError that says "cancel" counts as a cancel.
export async function shareFiles(files, text) {
  if (!files.length || !navigator.canShare?.({ files })) return 'unsupported'
  try { await navigator.share({ files, text }); return 'shared' }
  catch (e) { return e?.name === 'AbortError' && /cancel/i.test(e.message || '') ? 'cancelled' : (e || new Error('share failed')) }
}
// Single file from the share button; true = handled (no download fallback).
export async function shareBlob(blob, name, text) {
  const r = await shareFiles([new File([blob], name, { type: baseMime(blob.type) })], text)
  return r === 'shared' || r === 'cancelled'
}
export function download(url, name) {
  const a = document.createElement('a'); a.href = url; a.download = name; a.click()
}
// "video/mp4;codecs=avc1" -> "video/mp4": the share sheet only offers
// "Save Video" for types it recognises.
export const baseMime = t => (t || '').split(';')[0].trim() || 'video/mp4'
export const clipName = c => `nvs-${c.ts}.${baseMime(c.blob.type).includes('webm') ? 'webm' : 'mp4'}`
export const dataUrlToBlob = async u => (await fetch(u)).blob()

// ── FRAME REGISTRATION for super-resolution ───────────────────────────────
// Locks onto a reference frame and measures how far each new frame has
// drifted (handshake). The GPU then samples each frame back into alignment
// before averaging, so detail adds up instead of smearing.
export function createAligner() {
  const W = 128, H = 72, R = 6, M = 8
  const c = document.createElement('canvas'); c.width = W; c.height = H
  const ctx = c.getContext('2d', { willReadFrequently: true })
  const cur = new Float32Array(W * H)
  let ref = null
  return {
    reset() { ref = null },
    estimate(video) {
      ctx.drawImage(video, 0, 0, W, H)
      const d = ctx.getImageData(0, 0, W, H).data
      for (let i = 0, j = 0; j < cur.length; i += 4, j++) cur[j] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114
      if (!ref) { ref = new Float32Array(cur); return { dx: 0, dy: 0, fresh: true, lost: false } }
      let best = Infinity, bx = 0, by = 0
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        let sum = 0
        for (let y = M; y < H - M; y += 2) {
          const row = y * W, rrow = (y + dy) * W
          for (let x = M; x < W - M; x += 2) sum += Math.abs(cur[row + x] - ref[rrow + x + dx])
          if (sum >= best) break
        }
        if (sum < best) { best = sum; bx = dx; by = dy }
      }
      const lost = Math.abs(bx) === R || Math.abs(by) === R   // drifted past search window
      return { dx: bx / W, dy: by / H, fresh: false, lost }
    },
  }
}
