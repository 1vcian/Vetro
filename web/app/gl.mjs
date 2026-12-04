// WebGL2 executor of the gfxstream op stream (ADR 0037). The decoder in
// vetro-gfxstream (Rust, inside vetro-wasm) turns the guest's GLES calls into
// ops with host object ids (crates/vetro-gfxstream/src/exec.rs); this runs
// them on one WebGL2 context of an OffscreenCanvas owned by the Worker, in
// batches. Read ops write their results into `out`, in order. Presenting a
// scanout draws its texture on the canvas and hands the frame to the page as
// an ImageBitmap (no readback).
//
// Everything the guest can query was answered by the decoder; the only
// results that come from here are the readbacks (ReadPixels, ReadTexture,
// GetBufferSubData, GetQueryResult).
//
// Diagnostics (ADR 0071): GLES failures set an error flag instead of
// throwing. One getError() per batch finds them (the flags stay set until
// read, so a check every `checkEvery` batches still sees them); a batch that
// reports one turns on, for the next batches, a check after every op, which
// names the first failing op and its arguments (the guest redraws the same
// way, so the error comes back). Each kind (op and error) is reported once,
// with a count. The last batches are kept in a ring and a capture records a
// keyframe and what follows, for a file that replays outside the page.

import * as O from './gl-ops.mjs';
import { BatchRing, copyBatch, decodeCapture, gunzipMaybe, isCapture } from './gl-capture.mjs';

/** Op names by code (gl-ops.mjs). */
export const OP_NAMES = Object.entries(O).reduce((a, [k, v]) => { if (typeof v === 'number') a[v] = k; return a; }, []);

/** WebGL error names. */
export const GL_ERROR_NAMES = {
  0x0500: 'INVALID_ENUM', 0x0501: 'INVALID_VALUE', 0x0502: 'INVALID_OPERATION', 0x0505: 'OUT_OF_MEMORY',
  0x0506: 'INVALID_FRAMEBUFFER_OPERATION', 0x9242: 'CONTEXT_LOST_WEBGL',
};
const errorName = (e) => GL_ERROR_NAMES[e] ?? `0x${e.toString(16)}`;

/** Batches checked op by op after a batch reports an error. */
const PROBE_BATCHES = 64;
/** Wall time between two probes (an error that comes back every frame is named once, then counted per batch). */
const PROBE_INTERVAL_MS = 10_000;
/** Kinds of error kept. */
const MAX_KINDS = 64;
/** Bytes of the first failing batch kept for the capture. */
const MAX_ERROR_BATCH = 4 << 20;

const KIND = ['texture', 'buffer', 'framebuffer', 'renderbuffer', 'shader', 'program', 'vertexArray', 'sampler', 'query', 'transformFeedback'];

// GL enums used here.
const GL = {
  TEXTURE_2D: 0x0DE1, TEXTURE0: 0x84C0, ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893,
  STREAM_DRAW: 0x88E0, FRAMEBUFFER: 0x8D40, READ_FRAMEBUFFER: 0x8CA8, DRAW_FRAMEBUFFER: 0x8CA9,
  RENDERBUFFER: 0x8D41, COLOR_ATTACHMENT0: 0x8CE0, DEPTH_STENCIL_ATTACHMENT: 0x821A,
  DEPTH24_STENCIL8: 0x88F0, PIXEL_PACK_BUFFER: 0x88EB, PIXEL_UNPACK_BUFFER: 0x88EC,
  UNPACK_ALIGNMENT: 0x0CF5, UNPACK_ROW_LENGTH: 0x0CF2, UNPACK_SKIP_ROWS: 0x0CF3, UNPACK_SKIP_PIXELS: 0x0CF4,
  PACK_ALIGNMENT: 0x0D05, PACK_ROW_LENGTH: 0x0D02, PACK_SKIP_ROWS: 0x0D03, PACK_SKIP_PIXELS: 0x0D04,
  TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800, TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
  LINEAR: 0x2601, NEAREST: 0x2600, CLAMP_TO_EDGE: 0x812F, TRIANGLES: 4, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401,
  BLEND: 0x0BE2, CULL_FACE: 0x0B44, DEPTH_TEST: 0x0B71, SCISSOR_TEST: 0x0C11, STENCIL_TEST: 0x0B90,
  RASTERIZER_DISCARD: 0x8C89, QUERY_RESULT: 0x8866, RGBA8: 0x8058,
};

