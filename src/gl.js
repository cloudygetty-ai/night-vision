// ═════════════════════════════════════════════════════════════════════════
// NVS-15 GPU PIPELINE
//   pass 1  ACCUMULATE  video → cover-crop → mirror → temporal blend (ping-pong FBO)
//   pass 2  DISPLAY     zoom → mode shader → edge overlay → vignette → screen
// Everything runs on the GPU. The CPU only uploads one video texture per frame.
// ═════════════════════════════════════════════════════════════════════════

export const MODES = [
  { id: 'RAW',     label: 'RAW',     color: '#e8e8e8', idx: 0, denoise: 0 },
  { id: 'NVG',     label: 'NIGHT',   color: '#39ff6a', idx: 1, denoise: 0.55 },
  { id: 'THERMAL', label: 'THERMAL', color: '#ff7a1a', idx: 2, denoise: 0.3 },
  { id: 'WHT',     label: 'WHT-HOT', color: '#f4f4f4', idx: 3, denoise: 0.3 },
  { id: 'BLK',     label: 'BLK-HOT', color: '#b8b8b8', idx: 4, denoise: 0.3 },
  { id: 'RAINBOW', label: 'RAINBOW', color: '#3fd4ff', idx: 5, denoise: 0.3 },
  { id: 'ARCTIC',  label: 'ARCTIC',  color: '#4f9dff', idx: 6, denoise: 0.3 },
  { id: 'TACT',    label: 'TACTICAL',color: '#f2d85a', idx: 7, denoise: 0.1 },
  { id: 'DEHAZE',  label: 'DEHAZE',  color: '#6ad6ff', idx: 8, denoise: 0.1 },
  { id: 'ASTRO',   label: 'ASTRO',   color: '#a8c0ff', idx: 9, denoise: 0.93 },
]

// Accumulation pass needs TWO coordinate sets:
//   vUv  — Y-flipped, for the video texture (arrives top-row-first)
//   vFbo — un-flipped, for the ping-pong FBO (already bottom-up in GL space)
// Sampling the FBO with vUv blends in a vertically mirrored copy of history.
const VS = `#version 300 es
in vec2 aPos; out vec2 vUv; out vec2 vFbo;
void main(){
  vUv  = vec2(aPos.x*.5+.5, .5-aPos.y*.5);
  vFbo = aPos * .5 + .5;
  gl_Position = vec4(aPos,0.,1.);
}`

// Display pass reads an FBO (already bottom-up in GL space) so it must NOT flip.
const VS_FLAT = `#version 300 es
in vec2 aPos; out vec2 vUv;
void main(){ vUv = aPos * .5 + .5; gl_Position = vec4(aPos,0.,1.); }`

