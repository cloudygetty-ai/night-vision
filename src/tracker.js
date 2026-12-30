// ═════════════════════════════════════════════════════════════════════════
// TRACKER — lock onto a moving target and keep it framed (TRACK tool)
// ═════════════════════════════════════════════════════════════════════════
// Input: motion boxes from analyzeMotion() (~10 Hz), in video coordinates
// (0..1, unmirrored). Output: the locked target, and a digital "camera"
// (pan + zoom) that keeps it centred. A phone camera can't physically turn,
// so following is a crop that moves with the target, like a camera operator.
//
// States: search → (seen twice in agreement) → locked ⇄ hold → search
//   hold: target not seen this update (stopped, hidden, or the phone moved).
//         We coast on its last velocity, slowing, and give up after maxMiss.

const center = b => [b.x + b.w / 2, b.y + b.h / 2]
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

export const TRACK_DEFAULTS = {
  confirm: 2,     // consecutive agreeing sightings before locking (rejects blips)
  maxMiss: 30,    // updates without a match before giving up (~3 s at 10 Hz)
  gate: 0.18,     // how far (frame fraction) a match may land from the prediction
  alpha: 0.6,     // alpha-beta filter: position correction
  beta: 0.25,     // …and velocity correction
  sizeRate: 0.35, // how fast the reticle adopts a new box size
}

export function createTracker(opts = {}) {
  const o = { ...TRACK_DEFAULTS, ...opts }
  let s
  const reset = () => { s = { state: 'search', cx: 0, cy: 0, w: 0, h: 0, vx: 0, vy: 0, miss: 0, cand: null, hits: 0, t: 0 } }
  reset()

  const out = () => s.state === 'search'
    ? { state: 'search', box: null }
    : { state: s.state, box: { x: s.cx - s.w / 2, y: s.cy - s.h / 2, w: s.w, h: s.h }, cx: s.cx, cy: s.cy, vx: s.vx, vy: s.vy }

  // boxes: [{x,y,w,h,score}] strongest first; t: ms timestamp
  function update(boxes = [], t = 0) {
    if (s.state === 'search') {
      const best = boxes[0]
      if (!best) { s.cand = null; s.hits = 0; return out() }
      const [bx, by] = center(best)
      if (s.cand && Math.hypot(bx - s.cand[0], by - s.cand[1]) < o.gate) s.hits++
      else s.hits = 1
      s.cand = [bx, by]
      if (s.hits >= o.confirm) {
        Object.assign(s, { state: 'locked', cx: bx, cy: by, w: best.w, h: best.h, vx: 0, vy: 0, miss: 0, t })
      }
      return out()
    }

    const dt = clamp((t - s.t) / 1000, 0.02, 0.5)
    s.t = t
    const px = s.cx + s.vx * dt, py = s.cy + s.vy * dt
    const area = Math.max(1e-4, s.w * s.h)
    const reach = o.gate + Math.hypot(s.w, s.h) * 0.5

    // Nearest plausible box to where the target should be now. Size must be
    // in the same family, so a second mover across the frame can't steal it.
    let pick = null, cost = Infinity
    for (const b of boxes) {
      const [bx, by] = center(b)
      const d = Math.hypot(bx - px, by - py)
      const r = (b.w * b.h) / area
      if (d > reach || r < 0.2 || r > 5) continue
      const c = d + 0.05 * Math.abs(Math.log(r))
      if (c < cost) { cost = c; pick = b }
    }

    if (pick) {
      const [bx, by] = center(pick)
      const rx = bx - px, ry = by - py
      s.cx = clamp(px + o.alpha * rx, 0, 1); s.cy = clamp(py + o.alpha * ry, 0, 1)
      s.vx = clamp(s.vx + (o.beta * rx) / dt, -2, 2); s.vy = clamp(s.vy + (o.beta * ry) / dt, -2, 2)
      s.w += (pick.w - s.w) * o.sizeRate; s.h += (pick.h - s.h) * o.sizeRate
      s.miss = 0; s.state = 'locked'
    } else {
      // Coast, slowing: a target that stopped moving stops producing motion
      // boxes, so the reticle should come to rest where it was last seen.
      s.cx = clamp(px, 0, 1); s.cy = clamp(py, 0, 1)
      s.vx *= 0.7; s.vy *= 0.7
      s.state = 'hold'
      if (++s.miss > o.maxMiss) reset()
    }
    return out()
  }

  return { update, reset, get state() { return s.state } }
}

// ── digital follow camera ─────────────────────────────────────────────────
// cam: { px, py, z } — pan in the renderer's pre-mirror sample space (added to
// the video lookup), z the zoom. Returns the next cam, eased toward a framing
// that centres the target. With no target it eases back to centre/userZoom.
export const FOLLOW = { maxZoom: 3, fill: 0.45, panMs: 220, zoomMs: 650, dead: 0.03 }

export function followCamera(cam, target, dtMs, { userZoom = 1, mirror = false, sx = 1, sy = 1 } = {}) {
  const kp = 1 - Math.exp(-dtMs / FOLLOW.panMs), kz = 1 - Math.exp(-dtMs / FOLLOW.zoomMs)
  let wantZ = userZoom, wantX = 0, wantY = 0
  if (target?.box) {
    // zoom so the target fills ~45% of the view's height, never below the
    // user's own zoom and never so far in that context is lost
    const fit = (FOLLOW.fill * sy) / Math.max(target.box.h, 0.02)
    wantZ = clamp(Math.max(userZoom, fit), 1, Math.max(userZoom, FOLLOW.maxZoom))
  }
  // Not following and already home: track the user's zoom exactly, so the
  // zoom slider and pinch respond instantly instead of easing.
  const home = !target?.box && Math.abs(cam.px) < 0.002 && Math.abs(cam.py) < 0.002
  const z = home ? wantZ : cam.z + (wantZ - cam.z) * kz
  if (target?.box) {
    wantX = mirror ? 0.5 - target.cx : target.cx - 0.5
    wantY = target.cy - 0.5
  }
  // keep the crop inside the frame at the zoom we're actually at
  const hx = 0.5 - (0.5 * sx) / z, hy = 0.5 - (0.5 * sy) / z
  wantX = clamp(wantX, -hx, hx); wantY = clamp(wantY, -hy, hy)
  // a small dead zone stops the view twitching with every jitter of the box
  const dead = (FOLLOW.dead * sx) / z
  const px = Math.abs(wantX - cam.px) < dead && target?.box ? cam.px : cam.px + (wantX - cam.px) * kp
  const py = Math.abs(wantY - cam.py) < dead && target?.box ? cam.py : cam.py + (wantY - cam.py) * kp
  return { px: clamp(px, -hx, hx), py: clamp(py, -hy, hy), z }
}
