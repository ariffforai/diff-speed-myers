// Minimal WebAssembly bytecode emitter (MVP + bulk-memory + SIMD opcodes as needed).
// Builds a module from JS at runtime: no .wasm file is ever shipped.
// Usage: const b = new WasmBuilder(); b.type(...); b.func(...); b.memory(...); b.export(...);
//   const bytes = b.finish(); new WebAssembly.Module(bytes).

export class WasmBuilder {
  constructor() {
    this.types = [];      // {params:[], results:[]}
    this.funcs = [];      // {type, locals:[{n, t}], body: number[]}
    this.exports = [];    // {name, kind, index}
    this.memMin = 0;
    this.memMax = 0;
    this.data = [];       // {offset, bytes}
  }

  // ---- LEB128 ----
  static uleb(n) {
    const out = [];
    do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; out.push(b); } while (n);
    return out;
  }
  static sleb(n) {
    const out = [];
    let more = true;
    while (more) {
      let b = n & 0x7f;
      n >>= 7;
      if ((n === 0 && (b & 0x40) === 0) || (n === -1 && (b & 0x40) !== 0)) more = false;
      else b |= 0x80;
      out.push(b);
    }
    return out;
  }
  static vec(items) {
    return [...WasmBuilder.uleb(items.length), ...items.flat()];
  }
  static name(s) {
    const b = [...Buffer.from(s, 'utf8')];
    return [...WasmBuilder.uleb(b.length), ...b];
  }

  type(params, results) {
    this.types.push({ params, results });
    return this.types.length - 1;
  }
  func(typeIdx, locals, buildFn) {
    const fb = new FuncBuilder();
    buildFn(fb);
    fb.end(); // function body terminator
    this.funcs.push({ type: typeIdx, locals, body: fb.bytes });
    return this.funcs.length - 1;
  }
  memory(minPages, maxPages) { this.memMin = minPages; this.memMax = maxPages; }
  exportFunc(name, idx) { this.exports.push({ name, kind: 0, index: idx }); }
  exportMemory(name) { this.exports.push({ name, kind: 2, index: 0 }); }
  dataSegment(offset, bytes) { this.data.push({ offset, bytes }); }

  section(id, payload) {
    return [id, ...WasmBuilder.uleb(payload.length), ...payload];
  }
  finish() {
    const out = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
    if (this.types.length) {
      const payload = WasmBuilder.vec(this.types.map((t) => [
        0x60,
        ...WasmBuilder.uleb(t.params.length), ...t.params,
        ...WasmBuilder.uleb(t.results.length), ...t.results,
      ]));
      out.push(...this.section(1, payload));
    }
    if (this.funcs.length) {
      out.push(...this.section(3, WasmBuilder.vec(this.funcs.map((f) => WasmBuilder.uleb(f.type)))));
    }
    // memory section
    {
      const payload = WasmBuilder.vec([[
        0x01, ...WasmBuilder.uleb(this.memMin), ...WasmBuilder.uleb(this.memMax),
      ]]);
      out.push(...this.section(5, payload));
    }
    if (this.exports.length) {
      const payload = WasmBuilder.vec(this.exports.map((e) => [
        ...WasmBuilder.name(e.name), e.kind, ...WasmBuilder.uleb(e.index),
      ]));
      out.push(...this.section(7, payload));
    }
    if (this.funcs.length) {
      const payload = WasmBuilder.vec(this.funcs.map((f) => {
        const locals = f.locals.length
          ? WasmBuilder.vec(f.locals.map((l) => [...WasmBuilder.uleb(l.n), l.t]))
          : [0];
        const body = [...locals, ...f.body];
        return [...WasmBuilder.uleb(body.length), ...body];
      }));
      out.push(...this.section(10, payload));
    }
    if (this.data.length) {
      const payload = WasmBuilder.vec(this.data.map((d) => [
        0x00, 0x41, ...WasmBuilder.sleb(d.offset), 0x0b,
        ...WasmBuilder.uleb(d.bytes.length), ...d.bytes,
      ]));
      out.push(...this.section(11, payload));
    }
    return new Uint8Array(out);
  }
}

// Function-body builder with structured control flow (block/loop/if + br).
// Label depth is tracked so `end()` closes the right construct.
export class FuncBuilder {
  constructor() {
    this.bytes = [];
    this.stack = []; // 'block' | 'loop' | 'if'
  }
  u8(n) { this.bytes.push(n & 0xff); return this; }
  uleb(n) { this.bytes.push(...WasmBuilder.uleb(n)); return this; }
  sleb(n) { this.bytes.push(...WasmBuilder.sleb(n)); return this; }
  raw(arr) { this.bytes.push(...arr); return this; }