const ACC_FS = `#version 300 es
precision highp float;
in vec2 vUv; in vec2 vFbo; out vec4 o;
uniform sampler2D uCur, uPrev;
uniform float uAlpha, uAlphaStatic, uMirror, uNoise;
uniform vec2 uAccRes;
uniform vec2 uScale, uShift;
uniform vec2 uPrevOff; uniform float uPrevZ;   // reproject history when the view pans/zooms
uniform float uAccZoom;
float Lq(vec3 c){ return dot(c, vec3(.299,.587,.114)); }
void main(){
  // Zoom is applied HERE, against the full-resolution video, not later
  // against this buffer. Magnifying the buffer in the display pass threw away
  // sensor detail that had already been captured.
  vec2 uv = (vUv - .5) * uScale / uAccZoom + .5 + uShift;
  if (uMirror > .5) uv.x = 1. - uv.x;
  vec3 c = texture(uCur, uv).rgb;
  // History lives in screen space. When the view pans or zooms (TRACK
  // following a target), the same scene point moved on screen; look it up
  // where it was, instead of blending in whatever now sits there (ghosting).
  // Derived from vFbo (FBO space, un-flipped); uPrevOff is in screen space,
  // whose y runs the other way, hence the sign flip on y.
  vec2 fb = (vFbo - .5) * uPrevZ + .5 + vec2(uPrevOff.x, -uPrevOff.y);
  vec3 p = texture(uPrev, fb).rgb;

  // One blend rate for the whole frame has to stay fast enough not to smear
  // anything that moves, which leaves most of the picture — which is still —
  // barely averaged at all. Decide per pixel instead: a small neighbourhood
  // difference, so sensor noise averages out and only real movement shows.
  float a = uAlpha;
  if (uAlphaStatic < uAlpha) {
    vec2 st = 1. / uAccRes;
    vec2 sv = st * uScale / uAccZoom;
    if (uMirror > .5) sv.x = -sv.x;
    float d = abs(Lq(c) - Lq(p));
    d += abs(Lq(texture(uCur, uv + vec2(sv.x, 0.)).rgb) - Lq(texture(uPrev, fb + vec2(st.x, 0.)).rgb));
    d += abs(Lq(texture(uCur, uv - vec2(sv.x, 0.)).rgb) - Lq(texture(uPrev, fb - vec2(st.x, 0.)).rgb));
    d += abs(Lq(texture(uCur, uv + vec2(0., sv.y)).rgb) - Lq(texture(uPrev, fb + vec2(0., st.y)).rgb));
    d += abs(Lq(texture(uCur, uv - vec2(0., sv.y)).rgb) - Lq(texture(uPrev, fb - vec2(0., st.y)).rgb));
    d *= .2;
    // d is measured on the RAW video, before any gain is applied, so the noise
    // it is compared with must be raw-domain too: a read-noise floor plus shot
    // noise, which grows with the square root of the signal. (Scaling this by
    // the applied gain, as 15.15 did, put the threshold above real motion in
    // the dark: everything counted as still and smeared for seconds.)
    float thr = uNoise + .03 * sqrt(max(Lq(p), 0.));
    float m = smoothstep(thr, thr * 2., d);
    a = mix(uAlphaStatic, uAlpha, m);
  }
  // newly revealed edge after a pan: no history there, take the frame whole
  if (any(lessThan(fb, vec2(0.))) || any(greaterThan(fb, vec2(1.)))) a = 1.;
  o = vec4(mix(p, c, a), 1.);
}`

// ── BRIGHT SOURCE PROTECTION ───────────────────────────────────────────────
// A headlight does three things: it blooms, it throws veiling glare across the
// surrounding field (scattered light added to everything near it), and it drags
// the exposure metering down so the rest of the scene goes black. Real NVGs
// answer this with auto-gating and bright-source protection. Here we estimate
// the glare field at 1/8 resolution, subtract the scattered component, apply a
// LOCAL gain so the area beside the lamp lifts without lifting the lamp, and
// hold the source core to a ceiling.

// Downsample to a small field: R = local mean luma, G = excess above threshold.
const GLARE_FS = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uSrc;
uniform vec2 uTexel;
uniform float uThresh;
float L(vec3 c){ return dot(c, vec3(.299,.587,.114)); }
void main(){
  float sum = 0., exc = 0.;
  for (int y = -1; y <= 2; y++)
    for (int x = -1; x <= 2; x++) {
      float l = L(texture(uSrc, vUv + vec2(float(x), float(y)) * uTexel * 2.).rgb);
      sum += l;
      exc += max(l - uThresh, 0.);
    }
  o = vec4(sum / 16., exc / 16., 0., 1.);
}`

// Separable gaussian on the small field — a wide blur here is nearly free and
// approximates the lens/atmosphere point-spread function that creates the halo.
const BLUR_FS = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uSrc;
uniform vec2 uStep;
void main(){
  vec4 a = texture(uSrc, vUv) * .2270270270;
  a += (texture(uSrc, vUv + uStep * 1.3846153846) + texture(uSrc, vUv - uStep * 1.3846153846)) * .3162162162;
  a += (texture(uSrc, vUv + uStep * 3.2307692308) + texture(uSrc, vUv - uStep * 3.2307692308)) * .0702702703;
  o = a;
}`

