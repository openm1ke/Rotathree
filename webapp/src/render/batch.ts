import { blockGLSL, luminance, styles } from './blockLook';
import type { BlockSkin } from './theme';

// One instanced quad per primitive, in painter's order. Coordinates on the
// CPU are cells; distances in the shader are device pixels.
const vertex = `#version 300 es
layout(location=6) in vec2 corner;
layout(location=0) in vec4 placement; // centre, unit x axis
layout(location=1) in vec4 shape; // half size, corner radius, stroke
layout(location=2) in vec4 ink;
layout(location=3) in vec4 effect; // style, slot, dark ink, flash or blur
layout(location=4) in vec4 bounds; // local clipping rectangle
layout(location=5) in vec4 clipAxis; // origin and axis in screen pixels
uniform vec2 viewport;
out vec2 p;
out vec2 clipPos;
flat out vec4 geometry, colour, fx, limits;
void main(){
  float pad = effect.x>0. ? 0. : 1.+shape.w*.5+effect.w;
  p = corner*(shape.xy+pad);
  vec2 u = placement.zw;
  vec2 pos = placement.xy + p.x*u + p.y*vec2(-u.y,u.x);
  vec2 delta = pos-clipAxis.xy;
  clipPos = vec2(dot(delta,clipAxis.zw),dot(delta,vec2(-clipAxis.w,clipAxis.z)));
  limits=bounds;
  geometry=shape;
  colour=ink;
  fx=effect;
  gl_Position=vec4((pos/viewport*2.-1.)*vec2(1.,-1.),0.,1.);
}`;

const fragment = `#version 300 es
precision highp float;
in vec2 p, clipPos;
flat in vec4 geometry, colour, fx, limits;
out vec4 pixel;
${blockGLSL}
void main(){
  if(any(lessThan(clipPos,limits.xy)) || any(greaterThan(clipPos,limits.zw))) discard;
  vec2 h = geometry.xy;
  if(fx.x>0.){
    vec4 face=blockFace(p/(2.*h),colour.rgb,int(fx.x),int(fx.y),fx.z,.5/min(h.x,h.y));
    pixel=vec4(mix(face.rgb,vec3(1.),fx.w),face.a*colour.a);
  } else {
    float d=boxDistance(p,h,geometry.z);
    if(fx.x == -2.) {
      // The active halo sits outside the tile.
      d=blockDistance(p/(2.*h),int(fx.z))*2.*h.x - .5*geometry.w;
    } else if(fx.x<0.) d=max(d,(abs(p.x)+abs(p.y)-h.x-h.y+fx.z)*.7071);
    if(geometry.w>0.) d=abs(d)-geometry.w*.5;
    float a=cover(d,1.);
    if(fx.w>0.) a=max(a,.19*exp(-4.*d*d/(fx.w*fx.w)));
    pixel=vec4(colour.rgb,a*mix(colour.a,fx.y,clamp(.5+.5*p.y/max(.01,h.y),0.,1.)));
  }
}`;

function programFor(gl: WebGL2RenderingContext) {
  const program = gl.createProgram()!;
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertex],
    [gl.FRAGMENT_SHADER, fragment],
  ] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const logs = gl.getAttachedShaders(program)?.map((s) => gl.getShaderInfoLog(s));
    throw new Error([gl.getProgramInfoLog(program), ...(logs ?? [])].join('\n'));
  }
  return program;
}

type RGBA = [number, number, number, number];
const colours = new Map<string, RGBA>();
function parse(css: string): RGBA {
  const cached = colours.get(css);
  if (cached) return cached;
  const hex = parseInt(css.slice(1), 16);
  const [r, g, b, a = 1] = css.startsWith('#')
    ? [hex >> 16, (hex >> 8) & 255, hex & 255]
    : css
        .slice(css.indexOf('(') + 1, -1)
        .split(',')
        .map(Number);
  const result: RGBA = [r / 255, g / 255, b / 255, a];
  if (colours.size < 256) colours.set(css, result);
  return result;
}

export class Lines {
  private x = 0;
  private y = 0;
  readonly segments: number[] = [];
  moveTo(x: number, y: number) {
    this.x = x;
    this.y = y;
  }
  lineTo(x: number, y: number) {
    this.segments.push(this.x, this.y, x, y);
    this.moveTo(x, y);
  }
}