  // control
  unreachable() { return this.u8(0x00); }
  nop() { return this.u8(0x01); }
  block() { this.stack.push('block'); return this.u8(0x02).u8(0x40); }
  loop() { this.stack.push('loop'); return this.u8(0x03).u8(0x40); }
  if_() { this.stack.push('if'); return this.u8(0x04).u8(0x40); }
  else_() { if (this.stack[this.stack.length - 1] !== 'if') throw new Error('else_ without if'); return this.u8(0x05); }
  end() { this.stack.pop(); return this.u8(0x0b); }
  br(depth) { return this.u8(0x0c).uleb(depth); }
  br_if(depth) { return this.u8(0x0d).uleb(depth); }
  ret() { return this.u8(0x0f); }
  call(idx) { return this.u8(0x10).uleb(idx); }
  drop() { return this.u8(0x1a); }
  select() { return this.u8(0x1b); }

  // locals
  local_get(i) { return this.u8(0x20).uleb(i); }
  local_set(i) { return this.u8(0x21).uleb(i); }
  local_tee(i) { return this.u8(0x22).uleb(i); }

  // memory (align, offset)
  i32_load(align = 2, offset = 0) { return this.u8(0x28).uleb(align).uleb(offset); }
  i32_load8_u(align = 0, offset = 0) { return this.u8(0x2d).uleb(align).uleb(offset); }
  i32_load16_u(align = 1, offset = 0) { return this.u8(0x2f).uleb(align).uleb(offset); }
  i32_store(align = 2, offset = 0) { return this.u8(0x36).uleb(align).uleb(offset); }
  i32_store8(align = 0, offset = 0) { return this.u8(0x3a).uleb(align).uleb(offset); }
  i32_store16(align = 1, offset = 0) { return this.u8(0x3b).uleb(align).uleb(offset); }
  memory_size() { return this.u8(0x3f).u8(0x00); }
  memory_grow() { return this.u8(0x40).u8(0x00); }
  memory_copy() { return this.u8(0xfc).uleb(10).u8(0x00).u8(0x00); }
  memory_fill() { return this.u8(0xfc).uleb(11).u8(0x00); }

  // numeric
  i32_const(n) { return this.u8(0x41).sleb(n); }
  i32_eqz() { return this.u8(0x45); }
  i32_eq() { return this.u8(0x46); }
  i32_ne() { return this.u8(0x47); }
  i32_lt_s() { return this.u8(0x48); }
  i32_lt_u() { return this.u8(0x49); }
  i32_gt_s() { return this.u8(0x4a); }
  i32_gt_u() { return this.u8(0x4b); }
  i32_le_s() { return this.u8(0x4c); }
  i32_le_u() { return this.u8(0x4d); }
  i32_ge_s() { return this.u8(0x4e); }
  i32_ge_u() { return this.u8(0x4f); }
  i32_add() { return this.u8(0x6a); }
  i32_sub() { return this.u8(0x6b); }
  i32_mul() { return this.u8(0x6c); }
  i32_div_s() { return this.u8(0x6d); }
  i32_div_u() { return this.u8(0x6e); }
  i32_rem_u() { return this.u8(0x70); }
  i32_and() { return this.u8(0x71); }
  i32_or() { return this.u8(0x72); }
  i32_xor() { return this.u8(0x73); }
  i32_shl() { return this.u8(0x74); }
  i32_shr_s() { return this.u8(0x75); }
  i32_shr_u() { return this.u8(0x76); }
  i32_rotl() { return this.u8(0x77); }
  i32_rotr() { return this.u8(0x78); }

  // ---- convenience composites ----
  // while (cond) { body } — cond/body are callbacks emitting code; cond leaves i32 on stack.
  while_(cond, body) {
    this.block();
    this.loop();
    cond(this);
    this.i32_eqz().br_if(1);
    body(this);
    this.br(0);
    this.end(); // loop
    this.end(); // block
    return this;
  }
  // if (cond) { then } [else { els }]
  ifElse(cond, then, els) {
    cond(this);
    this.if_();
    then(this);
    if (els) { this.else_(); els(this); }
    this.end();
    return this;
  }
  // if with the condition already on the stack (void result)
  ifStack(then, els) {
    this.if_();
    then(this);
    if (els) { this.else_(); els(this); }
    this.end();
    return this;
  }
  // if producing an i32 value: cond leaves i32; both branches leave one i32.
  if_i32() { this.stack.push('if'); return this.u8(0x04).u8(0x7f); }
  ifElseVal(cond, then, els) {
    cond(this);
    this.if_i32();
    then(this);
    this.else_();
    els(this);
    this.end();
    return this;
  }
  // push address of mem[i32] at base + idx*4
  addr32(baseLocal, idxLocal) {
    return this.local_get(baseLocal).local_get(idxLocal).i32_const(2).i32_shl().i32_add();
  }
  // load i32 from base[idx]
  load32(baseLocal, idxLocal) { return this.addr32(baseLocal, idxLocal).i32_load(); }
  // store value (on stack) to base[idx]
  store32(baseLocal, idxLocal) { return this.addr32(baseLocal, idxLocal).i32_store(); }
}