const DISP_FS = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uTex, uLut;
uniform int uMode;
uniform float uGain, uTime, uEdge, uSharp, uExp, uDce, uGrain;
uniform float uBsp, uBspT, uBspD;
uniform sampler2D uGlare;
uniform vec2 uRes;
float L(vec3 c){ return dot(c, vec3(.299,.587,.114)); }
// Zero-DCE-style zero-reference light-enhancement curve (Guo et al., CVPR 2020):
// LE(x) = x + a·x·(1-x), iterated — lifts shadow detail without blowing out highlights.
// Fixed global alpha here (from the uDce slider); a trained per-pixel model would
// predict alpha per pixel from a small CNN instead of taking one scalar for the frame.
vec3 zeroDCE(vec3 x, float a){
  for (int i = 0; i < 8; i++) x = x + a * x * (1. - x);
  return x;
}
// Saturating response curve: approaches 1 but never clips, so highlights
// roll off into detail instead of flattening into a solid block.
float TM(float x){ return 1. - exp(-max(x, 0.) * 1.85); }
vec3 TM3(vec3 c){ return vec3(TM(c.r), TM(c.g), TM(c.b)); }
float H(vec2 p){ return fract(sin(dot(p, vec2(12.9898,78.233))) * 43758.5453); }
vec3 S(vec2 uv){ return texture(uTex, uv).rgb; }
vec3 LUT(float v, float row){ return texture(uLut, vec2(clamp(v,0.,1.), (row+.5)/3.)).rgb; }
void main(){
  vec2 uv = vUv;                 // zoom already applied when sampling the video
  vec2 px = 1. / uRes;
  vec3 c = S(uv);
  if (uSharp > 0.) {                                   // detail recovery on the clean stacked image
    vec3 b = (S(uv+vec2(px.x,0.)) + S(uv-vec2(px.x,0.)) + S(uv+vec2(0.,px.y)) + S(uv-vec2(0.,px.y))) * .25;
    vec3 b2 = (S(uv+px) + S(uv-px) + S(uv+vec2(px.x,-px.y)) + S(uv+vec2(-px.x,px.y))) * .25;
    c = clamp(c + (c - mix(b, b2, .35)) * uSharp, 0., 1.);
  }
  if (uDce > 0.) c = zeroDCE(c, uDce);                  // low-light curve enhance, pre-mode
  // ── bright source protection ──
  // Separate the frame into a low-frequency BASE (the headlight and the
  // veiling glare it throws) and the DETAIL riding on top (the pedestrian,
  // the kerb, the road markings). Compress the base hard and amplify the
  // detail: the lamp stops dominating and what sits beside it becomes
  // visible. Subtracting an estimated glare field instead fails, because a
  // clipped source hides its own energy and the estimate always undershoots.
  float g = uGain * uExp;
  if (uBsp > 0.) {
    float b = texture(uGlare, uv).r;                  // blurred luminance field
    float lv = L(c);
    float d = lv - b;                                 // local detail
    // Work out the luminance we want ON SCREEN, then invert the tone curve so
    // the mode shader's own TM(l*g) lands exactly there. Compressing the base
    // before that gain would simply be undone by it.
    // The lamp core is itself high-frequency, so an unbounded detail boost
    // would amplify the very thing we are suppressing. Soft-limit it: small
    // detail (a pedestrian, a kerb) passes through, a bright source saturates.
    float dt = d * g * uBspD;
    dt = 0.5 * tanh(dt / 0.5);
    float want = TM(b * g) * uBspT + dt;
    want = clamp(want, 0., .995);
    float pre = -log(1. - want) / 1.85 / max(g, 1e-3);
    c *= mix(1., pre / max(lv, 1e-4), uBsp);
  }
  float l = L(c);                             // user EV × auto exposure
  vec3 col;

  if (uMode == 0) {                                   // RAW
    col = TM3(c * g);
  } else if (uMode == 1) {                            // NIGHT VISION
    float v = pow(TM(l * g), .78);
    float bl = 0.;
    for (int i = 0; i < 8; i++) {
      float a = float(i) * .7854;
      bl += L(S(uv + vec2(cos(a), sin(a)) * px * 5.));
    }
    bl /= 8.;
    // bloom only from genuine highlights, and it cannot saturate the frame
    float bloom = max(TM(bl * g) - .72, 0.) * .55;
    v = min(v + bloom, 1.);                            // phosphor bloom
    col = vec3(.12, 1., .34) * v;
    // Synthetic phosphor grain. Measured at full strength this is louder than
    // the sensor noise left after denoising, so it is no longer forced on.
    col += (H(vUv*uRes + uTime) - .5) * (.11*(1.-v) + .02) * uGrain;
    col *= 1. - .09 * mod(floor(gl_FragCoord.y), 2.); // scanlines
  } else if (uMode == 2) { col = LUT(TM(l*g), 0.);    // THERMAL (iron)
  } else if (uMode == 3) { float v = clamp((TM(l*g)-.5)*1.55+.5, 0., 1.); col = vec3(v);
  } else if (uMode == 4) { float v = clamp((TM(l*g)-.5)*1.55+.5, 0., 1.); col = vec3(1.-v);
  } else if (uMode == 5) { col = LUT(TM(l*g), 1.);    // RAINBOW
  } else if (uMode == 6) { col = LUT(TM(l*g), 2.);    // ARCTIC
  } else if (uMode == 7) {                            // TACTICAL: unsharp + contrast
    vec3 b = (S(uv+vec2(px.x,0.)) + S(uv-vec2(px.x,0.)) + S(uv+vec2(0.,px.y)) + S(uv-vec2(0.,px.y))) * .25;
    col = c + (c - b) * 1.8;
    col = (col - .5) * 1.28 + .5;
    col = TM3(col * g) * vec3(.95, 1.04, .9);
  } else if (uMode == 8) {                            // DEHAZE: dark-channel prior
    float d = 1.;
    for (int i = -1; i <= 1; i++) for (int j = -1; j <= 1; j++) {
      vec3 s = S(uv + vec2(float(i), float(j)) * px * 7.);
      d = min(d, min(s.r, min(s.g, s.b)));
    }
    float t = max(1. - .9*d, .22);
    col = TM3(((c - .86) / t + .86) * g);
  } else {                                            // ASTRO
    float v = pow(TM(l * g * 1.3), .62);
    col = v * vec3(.84, .92, 1.08);
  }

  if (uEdge > 0.) {
    float gx = L(S(uv+vec2(px.x,0.))) - L(S(uv-vec2(px.x,0.)));
    float gy = L(S(uv+vec2(0.,px.y))) - L(S(uv-vec2(0.,px.y)));
    col = mix(col, vec3(1., .82, .18), smoothstep(.05, .18, length(vec2(gx,gy))) * uEdge);
  }

  vec2 q = vUv - .5;
  col *= 1. - dot(q,q) * .85;                         // lens vignette
  o = vec4(clamp(col, 0., 1.), 1.);
}`


const PIP_FS = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uCur;
uniform float uMirror;
uniform vec2 uScale;
void main(){
  vec2 uv = (vUv - .5) * uScale + .5;
  if (uMirror > .5) uv.x = 1. - uv.x;
  o = vec4(texture(uCur, uv).rgb, 1.);
}`