const BLIT_VS = `#version 300 es
out vec2 uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  uv = vec2(p.x, 1.0 - p.y);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;
const BLIT_FS = `#version 300 es
precision mediump float;
uniform sampler2D tex;
in vec2 uv;
out vec4 color;
void main() { color = vec4(texture(tex, uv).rgb, 1.0); }`;

/** The typed array a pixel `type` needs (WebGL checks it). */
function pixelArray(type, bytes) {
  const b = bytes.buffer, o = bytes.byteOffset, n = bytes.byteLength;
  const aligned = (k) => (o % k === 0 ? [b, o] : [bytes.slice().buffer, 0]);
  switch (type) {
    case 0x1400: return new Int8Array(b, o, n);
    case 0x1402: { const [bb, oo] = aligned(2); return new Int16Array(bb, oo, n >> 1); }
    case 0x1403: case 0x8363: case 0x8033: case 0x8034: case 0x140B: { const [bb, oo] = aligned(2); return new Uint16Array(bb, oo, n >> 1); }
    case 0x1404: { const [bb, oo] = aligned(4); return new Int32Array(bb, oo, n >> 2); }
    case 0x1406: { const [bb, oo] = aligned(4); return new Float32Array(bb, oo, n >> 2); }
    case 0x1405: case 0x8368: case 0x84FA: case 0x8C3B: case 0x8C3E: { const [bb, oo] = aligned(4); return new Uint32Array(bb, oo, n >> 2); }
    default: return new Uint8Array(b, o, n);
  }
}

export class WebGlExecutor {
  /**
   * @param {OffscreenCanvas} canvas
   * @param {(bitmap: ImageBitmap, width: number, height: number) => void} onFrame
   */
  constructor(canvas, onFrame) {
    this.canvas = canvas;
    this.onFrame = onFrame;
    const gl = canvas.getContext('webgl2', {
      alpha: false, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 is not available');
    this.gl = gl;
    gl.getExtension('EXT_color_buffer_float');
    gl.getExtension('EXT_color_buffer_half_float');
    this.objs = [null];
    this.programs = new Map(); // id -> { uniforms: [{base, size, name, array}], cache: Map }
    this.program = 0;
    this.scratch = [];
    this.scratchElements = gl.createBuffer();
    this.readFbo = gl.createFramebuffer();
    this.rbSizes = new Map();
    this.texSizes = new Map();
    this.bufferBindings = new Map();
    this.vao = 0;
    this.vaoElements = new Map();
    this.elementBuffers = new Map();
    this.stats = { batches: 0, ops: 0, frames: 0, errors: 0 };
    /**
     * Wall time on this thread (ms, ADR 0080's measurement): every batch,
     * and of it the synchronous points: read-backs the guest waits for
     * (`read`), the error checks (`check`), program links with their status
     * query (`link`), presents (`present`).
     */
    this.timing = { execMs: 0, readMs: 0, reads: 0, checkMs: 0, linkMs: 0, links: 0, presentMs: 0 };
    this.log = [];
    /** GL errors (ADR 0071): `checkEvery` 0 turns the checks off; `everyOp` checks after every op. */
    this.diag = {
      checkEvery: 1, everyOp: false, checks: 0, checkMs: 0, ringMs: 0, batchErrors: 0, probes: 0, probeLeft: 0, probeAt: -Infinity,
      probeNamed: false, pending: null, kinds: new Map(), contextLost: false, version: 0, errorBatch: null,
      restoring: false,
    };
    /** The last batches (BatchRing), or null. */
    this.ring = null;
    /** A capture in progress: { parts, bytes, batches, frames, maxFrames, maxBytes, done }. */
    this.capture = null;
    const vs = this.#compile(gl.VERTEX_SHADER, BLIT_VS);
    const fs = this.#compile(gl.FRAGMENT_SHADER, BLIT_FS);
    this.blit = gl.createProgram();
    gl.attachShader(this.blit, vs);
    gl.attachShader(this.blit, fs);
    gl.linkProgram(this.blit);
    this.blitTex = gl.getUniformLocation(this.blit, 'tex');
    this.blitVao = gl.createVertexArray();
    this.blitSampler = gl.createSampler();
    gl.samplerParameteri(this.blitSampler, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.samplerParameteri(this.blitSampler, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
  }

  /** The limits the fixed profile promises (crates/vetro-gfxstream/src/caps.rs). */
  static check(gl) {
    const need = [[gl.MAX_TEXTURE_SIZE, 4096], [gl.MAX_RENDERBUFFER_SIZE, 4096], [gl.MAX_VERTEX_ATTRIBS, 16],
      [gl.MAX_TEXTURE_IMAGE_UNITS, 16], [gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS, 32], [gl.MAX_DRAW_BUFFERS, 4],
      [gl.MAX_VERTEX_UNIFORM_VECTORS, 256], [gl.MAX_FRAGMENT_UNIFORM_VECTORS, 224], [gl.MAX_VARYING_VECTORS, 15]];
    return need.filter(([p, v]) => gl.getParameter(p) < v).map(([p, v]) => `0x${p.toString(16)} < ${v}`);
  }

  #compile(type, src) {
    const gl = this.gl;
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    return s;
  }

  #warn(what) {
    this.stats.errors++;
    if (this.log.length < 200) this.log.push(what);
  }

  #obj(id) { return id ? this.objs[id] ?? null : null; }

  #location(loc) {
    const p = this.programs.get(this.program);
    if (!p) return null;
    let l = p.cache.get(loc);
    if (l !== undefined) return l;
    l = null;
    for (const u of p.uniforms) {
      if (loc >= u.base && loc < u.base + u.size) {
        const name = u.array ? `${u.name}[${loc - u.base}]` : u.name;
        l = this.gl.getUniformLocation(this.objs[this.program], name);
        break;
      }
    }
    p.cache.set(loc, l);
    return l;
  }

  /**
   * Runs one batch.
   * @param {Uint32Array} w  the op words
   * @param {Uint8Array} blob
   * @param {Uint8Array} out  read results, in order
   */
  execute(w, blob, out) {
    const t0 = performance.now();
    try {
      this.#execute(w, blob, out);
    } finally {
      this.timing.execMs += performance.now() - t0;
    }
  }

  /** A timed synchronous point (`what`: read, link, present). */
  #timed(what, f) {
    const t0 = performance.now();
    try {
      return f();
    } finally {
      const t = this.timing;
      t[`${what}Ms`] += performance.now() - t0;
      if (what !== 'present') t[`${what}s`]++;
    }
  }

  #execute(w, blob, out) {
    const gl = this.gl;
    const f = new Float32Array(w.buffer, w.byteOffset, w.length);
    const i32 = new Int32Array(w.buffer, w.byteOffset, w.length);
    const bytes = (off, len) => blob.subarray(off, off + len);
    const f32s = (off, len) => pixelArray(0x1406, bytes(off, len));
    const i32s = (off, len) => pixelArray(0x1404, bytes(off, len));
    const u32s = (off, len) => pixelArray(0x1405, bytes(off, len));
    // A copy: TextDecoder refuses views of the threads build's shared memory.
    const text = (off, len) => new TextDecoder().decode(bytes(off, len).slice());
    let o = 0;
    this.stats.batches++;
    const d = this.diag;
    const probe = d.everyOp || d.probeLeft > 0;
    for (let i = 0; i < w.length;) {
      const h = w[i], code = h >>> 16, n = h & 0xffff, a = i + 1;
      if (n === 0) break;
      this.stats.ops++;
      try {
        switch (code) {
          case O.Create: {
            const kind = KIND[w[a]], id = w[a + 1];
            let x = null;
            switch (kind) {
              case 'texture': x = gl.createTexture(); break;
              case 'buffer': x = gl.createBuffer(); break;
              case 'framebuffer': x = gl.createFramebuffer(); break;
              case 'renderbuffer': x = gl.createRenderbuffer(); break;
              case 'shader': x = gl.createShader(w[a + 2]); break;
              case 'program': x = gl.createProgram(); this.programs.set(id, { uniforms: [], cache: new Map() }); break;
              case 'vertexArray': x = gl.createVertexArray(); break;
              case 'sampler': x = gl.createSampler(); break;
              case 'query': x = gl.createQuery(); break;
              case 'transformFeedback': x = gl.createTransformFeedback(); break;
            }
            this.objs[id] = x;
            break;
          }
          case O.Delete: {
            const kind = KIND[w[a]], id = w[a + 1], x = this.objs[id];
            if (kind === 'buffer') {
              gl.deleteBuffer(this.elementBuffers.get(id)?.buffer ?? null);
              this.elementBuffers.delete(id);
              for (const [target, bound] of this.bufferBindings) if (bound === id) this.bufferBindings.set(target, 0);
              if (this.vaoElements.get(this.vao) === id) this.vaoElements.set(this.vao, 0);
            } else if (kind === 'vertexArray') {
              this.vaoElements.delete(id);
              if (this.vao === id) this.vao = 0;
            }
            if (x) {
              const del = { texture: 'deleteTexture', buffer: 'deleteBuffer', framebuffer: 'deleteFramebuffer',
                renderbuffer: 'deleteRenderbuffer', shader: 'deleteShader', program: 'deleteProgram',
                vertexArray: 'deleteVertexArray', sampler: 'deleteSampler', query: 'deleteQuery',
                transformFeedback: 'deleteTransformFeedback' }[kind];
              gl[del](x);
            }
            this.objs[id] = null;
            this.texSizes.delete(id);
            this.programs.delete(id);
            break;
          }
          case O.Enable: gl.enable(w[a]); break;
          case O.Disable: gl.disable(w[a]); break;
          case O.BlendColor: gl.blendColor(f[a], f[a + 1], f[a + 2], f[a + 3]); break;
          case O.BlendEquationSeparate: gl.blendEquationSeparate(w[a], w[a + 1]); break;
          case O.BlendFuncSeparate: gl.blendFuncSeparate(w[a], w[a + 1], w[a + 2], w[a + 3]); break;
          case O.ColorMask: gl.colorMask(!!w[a], !!w[a + 1], !!w[a + 2], !!w[a + 3]); break;
          case O.DepthMask: gl.depthMask(!!w[a]); break;
          case O.StencilMaskSeparate: gl.stencilMaskSeparate(w[a], w[a + 1]); break;
          case O.ClearColor: gl.clearColor(f[a], f[a + 1], f[a + 2], f[a + 3]); break;
          case O.ClearDepth: gl.clearDepth(f[a]); break;
          case O.ClearStencil: gl.clearStencil(i32[a]); break;
          case O.CullFace: gl.cullFace(w[a]); break;
          case O.FrontFace: gl.frontFace(w[a]); break;
          case O.DepthFunc: gl.depthFunc(w[a]); break;
          case O.DepthRange: gl.depthRange(f[a], f[a + 1]); break;
          case O.LineWidth: gl.lineWidth(f[a]); break;
          case O.PolygonOffset: gl.polygonOffset(f[a], f[a + 1]); break;
          case O.SampleCoverage: gl.sampleCoverage(f[a], !!w[a + 1]); break;
          case O.Scissor: gl.scissor(i32[a], i32[a + 1], i32[a + 2], i32[a + 3]); break;
          case O.Viewport: gl.viewport(i32[a], i32[a + 1], i32[a + 2], i32[a + 3]); break;
          case O.StencilFuncSeparate: gl.stencilFuncSeparate(w[a], w[a + 1], i32[a + 2], w[a + 3]); break;
          case O.StencilOpSeparate: gl.stencilOpSeparate(w[a], w[a + 1], w[a + 2], w[a + 3]); break;
          case O.Hint: gl.hint(w[a], w[a + 1]); break;
          case O.PixelStorei: gl.pixelStorei(w[a], i32[a + 1]); break;
          case O.ActiveTexture: gl.activeTexture(w[a]); break;
          case O.BindTexture: gl.bindTexture(w[a], this.#obj(w[a + 1])); break;
          case O.BindSampler: gl.bindSampler(w[a], this.#obj(w[a + 1])); break;
          case O.UseProgram: gl.useProgram(this.#obj(w[a])); this.program = w[a]; break;
          case O.BindVertexArray: gl.bindVertexArray(this.#obj(w[a])); this.vao = w[a]; break;
          case O.BindBuffer:
            if (w[a] === GL.ELEMENT_ARRAY_BUFFER) {
              this.vaoElements.set(this.vao, w[a + 1]);
              gl.bindBuffer(w[a], this.#elementBuffer(w[a + 1])?.buffer ?? null);
            } else {
              this.bufferBindings.set(w[a], w[a + 1]);
              gl.bindBuffer(w[a], this.#obj(w[a + 1]));
            }
            break;
          case O.BindBufferRange:
            this.bufferBindings.set(w[a], w[a + 2]);
            if (w[a + 4] === 0) gl.bindBufferBase(w[a], w[a + 1], this.#obj(w[a + 2]));
            else gl.bindBufferRange(w[a], w[a + 1], this.#obj(w[a + 2]), w[a + 3], w[a + 4]);
            break;
          case O.BindFramebuffer: gl.bindFramebuffer(w[a], this.#obj(w[a + 1])); break;
          case O.BindRenderbuffer: gl.bindRenderbuffer(GL.RENDERBUFFER, this.#obj(w[a])); break;
          case O.BindTransformFeedback: gl.bindTransformFeedback(0x8E22, this.#obj(w[a])); break;
          case O.VertexAttrib4f: gl.vertexAttrib4f(w[a], f[a + 1], f[a + 2], f[a + 3], f[a + 4]); break;
          case O.VertexAttribI4i: gl.vertexAttribI4i(w[a], i32[a + 1], i32[a + 2], i32[a + 3], i32[a + 4]); break;
          case O.VertexAttribI4ui: gl.vertexAttribI4ui(w[a], w[a + 1], w[a + 2], w[a + 3], w[a + 4]); break;
          case O.Clear: gl.clear(w[a]); break;
          case O.ClearBufferiv: gl.clearBufferiv(w[a], i32[a + 1], i32s(w[a + 2], w[a + 3])); break;
          case O.ClearBufferuiv: gl.clearBufferuiv(w[a], i32[a + 1], u32s(w[a + 2], w[a + 3])); break;
          case O.ClearBufferfv: gl.clearBufferfv(w[a], i32[a + 1], f32s(w[a + 2], w[a + 3])); break;
          case O.ClearBufferfi: gl.clearBufferfi(w[a], i32[a + 1], f[a + 2], i32[a + 3]); break;
          case O.DrawArrays: gl.drawArrays(w[a], i32[a + 1], i32[a + 2]); break;
          case O.DrawElements: this.#syncElements(); gl.drawElements(w[a], i32[a + 1], w[a + 2], w[a + 3]); break;
          case O.DrawArraysInstanced: gl.drawArraysInstanced(w[a], i32[a + 1], i32[a + 2], i32[a + 3]); break;
          case O.DrawElementsInstanced: this.#syncElements(); gl.drawElementsInstanced(w[a], i32[a + 1], w[a + 2], w[a + 3], i32[a + 4]); break;
          case O.DrawRangeElements: this.#syncElements(); gl.drawRangeElements(w[a], w[a + 1], w[a + 2], i32[a + 3], w[a + 4], w[a + 5]); break;
          case O.BufferData: {
            // target, size, blob, usage
            const len = w[a + 3];
            this.#bufferCall(w[a], (target) => gl.bufferData(target, len ? bytes(w[a + 2], len) : w[a + 1], w[a + 4]), true);
            break;
          }
          case O.BufferSubData: this.#bufferCall(w[a], (target) => gl.bufferSubData(target, w[a + 1], bytes(w[a + 2], w[a + 3])), true); break;
          case O.CopyBufferSubData: {
            const read = gl.getParameter(gl.COPY_READ_BUFFER_BINDING), write = gl.getParameter(gl.COPY_WRITE_BUFFER_BINDING);
            const dst = this.#boundBuffer(w[a + 1]);
            gl.bindBuffer(gl.COPY_READ_BUFFER, this.#obj(this.#boundBuffer(w[a])));
            gl.bindBuffer(gl.COPY_WRITE_BUFFER, this.#obj(dst));
            gl.copyBufferSubData(gl.COPY_READ_BUFFER, gl.COPY_WRITE_BUFFER, w[a + 2], w[a + 3], w[a + 4]);
            gl.bindBuffer(gl.COPY_READ_BUFFER, read);
            gl.bindBuffer(gl.COPY_WRITE_BUFFER, write);
            this.#bufferChanged(dst);
            break;
          }
          case O.TexImage2D: {
            const [t, lv, ifmt, wd, ht, b, fmt, ty, pbo, off, len] = w.subarray(a, a + 11);
            if (pbo) gl.texImage2D(t, lv, ifmt, wd, ht, b, fmt, ty, pbo - 1);
            else gl.texImage2D(t, lv, ifmt, wd, ht, b, fmt, ty, len ? pixelArray(ty, bytes(off, len)) : null);
            break;
          }
          case O.TexSubImage2D: {
            const [t, lv, x, y, wd, ht, fmt, ty, pbo, off, len] = w.subarray(a, a + 11);
            if (pbo) gl.texSubImage2D(t, lv, x, y, wd, ht, fmt, ty, pbo - 1);
            else if (len) gl.texSubImage2D(t, lv, x, y, wd, ht, fmt, ty, pixelArray(ty, bytes(off, len)));
            break;
          }
          case O.TexImage3D: {
            const [t, lv, ifmt, wd, ht, dp, b, fmt, ty, pbo, off, len] = w.subarray(a, a + 12);
            if (pbo) gl.texImage3D(t, lv, ifmt, wd, ht, dp, b, fmt, ty, pbo - 1);
            else gl.texImage3D(t, lv, ifmt, wd, ht, dp, b, fmt, ty, len ? pixelArray(ty, bytes(off, len)) : null);
            break;
          }
          case O.TexSubImage3D: {
            const [t, lv, x, y, z, wd, ht, dp, fmt, ty, pbo, off, len] = w.subarray(a, a + 13);
            if (pbo) gl.texSubImage3D(t, lv, x, y, z, wd, ht, dp, fmt, ty, pbo - 1);
            else if (len) gl.texSubImage3D(t, lv, x, y, z, wd, ht, dp, fmt, ty, pixelArray(ty, bytes(off, len)));
            break;
          }
          case O.CompressedTexImage2D: {
            const [t, lv, ifmt, wd, ht, b, off, len] = w.subarray(a, a + 8);
            gl.compressedTexImage2D(t, lv, ifmt, wd, ht, b, bytes(off, len));
            break;
          }
          case O.CompressedTexSubImage2D: {
            const [t, lv, x, y, wd, ht, fmt, off, len] = w.subarray(a, a + 9);
            gl.compressedTexSubImage2D(t, lv, x, y, wd, ht, fmt, bytes(off, len));
            break;
          }
          case O.CopyTexImage2D: gl.copyTexImage2D(w[a], i32[a + 1], w[a + 2], i32[a + 3], i32[a + 4], i32[a + 5], i32[a + 6], i32[a + 7]); break;
          case O.CopyTexSubImage2D: gl.copyTexSubImage2D(w[a], i32[a + 1], i32[a + 2], i32[a + 3], i32[a + 4], i32[a + 5], i32[a + 6], i32[a + 7]); break;
          case O.CopyTexSubImage3D: gl.copyTexSubImage3D(w[a], i32[a + 1], i32[a + 2], i32[a + 3], i32[a + 4], i32[a + 5], i32[a + 6], i32[a + 7], i32[a + 8]); break;
          case O.TexParameteri: gl.texParameteri(w[a], w[a + 1], i32[a + 2]); break;
          case O.TexParameterf: gl.texParameterf(w[a], w[a + 1], f[a + 2]); break;
          case O.GenerateMipmap: gl.generateMipmap(w[a]); break;
          case O.TexStorage2D: gl.texStorage2D(w[a], i32[a + 1], w[a + 2], i32[a + 3], i32[a + 4]); break;
          case O.TexStorage3D: gl.texStorage3D(w[a], i32[a + 1], w[a + 2], i32[a + 3], i32[a + 4], i32[a + 5]); break;
          case O.SamplerParameteri: gl.samplerParameteri(this.#obj(w[a]), w[a + 1], i32[a + 2]); break;
          case O.SamplerParameterf: gl.samplerParameterf(this.#obj(w[a]), w[a + 1], f[a + 2]); break;
          case O.RenderbufferStorage: gl.renderbufferStorage(GL.RENDERBUFFER, w[a], i32[a + 1], i32[a + 2]); break;
          case O.RenderbufferStorageMultisample: gl.renderbufferStorageMultisample(GL.RENDERBUFFER, i32[a], w[a + 1], i32[a + 2], i32[a + 3]); break;
          case O.FramebufferTexture2D: gl.framebufferTexture2D(w[a], w[a + 1], w[a + 2], this.#obj(w[a + 3]), i32[a + 4]); break;
          case O.FramebufferRenderbuffer: gl.framebufferRenderbuffer(w[a], w[a + 1], w[a + 2], this.#obj(w[a + 3])); break;
          case O.FramebufferTextureLayer: gl.framebufferTextureLayer(w[a], w[a + 1], this.#obj(w[a + 2]), i32[a + 3], i32[a + 4]); break;
          case O.DrawBuffers: gl.drawBuffers(Array.from(w.subarray(a, i + n))); break;
          case O.ReadBuffer: gl.readBuffer(w[a]); break;
          case O.BlitFramebuffer: gl.blitFramebuffer(i32[a], i32[a + 1], i32[a + 2], i32[a + 3], i32[a + 4], i32[a + 5], i32[a + 6], i32[a + 7], w[a + 8], w[a + 9]); break;
          case O.InvalidateFramebuffer: gl.invalidateFramebuffer(w[a], Array.from(w.subarray(a + 1, i + n))); break;
          case O.ShaderSource: gl.shaderSource(this.#obj(w[a]), text(w[a + 1], w[a + 2])); break;
          case O.CompileShader: {
            const s = this.#obj(w[a]);
            gl.compileShader(s);
            break;
          }
          case O.AttachShader: gl.attachShader(this.#obj(w[a]), this.#obj(w[a + 1])); break;
          case O.DetachShader: gl.detachShader(this.#obj(w[a]), this.#obj(w[a + 1])); break;
          case O.BindAttribLocation: gl.bindAttribLocation(this.#obj(w[a]), w[a + 1], text(w[a + 2], w[a + 3])); break;
          case O.LinkProgram: {
            const p = this.#obj(w[a]);
            // Host compiler messages stay here (the guest was told "success").
            if (!this.#timed('link', () => (gl.linkProgram(p), gl.getProgramParameter(p, gl.LINK_STATUS)))) {
              this.#warn(`link of program ${w[a]} failed: ${gl.getProgramInfoLog(p)}`);
              for (const s of gl.getAttachedShaders(p) ?? []) {
                if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) this.#warn(`  shader: ${gl.getShaderInfoLog(s)}`);
              }
            }
            break;
          }
          case O.ProgramUniforms: {
            const id = w[a];
            const count = (n - 4) / 5;
            const [boff, blen] = [w[i + n - 2], w[i + n - 1]];
            const names = bytes(boff, blen);
            const uniforms = [];
            for (let k = 0; k < count; k++) {
              const b = a + 1 + 5 * k;
              uniforms.push({ base: w[b], size: w[b + 1], name: new TextDecoder().decode(names.slice(w[b + 2], w[b + 2] + w[b + 3])), array: !!w[b + 4] });
            }
            this.programs.set(id, { uniforms, cache: new Map() });
            break;
          }
          case O.Uniformfv: case O.Uniformiv: case O.Uniformuiv: {
            const [loc, , comps, off, len] = w.subarray(a, a + 5);
            const l = this.#location(loc);
            if (!l) break;
            const data = code === O.Uniformfv ? f32s(off, len) : code === O.Uniformiv ? i32s(off, len) : u32s(off, len);
            const fn = ['', '1', '2', '3', '4'][comps] + (code === O.Uniformfv ? 'fv' : code === O.Uniformiv ? 'iv' : 'uiv');
            gl['uniform' + fn](l, data);
            break;
          }
          case O.UniformMatrixfv: {
            const [loc, , , c, r, tr, off, len] = w.subarray(a, a + 8);
            const l = this.#location(loc);
            if (!l) break;
            const name = c === r ? `uniformMatrix${c}fv` : `uniformMatrix${c}x${r}fv`;
            gl[name](l, !!tr, f32s(off, len));
            break;
          }
          case O.UniformBlockBinding: gl.uniformBlockBinding(this.#obj(w[a]), w[a + 1], w[a + 2]); break;
          case O.VertexAttribPointer: gl.vertexAttribPointer(w[a], i32[a + 1], w[a + 2], !!w[a + 3], i32[a + 4], w[a + 5]); break;
          case O.VertexAttribIPointer: gl.vertexAttribIPointer(w[a], i32[a + 1], w[a + 2], i32[a + 3], w[a + 4]); break;
          case O.EnableVertexAttribArray: gl.enableVertexAttribArray(w[a]); break;
          case O.DisableVertexAttribArray: gl.disableVertexAttribArray(w[a]); break;
          case O.VertexAttribDivisor: gl.vertexAttribDivisor(w[a], w[a + 1]); break;
          case O.VertexData: case O.VertexIData: {
            const idx = w[a];
            const int = code === O.VertexIData;
            const [off, len, restore] = int ? w.subarray(a + 3, a + 6) : w.subarray(a + 4, a + 7);
            const buf = this.scratch[idx] ??= gl.createBuffer();
            gl.bindBuffer(GL.ARRAY_BUFFER, buf);
            gl.bufferData(GL.ARRAY_BUFFER, bytes(off, len), GL.STREAM_DRAW);
            if (int) gl.vertexAttribIPointer(idx, i32[a + 1], w[a + 2], 0, 0);
            else gl.vertexAttribPointer(idx, i32[a + 1], w[a + 2], !!w[a + 3], 0, 0);
            gl.bindBuffer(GL.ARRAY_BUFFER, this.#obj(restore));
            break;
          }
          case O.DrawElementsData: case O.DrawElementsInstancedData: {
            const inst = code === O.DrawElementsInstancedData;
            const [off, len, restore] = inst ? w.subarray(a + 4, a + 7) : w.subarray(a + 3, a + 6);
            gl.bindBuffer(GL.ELEMENT_ARRAY_BUFFER, this.scratchElements);
            gl.bufferData(GL.ELEMENT_ARRAY_BUFFER, bytes(off, len), GL.STREAM_DRAW);
            if (inst) gl.drawElementsInstanced(w[a], i32[a + 1], w[a + 2], 0, i32[a + 3]);
            else gl.drawElements(w[a], i32[a + 1], w[a + 2], 0);
            gl.bindBuffer(GL.ELEMENT_ARRAY_BUFFER, this.#elementBuffer(restore)?.buffer ?? null);
            break;
          }
          case O.BeginQuery: gl.beginQuery(w[a], this.#obj(w[a + 1])); break;
          case O.EndQuery: gl.endQuery(w[a]); break;
          case O.BeginTransformFeedback: gl.beginTransformFeedback(w[a]); break;
          case O.EndTransformFeedback:
            gl.endTransformFeedback();
            for (const entry of this.elementBuffers.values()) entry.dirty = true;
            break;
          case O.PauseTransformFeedback:
            gl.pauseTransformFeedback();
            for (const entry of this.elementBuffers.values()) entry.dirty = true;
            break;
          case O.ResumeTransformFeedback: gl.resumeTransformFeedback(); break;
          case O.Flush: gl.flush(); break;
          case O.Finish: break; // WebGL's finish would only stall; results are read explicitly
          case O.ReadPixels: {
            const [x, y, wd, ht, fmt, ty, pbo, len] = w.subarray(a, a + 8);
            if (pbo) {
              gl.readPixels(x, y, wd, ht, fmt, ty, pbo - 1);
              this.#bufferChanged(this.#boundBuffer(GL.PIXEL_PACK_BUFFER));
            }
            else { this.#timed('read', () => gl.readPixels(x, y, wd, ht, fmt, ty, pixelArray(ty, out.subarray(o, o + len)))); o += len; }
            break;
          }
          case O.GetBufferSubData: {
            const [t, off, len] = w.subarray(a, a + 3);
            this.#timed('read', () => this.#bufferCall(t, (target) => gl.getBufferSubData(target, off, out.subarray(o, o + len))));
            o += len;
            break;
          }
          case O.GetQueryResult: {
            // WebGL makes results available only after the task ends: the
            // synchronous answer is 0 (see docs/specs/gfxstream.md).
            new DataView(out.buffer, out.byteOffset + o, 4).setUint32(0, 0, true);
            o += 4;
            break;
          }
          case O.TexAlloc: this.#texAlloc(...w.subarray(a, a + 6)); break;
          case O.TexUpload: {
            const [tex, x, y, wd, ht, fmt, ty, off, len] = w.subarray(a, a + 9);
            this.#texUpload(tex, x, y, wd, ht, fmt, ty, pixelArray(ty, bytes(off, len)));
            break;
          }
          case O.ReadTexture: {
            const [tex, x, y, wd, ht, fmt, ty, len] = w.subarray(a, a + 8);
            this.#timed('read', () => this.#readTexture(tex, x, y, wd, ht, fmt, ty, out.subarray(o, o + len)));
            o += len;
            break;
          }
          case O.SurfaceAttach: this.#surfaceAttach(...w.subarray(a, a + 5)); break;
          case O.Present: this.#timed('present', () => this.#present(w[a], w[a + 1], w[a + 2])); break;
          case O.SurfaceFlush: this.#surfaceFlush(...w.subarray(a, a + 5)); break;
          case O.ResetAll: {
            // A snapshot's restore replays every object from here to its
            // ResetState: errors left before it belong to earlier batches.
            const e = d.checkEvery && !d.contextLost ? gl.getError() : 0;
            if (e) this.#batchError(e, w, blob, out);
            this.#resetAll();
            d.restoring = true;
            break;
          }
          case O.ResetState:
            if (d.restoring) this.#restoreChecked();
            this.#resetState();
            break;
          case O.ReadTextureLevel: {
            const [tex, image, level, wd, ht, len] = w.subarray(a, a + 6);
            this.#timed('read', () => this.#readLevel(tex, image, level, wd, ht, out.subarray(o, o + len)));
            o += len;
            break;
          }
          case O.ReadBufferData: {
            const [id, element, len] = w.subarray(a, a + 3);
            this.#timed('read', () => this.#withBuffer(id, element, (t) => gl.getBufferSubData(t, 0, out.subarray(o, o + len))));
            o += len;
            break;
          }
          case O.BufferUpload: {
            const [id, element, usage, off, len] = w.subarray(a, a + 5);
            this.#withBuffer(id, element, (t) => gl.bufferData(t, bytes(off, len), usage));
            this.#bufferChanged(id);
            break;
          }
          default: this.#warn(`unknown op ${code}`);
        }
      } catch (e) {
        this.#warn(`op ${OP_NAMES[code] ?? code}: ${e.message}`);
      }
      if (probe) {
        const e = gl.getError();
        if (e) this.#opError(e, code, w.subarray(a, i + n));
      }
      i += n;
    }
    this.#afterBatch(w, blob, out, probe);
  }

  /** The batch's error check, then the ring and the capture. */
  #afterBatch(w, blob, out, probed) {
    const d = this.diag;
    if (probed) {
      if (!d.everyOp && --d.probeLeft === 0) this.#probeEnded();
      else if (!d.everyOp && d.probeNamed) { d.probeLeft = 0; this.#probeEnded(); }
    } else if (d.checkEvery && !d.contextLost && this.stats.batches % d.checkEvery === 0) {
      const t0 = performance.now();
      const e = this.gl.getError();
      d.checks++;
      d.checkMs += performance.now() - t0;
      this.timing.checkMs += performance.now() - t0;
      if (e) this.#batchError(e, w, blob, out);
    }
    if (this.ring) {
      const t0 = performance.now();
      this.ring.push(w, blob, out, t0);
      d.ringMs += performance.now() - t0;
    }
    const c = this.capture;
    if (c && !c.done) {
      const b = copyBatch(w, blob, out);
      c.parts.push(b);
      c.bytes += b.byteLength;
      c.batches++;
      if (c.frames >= c.maxFrames || c.bytes >= c.maxBytes) this.#captureDone(c.frames >= c.maxFrames ? 'frames' : 'bytes');
    }
  }

  /**
   * The end of a snapshot restore's replay: an error it left is reported as
   * the restore's now (the replay does not come back, so a probe of the next
   * batches could not name it, and a later batch would get the blame).
   */
  #restoreChecked() {
    const d = this.diag;
    d.restoring = false;
    if (!d.checkEvery && !d.everyOp) return;
    const errors = [];
    for (let k = 0, e; k < 8 && (e = this.gl.getError()); k++) errors.push(e);
    if (!errors.length) return;
    if (errors.includes(0x9242) || this.gl.isContextLost()) {
      d.contextLost = true;
      this.#kind('context lost', { op: null, error: 'CONTEXT_LOST_WEBGL', args: [] });
      return;
    }
    const names = errors.map(errorName).join('+');
    this.#kind(`restore ${names}`, {
      op: null, error: names, args: [], phase: 'restore',
      note: "left by the snapshot restore's replay of the graphics objects; ?gldiag=ops names the op",
    });
  }

  /** A batch left error flags set: read them all, then name the op in the next batches. */
  #batchError(first, w, blob, out) {
    const d = this.diag;
    const errors = [first];
    for (let k = 0, e; k < 8 && (e = this.gl.getError()); k++) errors.push(e);
    if (errors.includes(0x9242) || this.gl.isContextLost()) {
      d.contextLost = true;
      this.#kind('context lost', { op: null, error: 'CONTEXT_LOST_WEBGL', args: [] });
      return;
    }
    d.batchErrors++;
    if (!d.errorBatch) {
      const len = 12 + w.byteLength + blob.byteLength + out.byteLength;
      if (len <= MAX_ERROR_BATCH) d.errorBatch = { batch: this.stats.batches, errors: errors.map(errorName), bytes: copyBatch(w, blob, out) };
    }
    d.pending ??= { errors: errors.map(errorName), batch: this.stats.batches, at: performance.now() };
    const now = performance.now();
    if (now - d.probeAt >= PROBE_INTERVAL_MS) {
      d.probeAt = now;
      d.probes++;
      d.probeLeft = PROBE_BATCHES;
      d.probeNamed = false;
    }
  }

  /** Op `code` (arguments `args`) left error `e` while probing. */
  #opError(e, code, args) {
    const d = this.diag;
    for (let k = 0; k < 8 && this.gl.getError(); k++);
    if (e === 0x9242) {
      d.contextLost = true;
      this.#kind('context lost', { op: null, error: 'CONTEXT_LOST_WEBGL', args: [] });
      return;
    }
    const op = OP_NAMES[code] ?? `op${code}`;
    d.probeNamed = true;
    d.pending = null;
    const info = { op, error: errorName(e), args: Array.from(args.subarray(0, 16), (x) => `0x${x.toString(16)}`) };
    if (d.restoring) info.phase = 'restore';
    this.#kind(`${op} ${errorName(e)}`, info);
  }

  /** A probe found nothing: the error did not come back while it was on. */
  #probeEnded() {
    const d = this.diag;
    if (d.pending && !d.probeNamed) {
      // The batch that reported it, not the one where the probe ended.
      this.#kind(`batch ${d.pending.errors.join('+')}`, { op: null, error: d.pending.errors.join('+'), args: [], note: 'op not identified: the error did not come back while every op was checked' }, d.pending.batch);
    }
    d.pending = null;
  }

  /** Counts an error kind (seen in batch `batch`); a new one is reported (`diag.version` changes). */
  #kind(key, info, batch = this.stats.batches) {
    const d = this.diag;
    const k = d.kinds.get(key);
    if (k) {
      k.count++;
      k.lastBatch = batch;
      return;
    }
    if (d.kinds.size >= MAX_KINDS) return;
    d.kinds.set(key, { key, ...info, count: 1, firstBatch: batch, lastBatch: batch, frame: this.stats.frames, at: performance.now() });
    d.version++;
  }

  /** The error report (JSON-able): checks, their cost, the kinds. */
  errorReport() {
    const d = this.diag;
    return {
      checkEvery: d.checkEvery, everyOp: d.everyOp, checks: d.checks, checkMs: +d.checkMs.toFixed(3), ringMs: +d.ringMs.toFixed(3),
      batchErrors: d.batchErrors, probes: d.probes, contextLost: d.contextLost, version: d.version,
      kinds: [...d.kinds.values()],
    };
  }

  /**
   * Starts a capture after `keyframe` (Recorder batches from
   * `Machine.glCaptureKeyframe`): the next batches are appended until
   * `maxFrames` presents or `maxBytes`; `finish()` (or those limits) ends it.
   * Returns a Promise of { parts, bytes, batches, frames, screen, why }
   * (`screen`: the last frame presented, RGBA rows from the top, or null).
   */
  startCapture(keyframe, { maxFrames = 3, maxBytes = 128 << 20 } = {}) {
    if (this.capture && !this.capture.done) this.#captureDone('replaced');
    let resolve;
    const done = new Promise((r) => { resolve = r; });
    this.capture = { parts: [keyframe], bytes: keyframe.byteLength, keyframeBytes: keyframe.byteLength, batches: 0, frames: 0, startFrames: this.stats.frames, maxFrames, maxBytes, done: false, resolve };
    return done;
  }

  /** Ends the capture in progress (`why`: what stopped it). */
  finishCapture(why = 'time') {
    if (this.capture && !this.capture.done) this.#captureDone(why);
  }

  #captureDone(why) {
    const c = this.capture;
    c.done = true;
    this.capture = null;
    c.resolve({ parts: c.parts, bytes: c.bytes, keyframeBytes: c.keyframeBytes, batches: c.batches, frames: c.frames, screen: c.screen ?? null, why });
  }

  /** What a bug report needs to know about this context: names, limits, extensions. */
  deviceInfo() {
    const gl = this.gl;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const p = (k) => { const v = gl.getParameter(k); return v && typeof v === 'object' ? Array.from(v) : v; };
    const limits = {};
    for (const k of ['MAX_TEXTURE_SIZE', 'MAX_RENDERBUFFER_SIZE', 'MAX_CUBE_MAP_TEXTURE_SIZE', 'MAX_3D_TEXTURE_SIZE',
      'MAX_ARRAY_TEXTURE_LAYERS', 'MAX_VERTEX_ATTRIBS', 'MAX_TEXTURE_IMAGE_UNITS', 'MAX_VERTEX_TEXTURE_IMAGE_UNITS',
      'MAX_COMBINED_TEXTURE_IMAGE_UNITS', 'MAX_DRAW_BUFFERS', 'MAX_COLOR_ATTACHMENTS', 'MAX_SAMPLES',
      'MAX_VERTEX_UNIFORM_VECTORS', 'MAX_FRAGMENT_UNIFORM_VECTORS', 'MAX_VARYING_VECTORS', 'MAX_UNIFORM_BLOCK_SIZE',
      'MAX_UNIFORM_BUFFER_BINDINGS', 'MAX_VIEWPORT_DIMS', 'ALIASED_POINT_SIZE_RANGE', 'ALIASED_LINE_WIDTH_RANGE']) {
      limits[k] = p(gl[k]);
    }
    return {
      vendor: p(gl.VENDOR), renderer: p(gl.RENDERER), version: p(gl.VERSION), glsl: p(gl.SHADING_LANGUAGE_VERSION),
      unmaskedVendor: dbg ? p(dbg.UNMASKED_VENDOR_WEBGL) : null, unmaskedRenderer: dbg ? p(dbg.UNMASKED_RENDERER_WEBGL) : null,
      limits, belowProfile: WebGlExecutor.check(gl), extensions: gl.getSupportedExtensions() ?? [],
    };
  }

  /** Deletes every object and resets the context (before a snapshot restore). */
  #resetAll() {
    const gl = this.gl;
    for (let id = 1; id < this.objs.length; id++) {
      const x = this.objs[id];
      if (!x) continue;
      for (const del of ['deleteTexture', 'deleteBuffer', 'deleteFramebuffer', 'deleteRenderbuffer', 'deleteShader',
        'deleteProgram', 'deleteVertexArray', 'deleteSampler', 'deleteQuery', 'deleteTransformFeedback']) {
        // The right one is the one whose type matches; the others only warn
        // (INVALID_OPERATION), so test the type first.
        const is = { deleteTexture: gl.isTexture, deleteBuffer: gl.isBuffer, deleteFramebuffer: gl.isFramebuffer,
          deleteRenderbuffer: gl.isRenderbuffer, deleteShader: gl.isShader, deleteProgram: gl.isProgram,
          deleteVertexArray: gl.isVertexArray, deleteSampler: gl.isSampler, deleteQuery: gl.isQuery,
          deleteTransformFeedback: gl.isTransformFeedback }[del];
        if (is.call(gl, x)) { gl[del](x); break; }
      }
    }
    this.objs = [null];
    this.programs.clear();
    this.program = 0;
    this.rbSizes.clear();
    this.texSizes.clear();
    for (const { buffer } of this.elementBuffers.values()) gl.deleteBuffer(buffer);
    this.elementBuffers.clear();
    this.vaoElements.clear();
    this.#resetState();
  }

  /** The context's initial bindings, program and pixel store. */
  #resetState() {
    const gl = this.gl;
    const units = gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS);
    for (let u = 0; u < units; u++) {
      gl.activeTexture(GL.TEXTURE0 + u);
      for (const t of [GL.TEXTURE_2D, 0x8513, 0x806F, 0x8C1A]) gl.bindTexture(t, null);
      gl.bindSampler(u, null);
    }
    gl.activeTexture(GL.TEXTURE0);
    gl.useProgram(null);
    this.program = 0;
    gl.bindVertexArray(null);
    this.vao = 0;
    this.bufferBindings.clear();
    for (const t of [GL.ARRAY_BUFFER, 0x8F36, 0x8F37, GL.PIXEL_PACK_BUFFER, GL.PIXEL_UNPACK_BUFFER, 0x8A11, 0x8C8E]) gl.bindBuffer(t, null);
    gl.bindFramebuffer(GL.FRAMEBUFFER, null);
    gl.bindRenderbuffer(GL.RENDERBUFFER, null);
    gl.bindTransformFeedback(0x8E22, null);
    for (const [k, v] of [[GL.UNPACK_ALIGNMENT, 4], [GL.PACK_ALIGNMENT, 4], [GL.UNPACK_ROW_LENGTH, 0], [GL.UNPACK_SKIP_ROWS, 0],
      [GL.UNPACK_SKIP_PIXELS, 0], [0x806E, 0], [0x806D, 0], [GL.PACK_ROW_LENGTH, 0], [GL.PACK_SKIP_ROWS, 0], [GL.PACK_SKIP_PIXELS, 0]]) {
      gl.pixelStorei(k, v);
    }
  }

  /** A texture level read back as RGBA8 (snapshots). */
  #readLevel(tex, image, level, width, height, dst) {
    const gl = this.gl;
    const prevFb = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    const pbo = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
    const keys = [GL.PACK_ALIGNMENT, GL.PACK_ROW_LENGTH, GL.PACK_SKIP_ROWS, GL.PACK_SKIP_PIXELS];
    const saved = keys.map((k) => gl.getParameter(k));
    if (pbo) gl.bindBuffer(GL.PIXEL_PACK_BUFFER, null);
    gl.pixelStorei(GL.PACK_ALIGNMENT, 1);
    for (const k of keys.slice(1)) gl.pixelStorei(k, 0);
    gl.bindFramebuffer(GL.READ_FRAMEBUFFER, this.readFbo);
    gl.framebufferTexture2D(GL.READ_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, image, this.objs[tex], level);
    if (gl.checkFramebufferStatus(GL.READ_FRAMEBUFFER) === 0x8CD5) gl.readPixels(0, 0, width, height, GL.RGBA, GL.UNSIGNED_BYTE, dst);
    gl.framebufferTexture2D(GL.READ_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(GL.READ_FRAMEBUFFER, prevFb);
    keys.forEach((k, i) => gl.pixelStorei(k, saved[i]));
    if (pbo) gl.bindBuffer(GL.PIXEL_PACK_BUFFER, pbo);
  }

  #boundBuffer(target) {
    return target === GL.ELEMENT_ARRAY_BUFFER ? this.vaoElements.get(this.vao) ?? 0 : this.bufferBindings.get(target) ?? 0;
  }

  #elementBuffer(id) {
    if (!id) return null;
    let entry = this.elementBuffers.get(id);
    if (!entry) {
      entry = { buffer: this.gl.createBuffer(), dirty: true };
      this.elementBuffers.set(id, entry);
    }
    return entry;
  }

  #bufferChanged(id) {
    const entry = this.elementBuffers.get(id);
    if (entry) entry.dirty = true;
  }

  #bufferCall(target, f, write = false) {
    const id = this.#boundBuffer(target);
    if (target === GL.ELEMENT_ARRAY_BUFFER) this.#withBuffer(id, true, f);
    else f(target);
    if (write) {
      const entry = this.elementBuffers.get(id);
      if (entry && !entry.dirty) {
        // CPU uploads can update both copies directly; avoid another GPU
        // readback when a dynamic index buffer is reused on the next frame.
        const gl = this.gl, prev = gl.getParameter(gl.COPY_WRITE_BUFFER_BINDING);
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, entry.buffer);
        f(gl.COPY_WRITE_BUFFER);
        gl.bindBuffer(gl.COPY_WRITE_BUFFER, prev);
      } else this.#bufferChanged(id);
    }
  }

  #syncElements() {
    const id = this.vaoElements.get(this.vao) ?? 0;
    const entry = this.#elementBuffer(id);
    if (!entry?.dirty) return;
    const gl = this.gl;
    // GLES permits uploading indices through ARRAY_BUFFER (Chromium does so),
    // but WebGL permanently separates element buffers from other buffer data.
    // Keep one canonical buffer and refresh its element copy only after writes.
    // WebGL also forbids copyBufferSubData across those types, requiring this
    // readback; static indices incur it once, not once per draw or frame.
    this.#withBuffer(id, false, (target) => {
      const size = gl.getBufferParameter(target, gl.BUFFER_SIZE);
      const data = new Uint8Array(size);
      if (size) gl.getBufferSubData(target, 0, data);
      gl.bindBuffer(GL.ELEMENT_ARRAY_BUFFER, entry.buffer);
      gl.bufferData(GL.ELEMENT_ARRAY_BUFFER, data, gl.STATIC_DRAW);
    });
    entry.dirty = false;
  }

  /** Canonical buffers stay in WebGL's non-element class, including snapshots. */
  #withBuffer(id, element, f) {
    const gl = this.gl;
    const x = this.objs[id];
    const prev = gl.getParameter(gl.COPY_WRITE_BUFFER_BINDING);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, x);
    f(gl.COPY_WRITE_BUFFER);
    gl.bindBuffer(gl.COPY_WRITE_BUFFER, prev);
  }

  #texAlloc(tex, ifmt, width, height, fmt, ty) {
    const gl = this.gl;
    const prev = gl.getParameter(gl.TEXTURE_BINDING_2D);
    const pbo = gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING);
    if (pbo) gl.bindBuffer(GL.PIXEL_UNPACK_BUFFER, null);
    gl.bindTexture(GL.TEXTURE_2D, this.objs[tex]);
    gl.texImage2D(GL.TEXTURE_2D, 0, ifmt, width, height, 0, fmt, ty, null);
    gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
    gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.LINEAR);
    gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP_TO_EDGE);
    gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_WRAP_T, GL.CLAMP_TO_EDGE);
    gl.bindTexture(GL.TEXTURE_2D, prev);
    if (pbo) gl.bindBuffer(GL.PIXEL_UNPACK_BUFFER, pbo);
  }

  #texUpload(tex, x, y, width, height, fmt, ty, data) {
    const gl = this.gl;
    const prev = gl.getParameter(gl.TEXTURE_BINDING_2D);
    const pbo = gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING);
    const keys = [GL.UNPACK_ALIGNMENT, GL.UNPACK_ROW_LENGTH, GL.UNPACK_SKIP_ROWS, GL.UNPACK_SKIP_PIXELS];
    const saved = keys.map((k) => gl.getParameter(k));
    if (pbo) gl.bindBuffer(GL.PIXEL_UNPACK_BUFFER, null);
    gl.pixelStorei(GL.UNPACK_ALIGNMENT, 1);
    for (const k of keys.slice(1)) gl.pixelStorei(k, 0);
    gl.bindTexture(GL.TEXTURE_2D, this.objs[tex]);
    gl.texSubImage2D(GL.TEXTURE_2D, 0, x, y, width, height, fmt, ty, data);
    gl.bindTexture(GL.TEXTURE_2D, prev);
    keys.forEach((k, i) => gl.pixelStorei(k, saved[i]));
    if (pbo) gl.bindBuffer(GL.PIXEL_UNPACK_BUFFER, pbo);
  }

  #readTexture(tex, x, y, width, height, fmt, ty, dst) {
    const gl = this.gl;
    const prevFb = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    const pbo = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
    const keys = [GL.PACK_ALIGNMENT, GL.PACK_ROW_LENGTH, GL.PACK_SKIP_ROWS, GL.PACK_SKIP_PIXELS];
    const saved = keys.map((k) => gl.getParameter(k));
    if (pbo) gl.bindBuffer(GL.PIXEL_PACK_BUFFER, null);
    gl.pixelStorei(GL.PACK_ALIGNMENT, 1);
    for (const k of keys.slice(1)) gl.pixelStorei(k, 0);
    gl.bindFramebuffer(GL.READ_FRAMEBUFFER, this.readFbo);
    gl.framebufferTexture2D(GL.READ_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, this.objs[tex], 0);
    gl.readPixels(x, y, width, height, fmt, ty, pixelArray(ty, dst));
    gl.framebufferTexture2D(GL.READ_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(GL.READ_FRAMEBUFFER, prevFb);
    keys.forEach((k, i) => gl.pixelStorei(k, saved[i]));
    if (pbo) gl.bindBuffer(GL.PIXEL_PACK_BUFFER, pbo);
  }

  /** A surface's framebuffer on its own color texture `tex` (RGBA8, storage
   * allocated again only when the size changes: the contents survive swaps). */
  #surfaceAttach(fbo, tex, rb, width, height) {
    const gl = this.gl;
    const prevFb = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
    const prevRb = gl.getParameter(gl.RENDERBUFFER_BINDING);
    const color = this.#obj(tex);
    const size = `${width}x${height}`;
    if (color && this.texSizes.get(tex) !== size) {
      const active = gl.getParameter(gl.ACTIVE_TEXTURE);
      gl.activeTexture(GL.TEXTURE0);
      const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
      const unpack = gl.getParameter(gl.PIXEL_UNPACK_BUFFER_BINDING);
      if (unpack) gl.bindBuffer(GL.PIXEL_UNPACK_BUFFER, null);
      gl.bindTexture(GL.TEXTURE_2D, color);
      gl.texImage2D(GL.TEXTURE_2D, 0, GL.RGBA8, width, height, 0, GL.RGBA, GL.UNSIGNED_BYTE, null);
      gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
      gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
      gl.bindTexture(GL.TEXTURE_2D, prevTex);
      gl.activeTexture(active);
      if (unpack) gl.bindBuffer(GL.PIXEL_UNPACK_BUFFER, unpack);
      this.texSizes.set(tex, size);
    }
    gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, this.objs[fbo]);
    gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, color, 0);
    if (rb) {
      const size = `${width}x${height}`;
      if (this.rbSizes.get(rb) !== size) {
        gl.bindRenderbuffer(GL.RENDERBUFFER, this.objs[rb]);
        gl.renderbufferStorage(GL.RENDERBUFFER, GL.DEPTH24_STENCIL8, width, height);
        this.rbSizes.set(rb, size);
      }
      gl.framebufferRenderbuffer(GL.DRAW_FRAMEBUFFER, GL.DEPTH_STENCIL_ATTACHMENT, GL.RENDERBUFFER, this.objs[rb]);
    }
    gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, prevFb);
    gl.bindRenderbuffer(GL.RENDERBUFFER, prevRb);
  }

  /**
   * Copies a surface's color (its framebuffer `fbo`) into ColorBuffer
   * texture `tex`; `flip`: upside down (a window surface at eglSwapBuffers,
   * crates/vetro-gfxstream `Gl::surface_flush`).
   */
  #surfaceFlush(fbo, tex, width, height, flip) {
    const gl = this.gl;
    const t = this.#obj(tex);
    const f = this.#obj(fbo);
    if (!t || !f) return;
    const prevRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    const prevDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING);
    const scissor = gl.isEnabled(GL.SCISSOR_TEST);
    const rasterizerDiscard = gl.isEnabled(GL.RASTERIZER_DISCARD);
    const mask = gl.getParameter(gl.COLOR_WRITEMASK);
    this.flushFbo ??= gl.createFramebuffer();
    if (scissor) gl.disable(GL.SCISSOR_TEST);
    if (rasterizerDiscard) gl.disable(GL.RASTERIZER_DISCARD);
    gl.colorMask(true, true, true, true);
    gl.bindFramebuffer(GL.READ_FRAMEBUFFER, f);
    gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, this.flushFbo);
    gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, t, 0);
    gl.blitFramebuffer(0, 0, width, height, 0, flip ? height : 0, width, flip ? 0 : height, gl.COLOR_BUFFER_BIT, GL.NEAREST);
    gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, null, 0);
    gl.bindFramebuffer(GL.READ_FRAMEBUFFER, prevRead);
    gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, prevDraw);
    if (scissor) gl.enable(GL.SCISSOR_TEST);
    if (rasterizerDiscard) gl.enable(GL.RASTERIZER_DISCARD);
    gl.colorMask(...mask);
  }

  /**
   * The canvas just drawn, as RGBA rows from the top (a capture keeps its
   * last frame, to compare with the replay's): read before the transfer.
   */
  #readCanvas(width, height) {
    const gl = this.gl;
    const fb = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING);
    const pbo = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
    const keys = [GL.PACK_ALIGNMENT, GL.PACK_ROW_LENGTH, GL.PACK_SKIP_ROWS, GL.PACK_SKIP_PIXELS];
    const saved = keys.map((k) => gl.getParameter(k));
    gl.bindFramebuffer(GL.READ_FRAMEBUFFER, null);
    if (pbo) gl.bindBuffer(GL.PIXEL_PACK_BUFFER, null);
    gl.pixelStorei(GL.PACK_ALIGNMENT, 1);
    for (const k of keys.slice(1)) gl.pixelStorei(k, 0);
    const px = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, GL.RGBA, GL.UNSIGNED_BYTE, px);
    keys.forEach((k, i) => gl.pixelStorei(k, saved[i]));
    if (pbo) gl.bindBuffer(GL.PIXEL_PACK_BUFFER, pbo);
    gl.bindFramebuffer(GL.READ_FRAMEBUFFER, fb);
    // GL's rows are bottom first.
    const rgba = new Uint8Array(px.length);
    const row = width * 4;
    for (let y = 0; y < height; y++) rgba.set(px.subarray((height - 1 - y) * row, (height - y) * row), y * row);
    return { width, height, rgba };
  }

  /** Draws texture `tex` on the canvas (texture row 0 at the top: Android's
   * buffer order) and hands the frame to the page. */
  #present(tex, width, height) {
    const gl = this.gl;
    const s = {
      program: gl.getParameter(gl.CURRENT_PROGRAM), vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
      active: gl.getParameter(gl.ACTIVE_TEXTURE), draw: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING),
      viewport: gl.getParameter(gl.VIEWPORT), mask: gl.getParameter(gl.COLOR_WRITEMASK),
    };
    gl.activeTexture(GL.TEXTURE0);
    const tex0 = gl.getParameter(gl.TEXTURE_BINDING_2D);
    const smp0 = gl.getParameter(gl.SAMPLER_BINDING);
    const caps = [GL.BLEND, GL.CULL_FACE, GL.DEPTH_TEST, GL.SCISSOR_TEST, GL.STENCIL_TEST, GL.RASTERIZER_DISCARD];
    const on = caps.map((c) => gl.isEnabled(c));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
    gl.viewport(0, 0, width, height);
    caps.forEach((c) => gl.disable(c));
    gl.colorMask(true, true, true, true);
    gl.useProgram(this.blit);
    gl.uniform1i(this.blitTex, 0);
    gl.bindVertexArray(this.blitVao);
    gl.bindTexture(GL.TEXTURE_2D, this.#obj(tex));
    gl.bindSampler(0, this.blitSampler);
    gl.drawArrays(GL.TRIANGLES, 0, 3);
    // Restore.
    gl.bindSampler(0, smp0);
    gl.bindTexture(GL.TEXTURE_2D, tex0);
    gl.activeTexture(s.active);
    gl.bindVertexArray(s.vao);
    gl.useProgram(s.program);
    caps.forEach((c, i) => (on[i] ? gl.enable(c) : gl.disable(c)));
    gl.colorMask(...s.mask);
    gl.viewport(...s.viewport);
    gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, s.draw);
    this.stats.frames++;
    if (this.capture) {
      this.capture.frames++;
      this.capture.screen = this.#readCanvas(width, height);
    }
    if (this.keepLastFrame) this.lastFrame = this.#readCanvas(width, height);
    const bitmap = this.canvas.transferToImageBitmap();
    this.onFrame?.(bitmap, width, height);
  }
}

/**
 * Replays a recording of `vetro boot --gpu=gfxstream --gl-record=FILE`
 * (crates/vetro-gfxstream/src/exec.rs, `Recorder`): per batch u32 words,
 * u32 blob bytes, u32 out bytes, then the three parts; or of a graphics
 * capture (gl-capture.mjs, uncompressed): its `replay` section. Calls
 * `onBatch` with each batch's read results.
 */
export function replayRecording(executor, bytes, { maxBatches = Infinity, onBatch = null } = {}) {
  // A capture file (gl-capture.mjs, uncompressed): its `replay` section.
  if (isCapture(bytes)) bytes = decodeCapture(bytes).sections.get('replay') ?? new Uint8Array();
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 0, batches = 0;
  while (p + 12 <= bytes.byteLength && batches < maxBatches) {
    const nw = dv.getUint32(p, true), nb = dv.getUint32(p + 4, true), no = dv.getUint32(p + 8, true);
    p += 12;
    const words = new Uint32Array(bytes.slice(p, p + nw * 4).buffer);
    p += nw * 4;
    const blob = bytes.slice(p, p + nb);
    p += nb;
    const out = new Uint8Array(no);
    p += no;
    executor.execute(words, blob, out);
    onBatch?.(out, batches);
    batches++;
  }
  return batches;
}

/**
 * Replays a graphics capture file (gl-capture.mjs, gzip or not) on a new
 * WebGL2 context and compares its last frame with the one the page showed
 * (`screen` section): { header, batches, frames, log, errors, last, diff }
 * (`diff`: pixels with a channel more than 2 apart, of `total`; null
 * without a `screen`).
 */
export async function replayCapture(file) {
  const { header, sections } = decodeCapture(await gunzipMaybe(file));
  const exec = new WebGlExecutor(new OffscreenCanvas(1, 1), (b) => b.close());
  exec.keepLastFrame = true;
  try {
    const batches = replayRecording(exec, sections.get('replay') ?? new Uint8Array());
    const last = exec.lastFrame ?? null;
    const screen = sections.get('screen');
    const want = header.sections.find((x) => x.name === 'screen');
    let diff = null;
    if (screen && last) {
      diff = { pixels: 0, total: want.width * want.height, size: last.width === want.width && last.height === want.height };
      if (diff.size) {
        for (let i = 0; i < screen.length; i += 4) {
          for (let k = 0; k < 3; k++) {
            if (Math.abs(screen[i + k] - last.rgba[i + k]) > 2) { diff.pixels++; break; }
          }
        }
      }
    }
    return { header, batches, frames: exec.stats.frames, log: exec.log, errors: exec.errorReport(), last, diff };
  } finally {
    exec.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}
