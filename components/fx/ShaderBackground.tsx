'use client'

import { useEffect, useRef } from 'react'
import { getEnergy, isCalm } from '@/lib/fx/energy'
import { isLowEnd } from '@/lib/fx/quality'

// Full-screen WebGL background: flowing spectral caustics. A domain-warped noise field is sampled
// three times with a tiny offset (chromatic dispersion), so thin bright filaments split into
// peach, teal and blue fringes, the same way the prism splits a beam.
//
// It reacts to: the cursor (the field bulges and brightens around it), scroll (it drifts, and
// which colours dominate shifts), and what the app is doing (energy rises while a request is in
// flight, via lib/fx/energy). Written in raw WebGL, no dependencies.
//
// Cost control: it renders at reduced resolution and steps that down automatically if frames are
// slow. With reduced motion it draws a single still frame. Without WebGL it simply does not render.

const VERT = `
attribute vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }
`

const FRAG = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 uRes;
uniform float uTime;
uniform vec2 uMouse;   // 0..1, y up
uniform float uScroll; // 0..1 through the page
uniform float uEnergy; // 0 idle .. ~1 busy
uniform float uPulse;  // brief spike when a question is asked

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * noise(p);
    p = p * 2.03 + vec2(11.7, 3.1);
    a *= 0.5;
  }
  return v;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uRes;
  float aspect = uRes.x / uRes.y;
  vec2 p = (uv - 0.5) * vec2(aspect, 1.0) * 1.9;

  float t = uTime * 0.05 * (1.0 + uEnergy * 1.4);

  // The cursor acts like a lens: the field bulges away from it
  vec2 m = (uMouse - 0.5) * vec2(aspect, 1.0) * 1.9;
  vec2 d = p - m;
  float g = exp(-dot(d, d) * 2.2);
  p += d * g * 0.55;

  p.y += uScroll * 1.6;

  vec2 q = vec2(fbm(p + vec2(0.0, t)), fbm(p + vec2(5.2, 1.3) - t));
  vec2 r = vec2(fbm(p + 2.6 * q + vec2(1.7, 9.2) + t * 0.6),
                fbm(p + 2.6 * q + vec2(8.3, 2.8) - t * 0.5));

  // Dispersion: the same field sampled at three slightly shifted positions
  float disp = 0.035 + 0.03 * g + 0.02 * uEnergy;
  float fa = fbm(p + 2.6 * r + vec2(-disp, 0.0));
  float fb = fbm(p + 2.6 * r);
  float fc = fbm(p + 2.6 * r + vec2(disp, 0.0));

  // Thin caustic filaments: bright where the field crosses a contour
  float freq = 11.0;
  float la = pow(1.0 - abs(sin(fa * freq + t * 6.0)), 9.0);
  float lb = pow(1.0 - abs(sin(fb * freq + t * 6.0)), 9.0);
  float lc = pow(1.0 - abs(sin(fc * freq + t * 6.0)), 9.0);

  // Which colours dominate drifts as you scroll down the page
  float k = 6.28318;
  float wa = 0.55 + 0.45 * cos(k * (uScroll - 0.0));
  float wb = 0.55 + 0.45 * cos(k * (uScroll - 0.33));
  float wc = 0.55 + 0.45 * cos(k * (uScroll - 0.66));

  vec3 peach = vec3(0.91, 0.65, 0.48);
  vec3 teal  = vec3(0.47, 0.76, 0.69);
  vec3 blue  = vec3(0.53, 0.66, 0.94);

  vec3 col = peach * la * wa + teal * lb * wb + blue * lc * wc;
  col *= 0.24;

  // A soft body of light for the filaments to sit in
  float body = smoothstep(0.35, 0.85, fb);
  col += (peach * wa + teal * wb + blue * wc) * body * 0.05;

  // Brighter near the cursor, and when the app is busy
  col *= 1.0 + g * 1.1 + uEnergy * 0.65 + uPulse * 0.9;

  // Mostly in the upper part of the screen, fading toward the edges so text stays readable
  float mask = smoothstep(1.35, 0.05, length((uv - vec2(0.5, 0.95)) * vec2(0.95, 1.15)));
  mask = mix(0.22, 1.0, mask);
  col *= mask;

  // Dither to avoid banding in the dark gradients
  col += (hash(gl_FragCoord.xy + uTime) - 0.5) / 255.0;

  gl_FragColor = vec4(col, 1.0);
}
`

function compile(gl: WebGLRenderingContext, type: number, src: string) {
  const s = gl.createShader(type)!
  gl.shaderSource(s, src)
  gl.compileShader(s)
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    console.error('Shader compile failed:', gl.getShaderInfoLog(s))
    gl.deleteShader(s)
    return null
  }
  return s
}

export function ShaderBackground() {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const gl = canvas.getContext('webgl', { antialias: false, alpha: false, powerPreference: 'low-power' })
    if (!gl) return

    const vs = compile(gl, gl.VERTEX_SHADER, VERT)
    const fs = compile(gl, gl.FRAGMENT_SHADER, FRAG)
    if (!vs || !fs) return
    const prog = gl.createProgram()!
    gl.attachShader(prog, vs)
    gl.attachShader(prog, fs)
    gl.linkProgram(prog)
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      console.error('Shader link failed:', gl.getProgramInfoLog(prog))
      return
    }
    gl.useProgram(prog)

    // One oversized triangle covers the whole screen
    const buf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buf)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    const loc = gl.getAttribLocation(prog, 'p')
    gl.enableVertexAttribArray(loc)
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)

    const U = {
      res: gl.getUniformLocation(prog, 'uRes'),
      time: gl.getUniformLocation(prog, 'uTime'),
      mouse: gl.getUniformLocation(prog, 'uMouse'),
      scroll: gl.getUniformLocation(prog, 'uScroll'),
      energy: gl.getUniformLocation(prog, 'uEnergy'),
      pulse: gl.getUniformLocation(prog, 'uPulse'),
    }

    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let scale = isLowEnd() ? 0.35 : 0.5 // render resolution relative to the screen; the CSS upscales it (the field is soft)
    let raf = 0
    let last = 0
    let t0 = performance.now()
    let slowFrames = 0
    const mouse = { x: 0.5, y: 0.55, tx: 0.5, ty: 0.55 }
    let energy = 0
    let pulse = 0
    let skipped = false

    const resize = () => {
      canvas.width = Math.max(2, Math.floor(window.innerWidth * scale))
      canvas.height = Math.max(2, Math.floor(window.innerHeight * scale))
      gl.viewport(0, 0, canvas.width, canvas.height)
    }

    const scrollProgress = () => {
      const max = document.documentElement.scrollHeight - window.innerHeight
      return max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0
    }

    const draw = (time: number) => {
      gl.uniform2f(U.res, canvas.width, canvas.height)
      gl.uniform1f(U.time, time)
      gl.uniform2f(U.mouse, mouse.x, mouse.y)
      gl.uniform1f(U.scroll, scrollProgress())
      gl.uniform1f(U.energy, energy)
      gl.uniform1f(U.pulse, pulse)
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }

    const frame = (now: number) => {
      raf = requestAnimationFrame(frame)
      const dtMs = now - (last || now)
      const dt = Math.min(0.05, dtMs / 1000)
      last = now

      // If frames are genuinely and consistently slow, drop the render resolution. A frame gap over
      // 200ms means the tab was throttled or hidden (not a slow GPU), so it resets the count instead
      // of counting against quality.
      if (dtMs > 200) slowFrames = 0
      else if (dtMs > 34) slowFrames++
      else slowFrames = Math.max(0, slowFrames - 2)
      if (slowFrames > 120 && scale > 0.35) {
        slowFrames = 0
        scale = Math.max(0.35, scale * 0.8)
        resize()
      }

      mouse.x += (mouse.tx - mouse.x) * Math.min(1, dt * 6)
      mouse.y += (mouse.ty - mouse.y) * Math.min(1, dt * 6)
      energy += (getEnergy() - energy) * Math.min(1, dt * 2.5)
      pulse *= Math.exp(-dt * 2)

      skipped = isCalm() && !skipped // half rate while the answer is written; the motion keeps its speed
      if (!skipped) draw((now - t0) / 1000)
    }

    const onMove = (e: PointerEvent) => {
      mouse.tx = e.clientX / window.innerWidth
      mouse.ty = 1 - e.clientY / window.innerHeight
    }
    const onPulse = () => { pulse = 1 }
    const onVis = () => {
      if (document.hidden) cancelAnimationFrame(raf)
      else { last = 0; raf = requestAnimationFrame(frame) }
    }
    const onResize = () => {
      resize()
      if (reduce) draw(12)
    }

    resize()
    window.addEventListener('resize', onResize)
    if (reduce) {
      draw(12) // one still frame
    } else {
      window.addEventListener('pointermove', onMove, { passive: true })
      window.addEventListener('lumen:pulse', onPulse)
      document.addEventListener('visibilitychange', onVis)
      raf = requestAnimationFrame(frame)
    }

    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('lumen:pulse', onPulse)
      document.removeEventListener('visibilitychange', onVis)
      gl.getExtension('WEBGL_lose_context')?.loseContext()
    }
  }, [])

  return <canvas ref={ref} className="bg-shader" aria-hidden="true" />
}
