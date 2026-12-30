// ═════════════════════════════════════════════════════════════════════════
// TRACKER — lock onto a moving target and keep it framed (TRACK tool)
// ═════════════════════════════════════════════════════════════════════════
// Input: motion boxes from analyzeMotion() (~10 Hz), in video coordinates
// (0..1, unmirrored). Output: the locked target, and a digital "camera"
// (pan + zoom) that keeps it centred. A phone camera can't physically turn,
// so following is a crop that moves with the target, like a camera operator.
//
// States: search → (seen 3× in agreement) → locked ⇄ hold → search
//   hold: target not seen this update (stopped, hidden, or the phone moved).
//         It drifts to rest where last seen and gives up after maxMiss.
//
// Night video is the hard case, and these rules come from simulating it
// (tests/tracker.test.mjs, "night"):
//   - At ~7 fps the detector, sampling at ~10 Hz, often compares a frame with
//     itself. Those samples say nothing; the caller passes { stale: true }
//     and the tracker ignores them, instead of treating them as "target gone".
//   - A walker shows up as several flickering boxes (front edge, back edge,
//     limbs). The measurement is the score-weighted centre of every box near
//     the prediction, not whichever single box happens to be nearest.
//   - Hand shake lights up edges everywhere ({ panning: true }). That freezes
//     the track; it is never evidence of where the target went.
//   - Small gains: position follows measurements gently and velocity barely
//     reacts, so a single wild box can't fling the reticle.

const center = b => [b.x + b.w / 2, b.y + b.h / 2]
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))

export const TRACK_DEFAULTS = {
  confirm: 3,       // consecutive agreeing sightings before locking
  minScore: 40,     // changed pixels a box needs before it can start a lock
  maxMiss: 30,      // real updates without a match before giving up (~3 s)
  gate: 0.08,       // base match radius (frame fraction) around the prediction
  alpha: 0.25,      // position correction per measurement
  beta: 0.04,       // velocity correction per measurement
  vmax: 0.5,        // fastest believable target, frame widths per second
  sizeRate: 0.15,   // how fast the reticle adopts a new size
  steadyMs: 1200,   // locked this long with recent hits → camera may zoom in
}

export function createTracker(opts = {}) {
  const o = { ...TRACK_DEFAULTS, ...opts }
  let s
  const reset = () => { s = { state: 'search', cx: 0, cy: 0, w: 0, h: 0, vx: 0, vy: 0, miss: 0, cand: null, hits: 0, t: 0, since: 0 } }
  reset()

  const out = () => s.state === 'search'
    ? { state: 'search', box: null }
    : { state: s.state, box: { x: s.cx - s.w / 2, y: s.cy - s.h / 2, w: s.w, h: s.h }, cx: s.cx, cy: s.cy, vx: s.vx, vy: s.vy,
        steady: s.state === 'locked' && s.t - s.since >= o.steadyMs }

  function acquire(boxes, t) {
    const best = boxes.find(b => b.score >= o.minScore)
    if (!best) { s.cand = null; s.hits = 0; return }
    const [bx, by] = center(best)
    const agree = s.cand && Math.hypot(bx - s.cand[0], by - s.cand[1]) < o.gate * 1.5
    s.hits = agree ? s.hits + 1 : 1
    s.cand = agree ? [(s.cand[0] + bx) / 2, (s.cand[1] + by) / 2] : [bx, by]
    if (s.hits >= o.confirm) {
      Object.assign(s, { state: 'locked', cx: s.cand[0], cy: s.cand[1], w: best.w, h: best.h, vx: 0, vy: 0, miss: 0, t, since: t })
    }
  }

  // Score-weighted centre and union of all plausible boxes near (px, py)
  function measure(boxes, px, py, dt) {
    const reach = o.gate + Math.hypot(s.w, s.h) * 0.35 + Math.hypot(s.vx, s.vy) * dt
    const area = Math.max(1e-4, s.w * s.h)
    let W = 0, mx = 0, my = 0, x0 = 1, y0 = 1, x1 = 0, y1 = 0
    for (const b of boxes) {
      const [bx, by] = center(b), r = (b.w * b.h) / area
      if (Math.hypot(bx - px, by - py) > reach || r > 8) continue
      const w = b.score || 1
      W += w; mx += bx * w; my += by * w
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.w); y1 = Math.max(y1, b.y + b.h)
    }
    if (!W) return null
    return { cx: mx / W, cy: my / W, w: Math.min(x1 - x0, s.w * 2), h: Math.min(y1 - y0, s.h * 2) }
  }

  // boxes: [{x,y,w,h,score}] strongest first; t: ms; info: { stale, panning }
  function update(boxes = [], t = 0, info = {}) {
    if (info.stale) return out()                    // same camera frame as last time: no news
    if (s.state === 'search') {
      if (!info.panning) acquire(boxes, t)
      return out()
    }
    const dt = clamp((t - s.t) / 1000, 0.02, 0.5)
    s.t = t
    if (info.panning) {                              // shake: freeze, slowly lose confidence
      s.state = 'hold'; s.since = t
      if ((s.miss += 0.5) > o.maxMiss) reset()
      return out()
    }
    const px = clamp(s.cx + s.vx * dt, 0, 1), py = clamp(s.cy + s.vy * dt, 0, 1)
    const m = measure(boxes, px, py, dt)
    if (m) {
      const rx = m.cx - px, ry = m.cy - py
      s.cx = clamp(px + o.alpha * rx, 0, 1); s.cy = clamp(py + o.alpha * ry, 0, 1)
      s.vx = clamp(s.vx + (o.beta * rx) / dt, -o.vmax, o.vmax); s.vy = clamp(s.vy + (o.beta * ry) / dt, -o.vmax, o.vmax)
      s.w += (m.w - s.w) * o.sizeRate; s.h += (m.h - s.h) * o.sizeRate
      if (s.state !== 'locked') s.since = t
      s.miss = 0; s.state = 'locked'
    } else {
      // Drift to rest: a target that stopped moving stops producing boxes
      s.cx = px; s.cy = py; s.vx *= 0.5; s.vy *= 0.5
      if (s.miss > 2) { s.state = 'hold'; s.since = t }  // a couple of empty samples is normal
      if (++s.miss > o.maxMiss) reset()
    }
    return out()
  }

  return { update, reset, get state() { return s.state } }
}