function buildLut() {
  const stops = [
    [[0,0,0],[.2,0,.35],[.45,.05,.55],[.8,.15,.25],[1,.55,0],[1,.9,.2],[1,1,1]], // iron
    [[0,0,.5],[0,.3,1],[0,1,1],[0,1,.2],[1,1,0],[1,.4,0],[1,0,0]],             // rainbow
    [[0,0,.05],[0,.1,.35],[.05,.35,.75],[.3,.7,1],[.75,.95,1],[1,1,1]],          // arctic
  ]
  const data = new Uint8Array(256 * 3 * 4)
  stops.forEach((s, row) => {
    for (let i = 0; i < 256; i++) {
      const t = (i / 255) * (s.length - 1)
      const k = Math.min(s.length - 2, Math.floor(t)), f = t - k
      const o = (row * 256 + i) * 4
      for (let ch = 0; ch < 3; ch++) data[o + ch] = Math.round((s[k][ch] + (s[k + 1][ch] - s[k][ch]) * f) * 255)
      data[o + 3] = 255
    }
  })
  return data
}

function compile(gl, type, src) {
  const s = gl.createShader(type)
  gl.shaderSource(s, src); gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s))
  return s
}
function program(gl, fs, vs = VS) {
  const p = gl.createProgram()
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs))
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs))
  gl.bindAttribLocation(p, 0, 'aPos'); gl.linkProgram(p)
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p))
  const u = {}
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS)
  for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name) }
  return { p, u }
}