const STRIDE = 24;
const capacity = 2048;
export class Batch {
  private readonly gl: WebGL2RenderingContext;
  private program!: WebGLProgram;
  private corners!: WebGLBuffer;
  private buffer!: WebGLBuffer;
  private viewport!: WebGLUniformLocation;
  private readonly data = new Float32Array(STRIDE * capacity);
  private count = 0;
  private scale = 1;
  private u = 1;
  private v = 0;
  private x = 0;
  private y = 0;
  private clip = new Float32Array(8);
  private path = new Lines();
  globalAlpha = 1;
  lineWidth = 1;
  strokeStyle = '#ffffff';
  fillStyle = '#ffffff';

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl2', { alpha: true, depth: false, antialias: false });
    if (!gl) throw new Error('WebGL 2 unavailable');
    this.gl = gl;
    this.setup();
    canvas.addEventListener('webglcontextlost', this.lost);
    canvas.addEventListener('webglcontextrestored', this.setup);
  }

  private lost = (event: Event) => event.preventDefault();
  private setup = () => {
    const gl = this.gl;
    this.program = programFor(gl);
    gl.useProgram(this.program);
    this.viewport = gl.getUniformLocation(this.program, 'viewport')!;
    this.corners = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(6);
    gl.vertexAttribPointer(6, 2, gl.FLOAT, false, 0, 0);
    this.buffer = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
    for (let i = 0; i < STRIDE / 4; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, 4, gl.FLOAT, false, STRIDE * 4, i * 16);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  };

  dispose() {
    const gl = this.gl;
    gl.canvas.removeEventListener('webglcontextlost', this.lost);
    gl.canvas.removeEventListener('webglcontextrestored', this.setup);
    gl.deleteBuffer(this.corners);
    gl.deleteBuffer(this.buffer);
    gl.deleteProgram(this.program);
  }

  begin() {
    const gl = this.gl;
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.uniform2f(this.viewport, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.clear(gl.COLOR_BUFFER_BIT);
    this.count = 0;
    this.globalAlpha = 1;
  }

  flush() {
    const gl = this.gl;
    if (!this.count) return;
    if (gl.isContextLost()) {
      this.count = 0;
      return;
    }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.data, 0, this.count * STRIDE);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count);
    this.count = 0;
  }

  frame(scale: number, u: number, v: number, x: number, y: number) {
    this.scale = scale;
    this.u = u;
    this.v = v;
    this.x = x;
    this.y = y;
  }

  clipRect(x: number, y: number, w: number, h: number) {
    const s = this.scale;
    this.clip.set([x * s, y * s, (x + w) * s, (y + h) * s, this.x, this.y, this.u, this.v]);
  }
  endClip() {
    this.clip.fill(0);
  }

  private quad(
    x: number,
    y: number,
    w: number,
    h: number,
    css: string,
    radius = 0,
    stroke = 0,
    style = 0,
    param?: number,
    detail = 0,
    effect = 0,
    angle = 0,
  ) {
    if (this.globalAlpha <= 0) return;
    if (this.count === capacity) this.flush();
    const [r, g, b, a] = parse(css);
    const { scale: s, u, v, data, globalAlpha: alpha } = this;
    const c = Math.cos(angle),
      n = Math.sin(angle);
    const i = this.count++ * STRIDE;
    data[i] = this.x + s * (u * x - v * y);
    data[i + 1] = this.y + s * (v * x + u * y);
    data[i + 2] = u * c - v * n;
    data[i + 3] = v * c + u * n;
    data[i + 4] = Math.abs(w * s) * 0.5;
    data[i + 5] = Math.abs(h * s) * 0.5;
    data[i + 6] = radius * s;
    data[i + 7] = stroke * s;
    data[i + 8] = r;
    data[i + 9] = g;
    data[i + 10] = b;
    data[i + 11] = a * alpha;
    data[i + 12] = style;
    data[i + 13] = param ?? a * alpha;
    data[i + 14] = detail;
    data[i + 15] = effect;
    data.set(this.clip, i + 16);
  }

  block(x: number, y: number, w: number, h: number, base: string, skin: BlockSkin, slot: number, flash = 0) {
    this.quad(
      x,
      y,
      w,
      h,
      base,
      0,
      0,
      styles[skin],
      slot,
      skin === 'colourDice' && luminance(base) > 0.72 ? 1 : 0,
      flash,
    );
  }
  outline(x: number, y: number, skin: BlockSkin, blur = 0) {
    this.quad(x, y, 1, 1, this.strokeStyle, 0, this.lineWidth, -2, undefined, styles[skin], blur);
  }

  fillRect(x: number, y: number, w: number, h: number, cut = 0) {
    this.quad(x + w / 2, y + h / 2, w, h, this.fillStyle, 0, 0, cut ? -1 : 0, undefined, cut * this.scale);
  }
  wash(x: number, y: number, w: number, h: number, css: string, bottom: number) {
    this.quad(x + w / 2, y + h / 2, w, h, css, 0, 0, 0, bottom * this.globalAlpha);
  }
  strokeRect(x: number, y: number, w: number, h: number, r = 0, blur = 0, angle = 0) {
    this.quad(x + w / 2, y + h / 2, w, h, this.strokeStyle, r, this.lineWidth, 0, undefined, 0, blur, angle);
  }
  line(x: number, y: number, x2: number, y2: number, blur = 0) {
    const dx = x2 - x,
      dy = y2 - y;
    this.quad(
      x + dx / 2,
      y + dy / 2,
      Math.hypot(dx, dy),
      this.lineWidth,
      this.strokeStyle,
      0,
      0,
      0,
      undefined,
      0,
      blur,
      Math.atan2(dy, dx),
    );
  }
  beginPath() {
    this.path = new Lines();
  }
  moveTo(x: number, y: number) {
    this.path.moveTo(x, y);
  }
  lineTo(x: number, y: number) {
    this.path.lineTo(x, y);
  }
  stroke(path = this.path) {
    const a = path.segments;
    for (let i = 0; i < a.length; i += 4) this.line(a[i], a[i + 1], a[i + 2], a[i + 3]);
  }
}