// ── digital follow camera ─────────────────────────────────────────────────
// cam: { px, py, z, moving } — pan in the renderer's pre-mirror sample space
// (added to the video lookup), z the zoom. Returns the next cam, eased toward
// a framing that centres the target. With no target it eases back home.
// Behaves like a calm camera operator, not a twitchy one:
//   - zooms in only once the lock is steady, and holds still while the
//     target is lost (state 'hold') instead of chasing a guess
//   - a dead zone with hysteresis: starts panning when the target drifts off
//     centre, stops once it's re-centred, so box jitter never moves the view
//   - slow easing and a pan speed cap
export const FOLLOW = { maxZoom: 2.5, fill: 0.4, panMs: 500, zoomMs: 900, dead: 0.08, maxPanPerS: 0.35 }

export function followCamera(cam, target, dtMs, { userZoom = 1, mirror = false, sx = 1, sy = 1 } = {}) {
  const kp = 1 - Math.exp(-dtMs / FOLLOW.panMs), kz = 1 - Math.exp(-dtMs / FOLLOW.zoomMs)
  const following = !!target?.box, live = following && target.state === 'locked'
  let wantZ = userZoom
  if (following) {
    // fill ~40% of the view's height once steady; never below the user's zoom
    const fit = (FOLLOW.fill * sy) / Math.max(target.box.h, 0.02)
    const goal = clamp(Math.max(userZoom, fit), 1, Math.max(userZoom, FOLLOW.maxZoom))
    wantZ = target.steady ? goal : Math.max(userZoom, Math.min(cam.z, goal))
  }
  // Not following and already home: track the user's zoom exactly, so the
  // zoom slider and pinch respond instantly instead of easing.
  const home = !following && Math.abs(cam.px) < 0.002 && Math.abs(cam.py) < 0.002
  const z = home ? wantZ : cam.z + (wantZ - cam.z) * kz
  const hx = 0.5 - (0.5 * sx) / z, hy = 0.5 - (0.5 * sy) / z   // keep the crop inside the frame
  let wantX = 0, wantY = 0, moving = false
  if (following) {
    wantX = mirror ? 0.5 - target.cx : target.cx - 0.5
    wantY = target.cy - 0.5
    const off = Math.hypot((wantX - cam.px) / sx, (wantY - cam.py) / sy) * z   // in view fractions
    moving = live && (cam.moving ? off > FOLLOW.dead * 0.25 : off > FOLLOW.dead)
    if (!moving) { wantX = cam.px; wantY = cam.py }
  }
  wantX = clamp(wantX, -hx, hx); wantY = clamp(wantY, -hy, hy)
  const cap = (FOLLOW.maxPanPerS * dtMs) / 1000 / z
  const step = (want, at) => at + clamp((want - at) * kp, -cap, cap)
  const px = following ? step(wantX, cam.px) : cam.px + (wantX - cam.px) * kp
  const py = following ? step(wantY, cam.py) : cam.py + (wantY - cam.py) * kp
  return { px: clamp(px, -hx, hx), py: clamp(py, -hy, hy), z, moving }
}