export function createRenderer(canvas, opts = {}) {
  const gl = canvas.getContext('webgl2', {
    // preserveDrawingBuffer costs real frame time, so it stays off for the
    // live preview. But canvas.captureStream() — which both recording and
    // casting rely on — can hand WebKit an already-cleared buffer and emit
    // black frames, so it is switched back on while either is running.
    preserveDrawingBuffer: opts.preserve !== false, antialias: false, alpha: false, depth: false,
    desynchronized: true,
    powerPreference: 'high-performance',
  })
  if (!gl) return null

  // Some iOS/WebKit builds report EXT_color_buffer_float present but produce an
  // incomplete framebuffer for an RGBA16F attachment — the accumulation pass
  // then reads back garbled or blank pixels with no error. Probe actual
  // framebuffer completeness, not just the extension string, before trusting it.
  function probeHalfFloatFbo(gl) {
    if (!gl.getExtension('EXT_color_buffer_float')) return false
    const tex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, 4, 4, 0, gl.RGBA, gl.HALF_FLOAT, null)
    const fbo = gl.createFramebuffer()
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.deleteFramebuffer(fbo)
    gl.deleteTexture(tex)
    return ok
  }

  const halfFloat = probeHalfFloatFbo(gl)
  const acc = program(gl, ACC_FS)
  const disp = program(gl, DISP_FS, VS_FLAT)
  const pip = program(gl, PIP_FS)
  const glare = program(gl, GLARE_FS, VS_FLAT)
  const blur = program(gl, BLUR_FS, VS_FLAT)

  const vbo = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)

  const mkTex = () => {
    const t = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return t
  }

  const video = mkTex()
  const video2 = mkTex()
  const texDim = new Map()                 // texture → "wxh" currently allocated

  // Reallocating texture storage every frame is the single biggest per-frame
  // cost on mobile. Allocate once per source size, then stream into it.
  function upload(tex, el, vw, vh) {
    const key = vw + 'x' + vh
    gl.bindTexture(gl.TEXTURE_2D, tex)
    if (texDim.get(tex) !== key) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, el)
      texDim.set(tex, key)
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, el)
    }
  }
  const lut = mkTex()
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 3, 0, gl.RGBA, gl.UNSIGNED_BYTE, buildLut())

  let W = 0, H = 0, ping = [], cur = 0, fresh = true, lastView = null
  let gw = 0, gh = 0, gbuf = []

  function resize(w, h) {
    if (w === W && h === H) return
    W = w; H = h; canvas.width = w; canvas.height = h
    ping.forEach(b => { gl.deleteTexture(b.tex); gl.deleteFramebuffer(b.fbo) })
    ping = [0, 1].map(() => {
      const tex = mkTex()
      if (halfFloat) gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null)
      else gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      const fbo = gl.createFramebuffer()
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
      return { tex, fbo }
    })
    // glare field at 1/8 resolution: wide blur here is nearly free
    gw = Math.max(2, Math.ceil(w / 8)); gh = Math.max(2, Math.ceil(h / 8))
    gbuf.forEach(b => { gl.deleteTexture(b.tex); gl.deleteFramebuffer(b.fbo) })
    gbuf = [0, 1].map(() => {
      const tex = mkTex()
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gw, gh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
      const fbo = gl.createFramebuffer()
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
      return { tex, fbo }
    })
    fresh = true
  }

  function reset() { fresh = true }

  let lastTex = null, lastOpts = null
  let lost = false, disposing = false
  const onLost = e => {
    e.preventDefault()
    lost = true; texDim.clear()
    // A deliberate teardown calls loseContext() itself. Reporting that as a
    // failure made the owner rebuild, which disposed again — an endless loop.
    if (!disposing) opts.onLost?.()
  }
  const onRestored = () => { lost = false }
  canvas.addEventListener('webglcontextlost', onLost, false)
  canvas.addEventListener('webglcontextrestored', onRestored, false)


  // Estimate the veiling-glare field: downsample, then blur separably. Runs at
  // 1/64 the pixel count of the main passes, so the cost is negligible.
  function buildGlare(srcTex, o) {
    if (!gbuf.length) return
    gl.bindFramebuffer(gl.FRAMEBUFFER, gbuf[0].fbo)
    gl.viewport(0, 0, gw, gh)
    gl.useProgram(glare.p)
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, srcTex)
    gl.uniform1i(glare.u.uSrc, 0)
    gl.uniform2f(glare.u.uTexel, 1 / W, 1 / H)
    gl.uniform1f(glare.u.uThresh, 0.62)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

    gl.useProgram(blur.p)
    // Two separable iterations at a wide step. The base must be much broader
    // than the targets we want to keep, or the decomposition erases them too.
    const SP = 2.5
    for (const [from, to, dir] of [
      [0, 1, [SP / gw, 0]], [1, 0, [0, SP / gh]],
      [0, 1, [SP / gw, 0]], [1, 0, [0, SP / gh]],
    ]) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, gbuf[to].fbo)
      gl.viewport(0, 0, gw, gh)
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, gbuf[from].tex)
      gl.uniform1i(blur.u.uSrc, 0)
      gl.uniform2f(blur.u.uStep, dir[0], dir[1])
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    }
  }

  function drawDisplay(tex, o, target = null, tw = 0, th = 0) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, target)
    gl.viewport(0, 0, tw || W, th || H)
    gl.useProgram(disp.p)
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, lut)
    gl.uniform1i(disp.u.uTex, 0); gl.uniform1i(disp.u.uLut, 1)
    gl.uniform1i(disp.u.uMode, o.mode)
    gl.uniform1f(disp.u.uGain, o.gain)
    gl.uniform1f(disp.u.uTime, o.time % 1000)
    gl.uniform1f(disp.u.uEdge, o.edge ? 0.85 : 0)
    gl.uniform1f(disp.u.uSharp, o.sharp || 0)
    gl.uniform1f(disp.u.uExp, o.exposure == null ? 1 : o.exposure)
    gl.uniform1f(disp.u.uDce, o.dce || 0)
    gl.uniform1f(disp.u.uGrain, o.grain == null ? 0.3 : o.grain)
    gl.uniform1f(disp.u.uBsp, o.bsp || 0)
    gl.uniform1f(disp.u.uBspT, o.bspT == null ? 0.28 : o.bspT)   // base compression
    gl.uniform1f(disp.u.uBspD, o.bspD == null ? 3.0 : o.bspD)    // detail boost
    gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, (gbuf[0] || {}).tex || lut)
    gl.uniform1i(disp.u.uGlare, 2)
    gl.uniform2f(disp.u.uRes, tw || W, th || H)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }

  function render(el, o) {
    const vw = el.videoWidth, vh = el.videoHeight
    if (!vw || !vh || !W) return false
    if (lost || gl.isContextLost()) return false

    upload(video, el, vw, vh)

    // cover-fit crop
    const ca = W / H, va = vw / vh
    const sx = va > ca ? ca / va : 1
    const sy = va > ca ? 1 : va / ca

    // pass 1 — temporal accumulation into the other ping-pong buffer
    const src = ping[cur], dst = ping[1 - cur]
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo)
    gl.viewport(0, 0, W, H)
    gl.useProgram(acc.p)
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, video)
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, src.tex)
    gl.uniform1i(acc.u.uCur, 0); gl.uniform1i(acc.u.uPrev, 1)
    const aMove = fresh ? 1 : Math.max(0.04, 1 - o.denoise)
    // Average far harder where nothing is moving. RAW keeps its single frame.
    // Kept to ~2.5× the moving rate: phone video runs as low as 7 fps, where
    // a deeper still-area average lags visibly whenever motion is misjudged.
    const aStat = (fresh || !o.denoise) ? aMove : Math.max(0.08, aMove * 0.4)
    gl.uniform1f(acc.u.uAlpha, aMove)
    gl.uniform1f(acc.u.uAlphaStatic, aStat)
    // Raw-domain read-noise floor; the shader adds the signal-dependent part.
    // Independent of gain/exposure: both are applied after this pass.
    gl.uniform1f(acc.u.uNoise, 0.004)
    gl.uniform2f(acc.u.uAccRes, W, H)
    gl.uniform1f(acc.u.uMirror, o.mirror ? 1 : 0)
    gl.uniform2f(acc.u.uScale, sx, sy)
    const pan = o.pan || [0, 0], z = Math.max(1, o.zoom || 1)
    gl.uniform2f(acc.u.uShift, (o.shift ? o.shift[0] : 0) + pan[0], (o.shift ? o.shift[1] : 0) + pan[1])
    gl.uniform1f(acc.u.uAccZoom, z)
    const rp = reproject(fresh ? null : lastView, { pan, z }, sx, sy)
    gl.uniform1f(acc.u.uPrevZ, rp.ratio)
    gl.uniform2f(acc.u.uPrevOff, rp.off[0], rp.off[1])
    lastView = { pan: [pan[0], pan[1]], z }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    cur = 1 - cur; fresh = false

    // pass 1.5 — glare field (only when bright-source protection is on)
    if (o.bsp > 0) buildGlare(dst.tex, o)

    // pass 2 — mode shader to screen
    drawDisplay(dst.tex, o)
    lastTex = dst.tex; lastOpts = o
    return { sx, sy }
  }

  // The drawing buffer is no longer preserved (that flag costs real frame
  // time), so repaint the last frame immediately before reading pixels.
  function redraw() { if (lastTex && lastOpts) drawDisplay(lastTex, lastOpts) }


  // Picture-in-picture: second camera composited into the same GPU frame,
  // so photos, recordings and casts all contain both views.
  function renderPip(el, r, mirror, border) {
    const vw = el.videoWidth, vh = el.videoHeight
    if (!vw || !vh || !W) return
    const x = Math.round(r.x * W), w = Math.round(r.w * W), h = Math.round(r.h * H)
    const y = Math.round(H - (r.y * H) - h)                  // GL origin is bottom-left
    const b = Math.max(2, Math.round(W * 0.004))
    gl.enable(gl.SCISSOR_TEST)
    gl.scissor(x - b, y - b, w + 2 * b, h + 2 * b)
    gl.clearColor(border[0], border[1], border[2], 1); gl.clear(gl.COLOR_BUFFER_BIT)
    gl.scissor(x, y, w, h)
    gl.viewport(x, y, w, h)
    upload(video2, el, vw, vh)
    const ca = w / h, va = vw / vh
    gl.useProgram(pip.p)
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, video2)
    gl.uniform1i(pip.u.uCur, 0)
    gl.uniform1f(pip.u.uMirror, mirror ? 1 : 0)
    gl.uniform2f(pip.u.uScale, va > ca ? ca / va : 1, va > ca ? 1 : va / ca)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    gl.disable(gl.SCISSOR_TEST)
    gl.viewport(0, 0, W, H)
  }


  // ── FULL-DETAIL STILL CAPTURE ───────────────────────────────────────────
  // The preview buffer is sized for the screen (and shrunk further by the
  // frame-rate governor), so reading the canvas throws away most of the
  // sensor. Render the still in dedicated buffers at the true crop
  // resolution, stack a few frames for denoise, then free immediately —
  // holding large buffers is what drives the browser to evict a GL context.
  function captureFull(el, o, size, opts = {}) {
    if (lost || gl.isContextLost()) return null
    const vw = el.videoWidth, vh = el.videoHeight
    if (!vw || !vh || !size?.w || !size?.h) return null
    const w = size.w, h = size.h
    const frames = Math.max(1, Math.min(12, opts.frames ?? 1))

    const bufs = [], made = []
    try {
      // RGBA8, not half-float: stills do not need the extra range and this
      // halves peak memory at full resolution.
      for (let i = 0; i < 3; i++) {
        const tex = mkTex()
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
        const fbo = gl.createFramebuffer()
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo)
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0)
        if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('fbo')
        made.push({ tex, fbo }); bufs.push({ tex, fbo })
      }
      const out = bufs.pop()
      const ca = w / h, va = vw / vh
      const sx = va > ca ? ca / va : 1
      const sy = va > ca ? 1 : va / ca

      upload(video, el, vw, vh)
      let c = 0
      for (let i = 0; i < frames; i++) {
        const src = bufs[c], dst = bufs[1 - c]
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo)
        gl.viewport(0, 0, w, h)
        gl.useProgram(acc.p)
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, video)
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, src.tex)
        gl.uniform1i(acc.u.uCur, 0); gl.uniform1i(acc.u.uPrev, 1)
        gl.uniform1f(acc.u.uAlpha, i === 0 ? 1 : 1 / (i + 1))
        gl.uniform1f(acc.u.uAlphaStatic, i === 0 ? 1 : 1 / (i + 1))
        gl.uniform1f(acc.u.uNoise, 1)
        gl.uniform2f(acc.u.uAccRes, w, h)
        gl.uniform1f(acc.u.uMirror, o.mirror ? 1 : 0)
        gl.uniform2f(acc.u.uScale, sx, sy)
        gl.uniform2f(acc.u.uShift, o.pan ? o.pan[0] : 0, o.pan ? o.pan[1] : 0)
        gl.uniform1f(acc.u.uAccZoom, Math.max(1, o.zoom || 1))
        gl.uniform1f(acc.u.uPrevZ, 1); gl.uniform2f(acc.u.uPrevOff, 0, 0)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
        c = 1 - c
      }
      drawDisplay(bufs[c].tex, o, out.fbo, w, h)

      gl.bindFramebuffer(gl.FRAMEBUFFER, out.fbo)
      const px = new Uint8Array(w * h * 4)
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px)

      // GL origin is bottom-left; flip into image order
      const cv = document.createElement('canvas'); cv.width = w; cv.height = h
      const img = cv.getContext('2d').createImageData(w, h)
      const row = w * 4
      for (let y = 0; y < h; y++) img.data.set(px.subarray((h - 1 - y) * row, (h - y) * row), y * row)
      cv.getContext('2d').putImageData(img, 0, 0)
      return cv
    } catch {
      return null
    } finally {
      made.forEach(b => { gl.deleteTexture(b.tex); gl.deleteFramebuffer(b.fbo) })
      gl.bindFramebuffer(gl.FRAMEBUFFER, null)
      gl.viewport(0, 0, W, H)
      if (lastTex && lastOpts) drawDisplay(lastTex, lastOpts)
    }
  }

  function isLost() { return lost || gl.isContextLost() }
  const preserving = opts.preserve !== false
  function dispose() {
    disposing = true
    canvas.removeEventListener('webglcontextlost', onLost)
    canvas.removeEventListener('webglcontextrestored', onRestored)
    ping.forEach(b => { gl.deleteTexture(b.tex); gl.deleteFramebuffer(b.fbo) })
    gbuf.forEach(b => { gl.deleteTexture(b.tex); gl.deleteFramebuffer(b.fbo) })
    ping = []; gbuf = []
    try { gl.getExtension('WEBGL_lose_context')?.loseContext() } catch {}
  }

  return { gl, resize, render, renderPip, reset, redraw, captureFull, isLost, dispose, preserving, halfFloat }
}

// Map a point in normalized raw-video space (0..1) to normalized screen space.
// Inverse of the accumulation pass's lookup:
//   pre = (screen - .5) * s / zoom + .5 + pan;  video.x = mirror ? 1 - pre.x : pre.x
export function videoToScreen(x, y, { sx, sy, zoom, mirror, pan = [0, 0] }) {
  const ux = mirror ? 1 - x : x
  return [(ux - pan[0] - 0.5) / sx * zoom + 0.5, (y - pan[1] - 0.5) / sy * zoom + 0.5]
}

// Where the previous frame's history sits relative to this frame, in screen
// space: prev = (screen - .5) * ratio + .5 + off. Derived from the lookup
// above with the same scene point x on both frames.
export function reproject(prev, next, sx, sy) {
  if (!prev) return { ratio: 1, off: [0, 0] }
  return {
    ratio: prev.z / next.z,
    off: [(next.pan[0] - prev.pan[0]) * prev.z / sx, (next.pan[1] - prev.pan[1]) * prev.z / sy],
  }
}
