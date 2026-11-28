// v3 WASM module: unique-core block decomposition (sub-quadratic exact diff).
// Built at runtime from JS source (wasm-kit.js emitter); no .wasm shipped.
// Reuses v2's search/backtrack (copied below) for the per-gap exact Myers.
//
// Memory layout (module memory 4096 pages = 256 MiB; all offsets fixed):
//   OLD_TEXT 0x000000  old bytes (<= 2 MiB)
//   NEW_TEXT 0x200000  new bytes (<= 2 MiB)
//   A_SPAN   0x400000  old line spans (offset,len) i32 pairs, 60000 lines
//   B_SPAN   0x480000  new line spans
//   A_HASH   0x500000  old line hashes (h1,h2) i32 pairs
//   B_HASH   0x580000  new line hashes
//   A_ID     0x600000  old line ids (i32 per line)
//   B_ID     0x640000  new line ids
//   COUNT_A  0x680000  count of each id in old (200000 ids)
//   COUNT_B  0x750000  count of each id in new
//   INTERN   0x900000  intern table, 262144 entries x 12 B (h1,h2,id)
//   BTABLE   0xC00000  L-gram table, 131072 entries x 8 B (hash,head)
//   BNEXT    0xD00000  L-gram linked-list next[] per B position
//   BLOCKS   0xD40000  candidate blocks (a,b,len), 8192 max
//   BLOCKS_T 0xD60000  trimmed blocks
//   CHAIN    0xD80000  chained blocks
//   CHAIN_F  0xDA0000  filtered chain
//   DP       0xDC0000  chain DP (dp,prev)
//   RUNS20   0xDE0000  runs for L=20 (kind,count), 65536 max
//   RUNS10   0xE60000  runs for L=10
//   RUNS_F   0xEE0000  final runs (with prefix/suffix keeps)
//   TRACE    0xF00000  gap Myers trace, 2 MiB (D up to ~1000)
//   META     0x1100000 small metadata (D, kf, prefix, suffix, ...)
//   CHANGES  0x1110000 changes list for formatPatch (8192 x 16 B)
//   OUT      0x1200000 output patch bytes, 8 MiB
//   SCRATCH  0x1A00000 backtrack rev-list scratch
//   LITERALS 0x1C00000 string literals data segment
import { WasmBuilder } from './wasm-kit.js';

const I32 = 0x7f;
const KEEP = 0, DELETE = -1, INSERT = 1;

export const MEM = {
  OLD_TEXT: 0x000000, NEW_TEXT: 0x200000,
  A_SPAN: 0x400000, B_SPAN: 0x480000,
  A_HASH: 0x500000, B_HASH: 0x580000,
  A_ID: 0x600000, B_ID: 0x640000,
  COUNT_A: 0x680000, COUNT_B: 0x750000,
  INTERN: 0x900000, BTABLE: 0xC00000, BNEXT: 0xD00000,
  BLOCKS: 0xD40000, BLOCKS_T: 0xD60000, CHAIN: 0xD80000, CHAIN_F: 0xDA0000,
  DP: 0xDC0000, RUNS20: 0xDE0000, RUNS10: 0xE60000, RUNS_F: 0xEE0000,
  TRACE: 0xF00000, META: 0x1100000, CHANGES: 0x1110000,
  OUT: 0x1200000, SCRATCH: 0x1A00000, LITERALS: 0x1C00000,
};
export const MAX_LINES = 60000;
export const MAX_IDS = 200000;
export const MAX_BLOCKS = 8192;
export const MAX_RUNS = 65536;
export const INTERN_SIZE = 262144; // entries, power of two
export const BTABLE_SIZE = 131072; // entries, power of two
export const TRACE_BYTES = 0x200000;

export function buildV3Module(memPages = 4096) {
  const b = new WasmBuilder();
  b.memory(memPages, 16384);
  b.exportMemory('memory');

  // ============ tokenize2(textPtr, textLen, spanPtr, hashPtr) -> count ============
  // Splits on '\n' exactly like v1's tokenize; per line stores (offset,len)
  // at spanPtr and (FNV-1a, djb2) at hashPtr.
  {
    const t = b.type([I32, I32, I32, I32], [I32]);
    // params 0=textPtr 1=textLen 2=spanPtr 3=hashPtr
    // locals 4=i 5=lineStart 6=count 7=h1 8=h2 9=byte
    const fi = b.func(t, [{ n: 6, t: I32 }], (f) => {
      const L = { i: 4, lineStart: 5, count: 6, h1: 7, h2: 8, byte: 9 };
      f.i32_const(0).local_set(L.i);
      f.i32_const(0).local_set(L.lineStart);
      f.i32_const(0).local_set(L.count);
      f.i32_const(2166136261).local_set(L.h1);
      f.i32_const(5381).local_set(L.h2);
      f.while_(
        (g) => { g.local_get(L.i).local_get(1).i32_lt_s(); },
        (g) => {
          g.local_get(0).local_get(L.i).i32_add().i32_load8_u().local_set(L.byte);
          g.local_get(L.h1).local_get(L.byte).i32_xor().i32_const(16777619).i32_mul().local_set(L.h1);
          g.local_get(L.h2).i32_const(5).i32_shl().local_get(L.h2).i32_add().local_get(L.byte).i32_add().local_set(L.h2);
          g.ifElse(
            (h) => { h.local_get(L.byte).i32_const(10).i32_eq(); },
            (h) => {
              h.local_get(2).local_get(L.count).i32_const(3).i32_shl().i32_add().local_get(L.lineStart).i32_store();
              h.local_get(2).local_get(L.count).i32_const(3).i32_shl().i32_const(4).i32_add().i32_add()
                .local_get(L.i).local_get(L.lineStart).i32_sub().i32_const(1).i32_add().i32_store();
              h.local_get(3).local_get(L.count).i32_const(3).i32_shl().i32_add().local_get(L.h1).i32_store();
              h.local_get(3).local_get(L.count).i32_const(3).i32_shl().i32_const(4).i32_add().i32_add().local_get(L.h2).i32_store();
              h.local_get(L.count).i32_const(1).i32_add().local_set(L.count);
              h.local_get(L.i).i32_const(1).i32_add().local_set(L.lineStart);
              h.i32_const(2166136261).local_set(L.h1);
              h.i32_const(5381).local_set(L.h2);
            },
          );
          g.local_get(L.i).i32_const(1).i32_add().local_set(L.i);
        },
      );
      // final line without trailing '\n'
      f.ifElse(
        (g) => { g.local_get(L.lineStart).local_get(1).i32_lt_s(); },
        (g) => {
          g.local_get(2).local_get(L.count).i32_const(3).i32_shl().i32_add().local_get(L.lineStart).i32_store();
          g.local_get(2).local_get(L.count).i32_const(3).i32_shl().i32_const(4).i32_add().i32_add()
            .local_get(1).local_get(L.lineStart).i32_sub().i32_store();
          g.local_get(3).local_get(L.count).i32_const(3).i32_shl().i32_add().local_get(L.h1).i32_store();
          g.local_get(3).local_get(L.count).i32_const(3).i32_shl().i32_const(4).i32_add().i32_add().local_get(L.h2).i32_store();
          g.local_get(L.count).i32_const(1).i32_add().local_set(L.count);
        },
      );
      f.local_get(L.count).ret();
    });
    b.exportFunc('tokenize2', fi);
  }

  // ============ intern(aHash, n, bHash, m, table, tableMask, aId, bId, countA, countB) -> distinct ============
  // Open-addressing table (entry 12 B: h1,h2,id; empty id == -1). Assigns a
  // shared id to each distinct (h1,h2) line pair; counts occurrences per text.
  // Returns the distinct count, or -1 when MAX_IDS would be exceeded.
  // Control flow uses only flags (no br out of nested ifs).
  {
    const t = b.type([I32, I32, I32, I32, I32, I32, I32, I32, I32, I32], [I32]);
    // params: 0=aHash 1=n 2=bHash 3=m 4=table 5=tableMask 6=aId 7=bId 8=countA 9=countB
    // locals: 10=nextId 11=i 12=h1 13=h2 14=idx 15=eid 16=eh1 17=eh2 18=done
    const L = {
      nextId: 10, i: 11, h1: 12, h2: 13, idx: 14, eid: 15, eh1: 16, eh2: 17, done: 18,
    };
    const fi = b.func(t, [{ n: 9, t: I32 }], (f) => {
      f.local_get(4).i32_const(255).i32_const(INTERN_SIZE * 12).memory_fill();
      f.local_get(8).i32_const(0).i32_const(MAX_IDS * 4).memory_fill();
      f.local_get(9).i32_const(0).i32_const(MAX_IDS * 4).memory_fill();
      f.i32_const(0).local_set(L.nextId);
      // Emit the per-line loop for one text. hashP/countP/idP/countPtrP are
      // the param indices for that text's hash array, line count, id array
      // and count array.
      const processText = (hashP, countP, idP, countPtrP) => {
        f.i32_const(0).local_set(L.i);
        f.while_(
          (g) => {
            g.local_get(L.i).local_get(countP).i32_lt_s()
              .local_get(L.nextId).i32_const(0).i32_ge_s().i32_and();
          },
          (g) => {
            g.local_get(hashP).local_get(L.i).i32_const(3).i32_shl().i32_add().i32_load().local_set(L.h1);
            g.local_get(hashP).local_get(L.i).i32_const(3).i32_shl().i32_const(4).i32_add().i32_add().i32_load().local_set(L.h2);
            g.local_get(L.h1).i32_const(2654435761).i32_mul()
              .local_get(L.h2).i32_const(40503).i32_mul().i32_xor()
              .local_get(L.h1).i32_const(16).i32_shr_u().i32_xor()
              .local_get(5).i32_and().local_set(L.idx);
            g.i32_const(0).local_set(L.done);
            g.while_(
              (h) => { h.local_get(L.done).i32_eqz(); },
              (h) => {
                // eid = table[idx].id
                h.local_get(4).local_get(L.idx).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().local_set(L.eid);
                h.ifElse(
                  (i2) => { i2.local_get(L.eid).i32_const(-1).i32_eq(); },
                  (i2) => {
                    // empty slot: insert if room, else fail
                    i2.ifElse(
                      (j) => { j.local_get(L.nextId).i32_const(MAX_IDS).i32_lt_s(); },
                      (j) => {
                        j.local_get(4).local_get(L.idx).i32_const(12).i32_mul().i32_add().local_get(L.h1).i32_store();
                        j.local_get(4).local_get(L.idx).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().local_get(L.h2).i32_store();
                        j.local_get(4).local_get(L.idx).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().local_get(L.nextId).i32_store();
                        j.local_get(idP).local_get(L.i).i32_const(2).i32_shl().i32_add().local_get(L.nextId).i32_store();
                        j.local_get(countPtrP).local_get(L.nextId).i32_const(2).i32_shl().i32_add().i32_const(1).i32_store();
                        j.local_get(L.nextId).i32_const(1).i32_add().local_set(L.nextId);
                      },
                      (j) => { j.i32_const(-1).local_set(L.nextId); },
                    );
                    i2.i32_const(1).local_set(L.done);
                  },
                  (i2) => {
                    i2.local_get(4).local_get(L.idx).i32_const(12).i32_mul().i32_add().i32_load().local_set(L.eh1);
                    i2.local_get(4).local_get(L.idx).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().local_set(L.eh2);
                    i2.ifElse(
                      (j) => {
                        j.local_get(L.eh1).local_get(L.h1).i32_eq()
                          .local_get(L.eh2).local_get(L.h2).i32_eq().i32_and();
                      },
                      (j) => {
                        j.local_get(idP).local_get(L.i).i32_const(2).i32_shl().i32_add().local_get(L.eid).i32_store();
                        // count[eid]++ : address then (old+1)
                        j.local_get(countPtrP).local_get(L.eid).i32_const(2).i32_shl().i32_add()
                          .local_get(countPtrP).local_get(L.eid).i32_const(2).i32_shl().i32_add().i32_load()
                          .i32_const(1).i32_add().i32_store();
                        j.i32_const(1).local_set(L.done);
                      },
                      (j) => {
                        j.local_get(L.idx).i32_const(1).i32_add().local_get(5).i32_and().local_set(L.idx);
                      },
                    );
                  },
                );
              },
            );
            g.local_get(L.i).i32_const(1).i32_add().local_set(L.i);
          },
        );
      };
      processText(0, 1, 6, 8);
      processText(2, 3, 7, 9);
      f.local_get(L.nextId).ret();
    });
    b.exportFunc('intern', fi);
  }

  // ============ findBlocks(aId, bId, n, m, aLo, aHi, bLo, bHi, L, table, tableMask, nextPtr, outPtr, maxBlocks) -> count ============
  // Maximal exact blocks of length >= L between A[aLo..aHi) and B[bLo..bHi).
  // Records each maximal block once (only when the backward extension does
  // not move, i.e. i is the block's start in A). Returns the count, or -1
  // when maxBlocks would be exceeded.
  {
    const t = b.type([I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32], [I32]);
    // params: 0=aId 1=bId 2=n 3=m 4=aLo 5=aHi 6=bLo 7=bHi 8=L 9=table 10=mask 11=next 12=out 13=maxBlocks
    // locals: 14=count 15=j 16=h 17=idx 18=head 19=cur 20=i 21=a 22=b 23=ae 24=be
    //         25=t 26=ok 27=len 28=hh 29=found
    const L = {
      count: 14, j: 15, h: 16, idx: 17, head: 18, cur: 19, i: 20, a: 21, b: 22,
      ae: 23, be: 24, t: 25, ok: 26, len: 27, hh: 28, found: 29,
    };
    const fi = b.func(t, [{ n: 16, t: I32 }], (f) => {
      // gramHash(arrPtr, pos, L) -> h (FNV-1a over L ids). Emitted inline.
      const gramHash = (arrP, posL, hL) => {
        f.i32_const(2166136261).local_set(hL);
        f.i32_const(0).local_set(L.t);
        f.while_(
          (g) => { g.local_get(L.t).local_get(8).i32_lt_s(); },
          (g) => {
            g.local_get(hL).local_get(arrP).local_get(posL).local_get(L.t).i32_add().i32_const(2).i32_shl().i32_add().i32_load()
              .i32_xor().i32_const(16777619).i32_mul().local_set(hL);
            g.local_get(L.t).i32_const(1).i32_add().local_set(L.t);
          },
        );
      };
      // table init: head=-1 (0xFF bytes)
      f.local_get(9).i32_const(255).i32_const(BTABLE_SIZE * 8).memory_fill();
      // Build B's L-gram table: for j in [bLo, bHi-L)
      f.local_get(6).local_set(L.j);
      f.while_(
        (g) => { g.local_get(L.j).local_get(7).local_get(8).i32_sub().i32_lt_s(); },
        (g) => {
          gramHash(1, L.j, L.h);
          g.local_get(L.h).local_get(10).i32_and().local_set(L.idx);
          g.i32_const(0).local_set(L.found);
          g.while_(
            (h) => { h.local_get(L.found).i32_eqz(); },
            (h) => {
              // head = table[idx].head; hh = table[idx].hash
              h.local_get(9).local_get(L.idx).i32_const(3).i32_shl().i32_add().i32_const(4).i32_add().i32_load().local_set(L.head);
              h.local_get(9).local_get(L.idx).i32_const(3).i32_shl().i32_add().i32_load().local_set(L.hh);
              h.ifElse(
                (i2) => { i2.local_get(L.head).i32_const(-1).i32_eq(); },
                (i2) => {
                  // empty: hash=h, head=j, next[j]=-1
                  i2.local_get(9).local_get(L.idx).i32_const(3).i32_shl().i32_add().local_get(L.h).i32_store();
                  i2.local_get(9).local_get(L.idx).i32_const(3).i32_shl().i32_add().i32_const(4).i32_add().local_get(L.j).i32_store();
                  i2.local_get(11).local_get(L.j).i32_const(2).i32_shl().i32_add().i32_const(-1).i32_store();
                  i2.i32_const(1).local_set(L.found);
                },
                (i2) => {
                  i2.ifElse(
                    (j2) => { j2.local_get(L.hh).local_get(L.h).i32_eq(); },
                    (j2) => {
                      // same hash: next[j]=head, head=j
                      j2.local_get(11).local_get(L.j).i32_const(2).i32_shl().i32_add().local_get(L.head).i32_store();
                      j2.local_get(9).local_get(L.idx).i32_const(3).i32_shl().i32_add().i32_const(4).i32_add().local_get(L.j).i32_store();
                      j2.i32_const(1).local_set(L.found);
                    },
                    (j2) => {
                      j2.local_get(L.idx).i32_const(1).i32_add().local_get(10).i32_and().local_set(L.idx);
                    },
                  );
                },
              );
            },
          );
          g.local_get(L.j).i32_const(1).i32_add().local_set(L.j);
        },
      );
      // Scan A: for i in [aLo, aHi-L)
      f.i32_const(0).local_set(L.count);
      f.local_get(4).local_set(L.i);
      f.while_(
        (g) => { g.local_get(L.i).local_get(5).local_get(8).i32_sub().i32_lt_s(); },
        (g) => {
          gramHash(0, L.i, L.h);
          g.local_get(L.h).local_get(10).i32_and().local_set(L.idx);
          g.i32_const(0).local_set(L.found);
          g.i32_const(-1).local_set(L.head);
          g.while_(
            (h) => { h.local_get(L.found).i32_eqz(); },
            (h) => {
              h.local_get(9).local_get(L.idx).i32_const(3).i32_shl().i32_add().i32_const(4).i32_add().i32_load().local_set(L.head);
              h.local_get(9).local_get(L.idx).i32_const(3).i32_shl().i32_add().i32_load().local_set(L.hh);
              h.ifElse(
                (i2) => { i2.local_get(L.head).i32_const(-1).i32_eq(); },
                (i2) => { i2.i32_const(1).local_set(L.found); },
                (i2) => {
                  i2.ifElse(
                    (j2) => { j2.local_get(L.hh).local_get(L.h).i32_eq(); },
                    (j2) => { j2.i32_const(1).local_set(L.found); },
                    (j2) => {
                      j2.local_get(L.idx).i32_const(1).i32_add().local_get(10).i32_and().local_set(L.idx);
                    },
                  );
                },
              );
            },
          );
          // if head != -1: walk the list
          g.ifElse(
            (h) => { h.local_get(L.head).i32_const(-1).i32_ne(); },
            (h) => {
              h.local_get(L.head).local_set(L.cur);
              h.while_(
                (i2) => { i2.local_get(L.cur).i32_const(-1).i32_ne(); },
                (i2) => {
                  i2.local_get(L.cur).local_set(L.j);
                  // verify A[i..i+L) == B[j..j+L)
                  i2.i32_const(1).local_set(L.ok);
                  i2.i32_const(0).local_set(L.t);
                  i2.while_(
                    (j2) => { j2.local_get(L.t).local_get(8).i32_lt_s().local_get(L.ok).i32_and(); },
                    (j2) => {
                      j2.ifElse(
                        (k) => {
                          k.local_get(0).local_get(L.i).local_get(L.t).i32_add().i32_const(2).i32_shl().i32_add().i32_load()
                            .local_get(1).local_get(L.j).local_get(L.t).i32_add().i32_const(2).i32_shl().i32_add().i32_load()
                            .i32_ne();
                        },
                        (k) => { k.i32_const(0).local_set(L.ok); },
                      );
                      j2.local_get(L.t).i32_const(1).i32_add().local_set(L.t);
                    },
                  );
                  i2.ifElse(
                    (j2) => { j2.local_get(L.ok); },
                    (j2) => {
                      // extend backward
                      j2.local_get(L.i).local_set(L.a);
                      j2.local_get(L.j).local_set(L.b);
                      j2.while_(
                        (k) => {
                          k.local_get(L.a).local_get(4).i32_gt_s()
                            .local_get(L.b).local_get(6).i32_gt_s().i32_and()
                            .local_get(0).local_get(L.a).i32_const(1).i32_sub().i32_const(2).i32_shl().i32_add().i32_load()
                            .local_get(1).local_get(L.b).i32_const(1).i32_sub().i32_const(2).i32_shl().i32_add().i32_load()
                            .i32_eq().i32_and();
                        },
                        (k) => {
                          k.local_get(L.a).i32_const(1).i32_sub().local_set(L.a);
                          k.local_get(L.b).i32_const(1).i32_sub().local_set(L.b);
                        },
                      );
                      j2.ifElse(
                        (k) => { k.local_get(L.a).local_get(L.i).i32_eq(); },
                        (k) => {
                          // extend forward
                          k.local_get(L.i).local_get(8).i32_add().local_set(L.ae);
                          k.local_get(L.j).local_get(8).i32_add().local_set(L.be);
                          k.while_(
                            (m) => {
                              m.local_get(L.ae).local_get(5).i32_lt_s()
                                .local_get(L.be).local_get(7).i32_lt_s().i32_and()
                                .local_get(0).local_get(L.ae).i32_const(2).i32_shl().i32_add().i32_load()
                                .local_get(1).local_get(L.be).i32_const(2).i32_shl().i32_add().i32_load()
                                .i32_eq().i32_and();
                            },
                            (m) => {
                              m.local_get(L.ae).i32_const(1).i32_add().local_set(L.ae);
                              m.local_get(L.be).i32_const(1).i32_add().local_set(L.be);
                            },
                          );
                          k.local_get(L.ae).local_get(L.a).i32_sub().local_set(L.len);
                          k.ifElse(
                            (m) => { m.local_get(L.len).local_get(8).i32_ge_s(); },
                            (m) => {
                              m.ifElse(
                                (n2) => { n2.local_get(L.count).local_get(13).i32_ge_s(); },
                                (n2) => { n2.i32_const(-1).ret(); },
                              );
                              // out[count] = (a, b, len)
                              m.local_get(12).local_get(L.count).i32_const(12).i32_mul().i32_add().local_get(L.a).i32_store();
                              m.local_get(12).local_get(L.count).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().local_get(L.b).i32_store();
                              m.local_get(12).local_get(L.count).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().local_get(L.len).i32_store();
                              m.local_get(L.count).i32_const(1).i32_add().local_set(L.count);
                            },
                          );
                        },
                      );
                    },
                  );
                  // cur = next[cur]
                  i2.local_get(11).local_get(L.cur).i32_const(2).i32_shl().i32_add().i32_load().local_set(L.cur);
                },
              );
            },
          );
          g.local_get(L.i).i32_const(1).i32_add().local_set(L.i);
        },
      );
      f.local_get(L.count).ret();
    });
    b.exportFunc('findBlocks', fi);
  }

  // ============ trimBlocks(blocks, blockCount, aId, countA, countB, minTrim, out) -> trimmedCount ============
  // Trims each block to its unique core (drops leading/trailing lines whose
  // id is not unique in both texts). Keeps blocks with core length >= minTrim.
  {
    const t = b.type([I32, I32, I32, I32, I32, I32, I32], [I32]);
    // params: 0=blocks 1=count 2=aId 3=countA 4=countB 5=minTrim 6=out
    // locals: 7=i 8=a 9=b 10=len 11=s 12=e 13=id 14=outCount
    const L = { i: 7, a: 8, b: 9, len: 10, s: 11, e: 12, id: 13, outCount: 14 };
    const fi = b.func(t, [{ n: 8, t: I32 }], (f) => {
      f.i32_const(0).local_set(L.outCount);
      f.i32_const(0).local_set(L.i);
      f.while_(
        (g) => { g.local_get(L.i).local_get(1).i32_lt_s(); },
        (g) => {
          // load (a,b,len)
          g.local_get(0).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_load().local_set(L.a);
          g.local_get(0).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().local_set(L.b);
          g.local_get(0).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().local_set(L.len);
          g.i32_const(0).local_set(L.s);
          g.local_get(L.len).local_set(L.e);
          // trim start: while s<e && !uniq(A[a+s]) s++
          g.while_(
            (h) => {
              h.local_get(L.s).local_get(L.e).i32_lt_s()
                .local_get(2).local_get(L.a).local_get(L.s).i32_add().i32_const(2).i32_shl().i32_add().i32_load().local_set(L.id)
                .local_get(3).local_get(L.id).i32_const(2).i32_shl().i32_add().i32_load().i32_const(1).i32_eq()
                .local_get(4).local_get(L.id).i32_const(2).i32_shl().i32_add().i32_load().i32_const(1).i32_eq()
                .i32_and().i32_eqz().i32_and();
            },
            (h) => { h.local_get(L.s).i32_const(1).i32_add().local_set(L.s); },
          );
          // trim end: while e>s && !uniq(A[a+e-1]) e--
          g.while_(
            (h) => {
              h.local_get(L.e).local_get(L.s).i32_gt_s()
                .local_get(2).local_get(L.a).local_get(L.e).i32_const(1).i32_sub().i32_add().i32_const(2).i32_shl().i32_add().i32_load().local_set(L.id)
                .local_get(3).local_get(L.id).i32_const(2).i32_shl().i32_add().i32_load().i32_const(1).i32_eq()
                .local_get(4).local_get(L.id).i32_const(2).i32_shl().i32_add().i32_load().i32_const(1).i32_eq()
                .i32_and().i32_eqz().i32_and();
            },
            (h) => { h.local_get(L.e).i32_const(1).i32_sub().local_set(L.e); },
          );
          g.ifElse(
            (h) => { h.local_get(L.e).local_get(L.s).i32_sub().local_get(5).i32_ge_s(); },
            (h) => {
              h.local_get(6).local_get(L.outCount).i32_const(12).i32_mul().i32_add()
                .local_get(L.a).local_get(L.s).i32_add().i32_store();
              h.local_get(6).local_get(L.outCount).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add()
                .local_get(L.b).local_get(L.s).i32_add().i32_store();
              h.local_get(6).local_get(L.outCount).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add()
                .local_get(L.e).local_get(L.s).i32_sub().i32_store();
              h.local_get(L.outCount).i32_const(1).i32_add().local_set(L.outCount);
            },
          );
          g.local_get(L.i).i32_const(1).i32_add().local_set(L.i);
        },
      );
      f.local_get(L.outCount).ret();
    });
    b.exportFunc('trimBlocks', fi);
  }

  // ============ sortBlocks(blocks, count) -> void (insertion sort by (a,b), in place) ============
  {
    const t = b.type([I32, I32], []);
    // params: 0=blocks 1=count
    // locals: 2=i 3=j 4=ka 5=kb 6=kl 7=ja 8=jb
    const L = { i: 2, j: 3, ka: 4, kb: 5, kl: 6, ja: 7, jb: 8 };
    const fi = b.func(t, [{ n: 7, t: I32 }], (f) => {
      f.i32_const(1).local_set(L.i);
      f.while_(
        (g) => { g.local_get(L.i).local_get(1).i32_lt_s(); },
        (g) => {
          g.local_get(0).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_load().local_set(L.ka);
          g.local_get(0).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().local_set(L.kb);
          g.local_get(0).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().local_set(L.kl);
          g.local_get(L.i).i32_const(1).i32_sub().local_set(L.j);
          g.while_(
            (h) => {
              h.local_get(L.j).i32_const(0).i32_ge_s()
                .local_get(0).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_load().local_set(L.ja)
                .local_get(0).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().local_set(L.jb)
                .local_get(L.ja).local_get(L.ka).i32_gt_s()
                .local_get(L.ja).local_get(L.ka).i32_eq().local_get(L.jb).local_get(L.kb).i32_gt_s().i32_and()
                .i32_or().i32_and();
            },
            (h) => {
              // blocks[j+1] = blocks[j] (copy 3 i32s)
              h.local_get(0).local_get(L.j).i32_const(1).i32_add().i32_const(12).i32_mul().i32_add()
                .local_get(0).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_load().i32_store();
              h.local_get(0).local_get(L.j).i32_const(1).i32_add().i32_const(12).i32_mul().i32_add().i32_const(4).i32_add()
                .local_get(0).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().i32_store();
              h.local_get(0).local_get(L.j).i32_const(1).i32_add().i32_const(12).i32_mul().i32_add().i32_const(8).i32_add()
                .local_get(0).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().i32_store();
              h.local_get(L.j).i32_const(1).i32_sub().local_set(L.j);
            },
          );
          // blocks[j+1] = key
          g.local_get(0).local_get(L.j).i32_const(1).i32_add().i32_const(12).i32_mul().i32_add().local_get(L.ka).i32_store();
          g.local_get(0).local_get(L.j).i32_const(1).i32_add().i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().local_get(L.kb).i32_store();
          g.local_get(0).local_get(L.j).i32_const(1).i32_add().i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().local_get(L.kl).i32_store();
          g.local_get(L.i).i32_const(1).i32_add().local_set(L.i);
        },
      );
    });
    b.exportFunc('sortBlocks', fi);
  }

  // ============ chainBlocks(blocks, count, dpPtr, out) -> chainCount ============
  // DP for maximum total coverage with non-overlapping blocks in both dims.
  // dpPtr holds dp (i32) then prev (i32) per block.
  {
    const t = b.type([I32, I32, I32, I32], [I32]);
    // params: 0=blocks 1=count 2=dpPtr 3=out
    // locals: 4=i 5=j 6=bestI 7=bestV 8=v 9=ai 10=bi 11=li 12=aj 13=bj 14=lj 15=cur 16=outCount
    const L = {
      i: 4, j: 5, bestI: 6, bestV: 7, v: 8, ai: 9, bi: 10, li: 11, aj: 12, bj: 13, lj: 14, cur: 15, outCount: 16,
    };
    const fi = b.func(t, [{ n: 13, t: I32 }], (f) => {
      f.i32_const(-1).local_set(L.bestI);
      f.i32_const(0).local_set(L.bestV);
      f.i32_const(0).local_set(L.i);
      f.while_(
        (g) => { g.local_get(L.i).local_get(1).i32_lt_s(); },
        (g) => {
          g.local_get(0).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_load().local_set(L.ai);
          g.local_get(0).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().local_set(L.bi);
          g.local_get(0).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().local_set(L.li);
          // dp[i] = li; prev[i] = -1
          g.local_get(2).local_get(L.i).i32_const(2).i32_shl().i32_add().local_get(L.li).i32_store();
          g.local_get(2).local_get(1).i32_const(2).i32_shl().i32_add().local_get(L.i).i32_const(2).i32_shl().i32_add().i32_const(-1).i32_store();
          g.i32_const(0).local_set(L.j);
          g.while_(
            (h) => { h.local_get(L.j).local_get(L.i).i32_lt_s(); },
            (h) => {
              h.local_get(0).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_load().local_set(L.aj);
              h.local_get(0).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().local_set(L.bj);
              h.local_get(0).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().local_set(L.lj);
              h.ifElse(
                (i2) => {
                  i2.local_get(L.aj).local_get(L.lj).i32_add().local_get(L.ai).i32_le_s()
                    .local_get(L.bj).local_get(L.lj).i32_add().local_get(L.bi).i32_le_s().i32_and();
                },
                (i2) => {
                  i2.local_get(2).local_get(L.j).i32_const(2).i32_shl().i32_add().i32_load().local_get(L.li).i32_add().local_set(L.v);
                  i2.ifElse(
                    (j2) => { j2.local_get(L.v).local_get(2).local_get(L.i).i32_const(2).i32_shl().i32_add().i32_load().i32_gt_s(); },
                    (j2) => {
                      j2.local_get(2).local_get(L.i).i32_const(2).i32_shl().i32_add().local_get(L.v).i32_store();
                      j2.local_get(2).local_get(1).i32_const(2).i32_shl().i32_add().local_get(L.i).i32_const(2).i32_shl().i32_add().local_get(L.j).i32_store();
                    },
                  );
                },
              );
              h.local_get(L.j).i32_const(1).i32_add().local_set(L.j);
            },
          );
          g.ifElse(
            (h) => { h.local_get(2).local_get(L.i).i32_const(2).i32_shl().i32_add().i32_load().local_get(L.bestV).i32_gt_s(); },
            (h) => {
              h.local_get(2).local_get(L.i).i32_const(2).i32_shl().i32_add().i32_load().local_set(L.bestV);
              h.local_get(L.i).local_set(L.bestI);
            },
          );
          g.local_get(L.i).i32_const(1).i32_add().local_set(L.i);
        },
      );
      // backtrack from bestI via prev into out (reverse), then reverse in place
      f.i32_const(0).local_set(L.outCount);
      f.local_get(L.bestI).local_set(L.cur);
      f.while_(
        (g) => { g.local_get(L.cur).i32_const(-1).i32_ne(); },
        (g) => {
          // out[outCount] = blocks[cur]
          g.local_get(3).local_get(L.outCount).i32_const(12).i32_mul().i32_add()
            .local_get(0).local_get(L.cur).i32_const(12).i32_mul().i32_add().i32_load().i32_store();
          g.local_get(3).local_get(L.outCount).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add()
            .local_get(0).local_get(L.cur).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().i32_store();
          g.local_get(3).local_get(L.outCount).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add()
            .local_get(0).local_get(L.cur).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().i32_store();
          g.local_get(L.outCount).i32_const(1).i32_add().local_set(L.outCount);
          // cur = prev[cur]
          g.local_get(2).local_get(1).i32_const(2).i32_shl().i32_add().local_get(L.cur).i32_const(2).i32_shl().i32_add().i32_load().local_set(L.cur);
        },
      );
      // reverse out[0..outCount) in place (swap 3-i32 blocks)
      f.i32_const(0).local_set(L.i);
      f.while_(
        (g) => {
          g.local_get(L.i).local_get(L.outCount).i32_const(1).i32_shr_u().i32_lt_s();
        },
        (g) => {
          // j = outCount-1-i
          g.local_get(L.outCount).i32_const(1).i32_sub().local_get(L.i).i32_sub().local_set(L.j);
          // swap blocks[i] and blocks[j] (via ai,bi,li as temps)
          g.local_get(3).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_load().local_set(L.ai);
          g.local_get(3).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().local_set(L.bi);
          g.local_get(3).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().local_set(L.li);
          g.local_get(3).local_get(L.i).i32_const(12).i32_mul().i32_add()
            .local_get(3).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_load().i32_store();
          g.local_get(3).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add()
            .local_get(3).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().i32_store();
          g.local_get(3).local_get(L.i).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add()
            .local_get(3).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().i32_store();
          g.local_get(3).local_get(L.j).i32_const(12).i32_mul().i32_add().local_get(L.ai).i32_store();
          g.local_get(3).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().local_get(L.bi).i32_store();
          g.local_get(3).local_get(L.j).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().local_get(L.li).i32_store();
          g.local_get(L.i).i32_const(1).i32_add().local_set(L.i);
        },
      );
      f.local_get(L.outCount).ret();
    });
    b.exportFunc('chainBlocks', fi);
  }

  // ============ filterBlocks(chain, chainCount, aLo, aHi, bLo, bHi, imbT, out) -> filteredCount ============
  // Single-pass imbalance filter: drops a block when either neighbouring gap
  // (against the ORIGINAL chain) has |N-M| > imbT. Evaluated on the original
  // chain only (no fixed-point iteration: that cascades and drops everything).
  {
    const t = b.type([I32, I32, I32, I32, I32, I32, I32, I32], [I32]);
    // params: 0=chain 1=count 2=aLo 3=aHi 4=bLo 5=bHi 6=imbT 7=out
    // locals: 8=idx 9=a 10=b 11=len 12=pa 13=pb 14=na 15=nb 16=imbB 17=imbA 18=outCount 19=t0 20=t1
    const L = {
      idx: 8, a: 9, b: 10, len: 11, pa: 12, pb: 13, na: 14, nb: 15,
      imbB: 16, imbA: 17, outCount: 18, t0: 19, t1: 20,
    };
    const fi = b.func(t, [{ n: 13, t: I32 }], (f) => {
      f.i32_const(0).local_set(L.outCount);
      f.i32_const(0).local_set(L.idx);
      f.while_(
        (g) => { g.local_get(L.idx).local_get(1).i32_lt_s(); },
        (g) => {
          g.local_get(0).local_get(L.idx).i32_const(12).i32_mul().i32_add().i32_load().local_set(L.a);
          g.local_get(0).local_get(L.idx).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().local_set(L.b);
          g.local_get(0).local_get(L.idx).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().local_set(L.len);
          // pa/pb: previous block end, or aLo/bLo
          g.ifElse(
            (h) => { h.local_get(L.idx).i32_const(0).i32_gt_s(); },
            (h) => {
              h.local_get(0).local_get(L.idx).i32_const(1).i32_sub().i32_const(12).i32_mul().i32_add().i32_load().local_set(L.t0);
              h.local_get(0).local_get(L.idx).i32_const(1).i32_sub().i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().local_set(L.t1);
              h.local_get(L.t0).local_get(L.t1).i32_add().local_set(L.pa);
              h.local_get(0).local_get(L.idx).i32_const(1).i32_sub().i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().local_set(L.t0);
              h.local_get(0).local_get(L.idx).i32_const(1).i32_sub().i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().local_set(L.t1);
              h.local_get(L.t0).local_get(L.t1).i32_add().local_set(L.pb);
            },
            (h) => {
              h.local_get(2).local_set(L.pa);
              h.local_get(4).local_set(L.pb);
            },
          );
          // na/nb: next block start, or aHi/bHi
          g.ifElse(
            (h) => { h.local_get(L.idx).i32_const(1).i32_add().local_get(1).i32_lt_s(); },
            (h) => {
              h.local_get(0).local_get(L.idx).i32_const(1).i32_add().i32_const(12).i32_mul().i32_add().i32_load().local_set(L.na);
              h.local_get(0).local_get(L.idx).i32_const(1).i32_add().i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().local_set(L.nb);
            },
            (h) => {
              h.local_get(3).local_set(L.na);
              h.local_get(5).local_set(L.nb);
            },
          );
          // imbB = |(a-pa)-(b-pb)| ; imbA = |(na-(a+len))-(nb-(b+len))|
          g.local_get(L.a).local_get(L.pa).i32_sub().local_get(L.b).local_get(L.pb).i32_sub().i32_sub().local_set(L.imbB);
          g.ifElse(
            (h) => { h.local_get(L.imbB).i32_const(0).i32_lt_s(); },
            (h) => { h.i32_const(0).local_get(L.imbB).i32_sub().local_set(L.imbB); },
          );
          g.local_get(L.na).local_get(L.a).local_get(L.len).i32_add().i32_sub()
            .local_get(L.nb).local_get(L.b).local_get(L.len).i32_add().i32_sub().i32_sub().local_set(L.imbA);
          g.ifElse(
            (h) => { h.local_get(L.imbA).i32_const(0).i32_lt_s(); },
            (h) => { h.i32_const(0).local_get(L.imbA).i32_sub().local_set(L.imbA); },
          );
          g.ifElse(
            (h) => {
              h.local_get(L.imbB).local_get(6).i32_le_s()
                .local_get(L.imbA).local_get(6).i32_le_s().i32_and();
            },
            (h) => {
              h.local_get(7).local_get(L.outCount).i32_const(12).i32_mul().i32_add().local_get(L.a).i32_store();
              h.local_get(7).local_get(L.outCount).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().local_get(L.b).i32_store();
              h.local_get(7).local_get(L.outCount).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().local_get(L.len).i32_store();
              h.local_get(L.outCount).i32_const(1).i32_add().local_set(L.outCount);
            },
          );
          g.local_get(L.idx).i32_const(1).i32_add().local_set(L.idx);
        },
      );
      f.local_get(L.outCount).ret();
    });
    b.exportFunc('filterBlocks', fi);
  }

  // ---------- search(aH1, aH2, n, bH1, bH2, m, vPtr, metaPtr) -> D ----------
  // Scalar Myers forward search on two-hash line identity. Writes D at metaPtr, kf at metaPtr+4.
  {
    const t = b.type([I32, I32, I32, I32, I32, I32, I32, I32], [I32]);
    // params: 0=aH1 1=aH2 2=n 3=bH1 4=bH2 5=m 6=vPtr 7=metaPtr
    // locals: 8=x 9=y 10=d 11=kk 12=k 13=base 14=prev 15=rm 16=ad 17=xx 18=yy
    //         19=ai 20=bi 21=byDel 22=byIns 23=D 24=kf 25=canR 26=canA 27=done
    //         28=t0 29=t1 30=t2 31=t3
    const L = {
      x: 8, y: 9, d: 10, kk: 11, k: 12, base: 13, prev: 14, rm: 15, ad: 16,
      xx: 17, yy: 18, ai: 19, bi: 20, byDel: 21, byIns: 22, D: 23, kf: 24,
      canR: 25, canA: 26, done: 27, t0: 28, t1: 29, t2: 30, t3: 31,
    };
    const fi = b.func(t, [{ n: 24, t: I32 }], (f) => {
      const rowStart = (dLocal, dst) => {
        f.local_get(dLocal).local_get(dLocal).i32_const(1).i32_add().i32_mul()
          .i32_const(1).i32_shr_u().local_set(dst);
      };
      const traceLoad = (rowLocal, idxLocal, dst) => {
        f.local_get(6).local_get(rowLocal).local_get(idxLocal).i32_add()
          .i32_const(2).i32_shl().i32_add().i32_load().local_set(dst);
      };
      const traceStore = (rowLocal, idxLocal, valLocal) => {
        f.local_get(6).local_get(rowLocal).local_get(idxLocal).i32_add()
          .i32_const(2).i32_shl().i32_add().local_get(valLocal).i32_store();
      };
      const traceStoreImm = (row, idx, valLocal) => {
        f.local_get(6).i32_const((row + idx) * 4).i32_add()
          .local_get(valLocal).i32_store();
      };
      // line match test: (aH1[ai]==bH1[bi]) && (aH2[ai]==bH2[bi]); leaves i32 on stack.
      const linesEqual = () => {
        f.load32(0, L.ai).local_set(L.t0);
        f.load32(3, L.bi).local_set(L.t1);
        f.load32(1, L.ai).local_set(L.t2);
        f.load32(4, L.bi).local_set(L.t3);
        f.local_get(L.t0).local_get(L.t1).i32_eq()
          .local_get(L.t2).local_get(L.t3).i32_eq().i32_and();
      };
      // snake from (xx, yy): advance while lines match.
      const snake = () => {
        f.block();
        f.loop();
        f.local_get(L.xx).i32_const(1).i32_add().local_get(2).i32_ge_s().br_if(1);
        f.local_get(L.yy).i32_const(1).i32_add().local_get(5).i32_ge_s().br_if(1);
        f.local_get(L.xx).i32_const(1).i32_add().local_set(L.ai);
        f.local_get(L.yy).i32_const(1).i32_add().local_set(L.bi);
        linesEqual();
        f.i32_eqz().br_if(1);
        f.local_get(L.xx).i32_const(1).i32_add().local_set(L.xx);
        f.local_get(L.yy).i32_const(1).i32_add().local_set(L.yy);
        f.br(0);
        f.end();
        f.end();
      };
      f.i32_const(-1).local_set(L.x);
      f.i32_const(-1).local_set(L.y);
      f.i32_const(0).local_set(L.D);
      f.i32_const(0).local_set(L.kf);
      f.i32_const(0).local_set(L.done);
      // d=0 snake
      f.local_get(L.x).local_set(L.xx);
      f.local_get(L.y).local_set(L.yy);
      snake();
      f.local_get(L.xx).local_set(L.x);
      f.local_get(L.yy).local_set(L.y);
      f.local_get(L.x).i32_const(2).i32_add().local_set(L.t0);
      traceStoreImm(0, 0, L.t0);
      f.ifElse(
        (g) => {
          g.local_get(L.x).i32_const(1).i32_add().local_get(2).i32_lt_s()
            .local_get(L.y).i32_const(1).i32_add().local_get(5).i32_lt_s().i32_or();
        },
        (g) => {
          g.i32_const(1).local_set(L.d);
          g.while_(
            (h) => {
              h.local_get(L.d).local_get(2).local_get(5).i32_add().i32_le_s()
                .local_get(L.done).i32_eqz().i32_and();
            },
            (h) => {
              rowStart(L.d, L.base);
              h.local_get(L.d).i32_const(1).i32_sub().local_set(L.t0);
              rowStart(L.t0, L.prev);
              h.i32_const(0).local_set(L.kk);
              h.while_(
                (i2) => {
                  i2.local_get(L.kk).local_get(L.d).i32_le_s()
                    .local_get(L.done).i32_eqz().i32_and();
                },
                (i2) => {
                  i2.local_get(L.kk).i32_const(2).i32_mul().local_get(L.d).i32_sub().local_set(L.k);
                  i2.ifElse(
                    (j) => { j.local_get(L.kk).i32_const(0).i32_gt_s(); },
                    (j) => { j.local_get(L.kk).i32_const(1).i32_sub().local_set(L.t0); traceLoad(L.prev, L.t0, L.rm); },
                    (j) => { j.i32_const(0).local_set(L.rm); },
                  );
                  i2.ifElse(
                    (j) => { j.local_get(L.kk).local_get(L.d).i32_lt_s(); },
                    (j) => { traceLoad(L.prev, L.kk, L.ad); },
                    (j) => { j.i32_const(0).local_set(L.ad); },
                  );
                  i2.local_get(L.rm).i32_const(0).i32_ne()
                    .local_get(L.rm).i32_const(1).i32_sub().local_get(2).i32_lt_s().i32_and()
                    .local_set(L.canR);
                  i2.local_get(L.ad).i32_const(0).i32_ne()
                    .local_get(L.ad).i32_const(2).i32_sub().local_get(L.k).i32_sub()
                    .local_get(5).i32_lt_s().i32_and()
                    .local_set(L.canA);
                  i2.ifElse(
                    (j) => { j.local_get(L.canR).local_get(L.canA).i32_or(); },
                    (j) => {
                      j.local_get(L.rm).i32_const(1).i32_sub().i32_const(-2).local_get(L.canR).select().local_set(L.byDel);
                      j.local_get(L.ad).i32_const(2).i32_sub().i32_const(-2).local_get(L.canA).select().local_set(L.byIns);
                      j.local_get(L.byDel).local_get(L.byIns).local_get(L.byDel).local_get(L.byIns).i32_ge_s().select().local_set(L.xx);
                      j.local_get(L.xx).local_get(L.k).i32_sub().local_set(L.yy);
                      snake();
                      j.local_get(L.xx).i32_const(2).i32_add().local_set(L.t0);
                      traceStore(L.base, L.kk, L.t0);
                      j.ifElse(
                        (k2) => {
                          k2.local_get(L.xx).i32_const(1).i32_add().local_get(2).i32_ge_s()
                            .local_get(L.yy).i32_const(1).i32_add().local_get(5).i32_ge_s().i32_and();
                        },
                        (k2) => {
                          k2.local_get(L.d).local_set(L.D);
                          k2.local_get(L.kk).local_set(L.kf);
                          k2.i32_const(1).local_set(L.done);
                        },
                      );
                    },
                    (j) => {
                      j.i32_const(0).local_set(L.t0);
                      traceStore(L.base, L.kk, L.t0);
                    },
                  );
                  i2.local_get(L.kk).i32_const(1).i32_add().local_set(L.kk);
                },
              );
              h.local_get(L.d).i32_const(1).i32_add().local_set(L.d);
            },
          );
        },
      );
      // metaPtr[0] = D, metaPtr[1] = kf
      f.local_get(7).local_get(L.D).i32_store();
      f.local_get(7).i32_const(4).i32_add().local_get(L.kf).i32_store();
      f.local_get(L.D).ret();
    });
    b.exportFunc('search', fi);
  }


  // ---------- backtrack(vPtr, metaPtr, n, m, runsPtr, scratchPtr) -> runCount ----------
  // Mirrors v1's backtrack exactly (re-derives each choice; deletion wins ties).
  // runsPtr gets (kind, count) i32 pairs, kind 0=KEEP -1=DELETE 1=INSERT. scratchPtr is rev-list scratch.
  {
    const t = b.type([I32, I32, I32, I32, I32, I32], [I32]);
    // params: 0=vPtr 1=metaPtr 2=n 3=m 4=runsPtr 5=scratchPtr
    // locals: 6=D 7=kf 8=kk 9=d 10=k 11=xx 12=rm 13=ad 14=canR 15=canA 16=byDel 17=byIns
    //         18=deletion 19=xc 20=snake 21=revCount 22=i 23=runCount 24=first
    //         25=t0 26=t1 27=kind 28=count 29=base 30=prev 31=merge
    const L = {
      D: 6, kf: 7, kk: 8, d: 9, k: 10, xx: 11, rm: 12, ad: 13, canR: 14, canA: 15,
      byDel: 16, byIns: 17, deletion: 18, xc: 19, snake: 20, revCount: 21, i: 22,
      runCount: 23, first: 24, t0: 25, t1: 26, kind: 27, count: 28, base: 29, prev: 30,
      merge: 31,
    };
    const fi = b.func(t, [{ n: 26, t: I32 }], (f) => {
      const rowStart = (dLocal, dst) => {
        f.local_get(dLocal).local_get(dLocal).i32_const(1).i32_add().i32_mul()
          .i32_const(1).i32_shr_u().local_set(dst);
      };
      const traceLoad = (rowLocal, idxLocal, dst) => {
        f.local_get(0).local_get(rowLocal).local_get(idxLocal).i32_add()
          .i32_const(2).i32_shl().i32_add().i32_load().local_set(dst);
      };
      // rev.push(kind, count) — kind/count are locals; use t0/t1 as scratch for the values.
      const revPush = (kindLocal, countLocal) => {
        // scratch[2*revCount] = kind; scratch[2*revCount+1] = count; revCount++
        f.local_get(5).local_get(L.revCount).i32_const(3).i32_shl().i32_add()
          .local_get(kindLocal).i32_store();
        f.local_get(5).local_get(L.revCount).i32_const(3).i32_shl().i32_const(4).i32_add().i32_add()
          .local_get(countLocal).i32_store();
        f.local_get(L.revCount).i32_const(1).i32_add().local_set(L.revCount);
      };
      // D = meta[0]; kf = meta[1]
      f.local_get(1).i32_load().local_set(L.D);
      f.local_get(1).i32_const(4).i32_add().i32_load().local_set(L.kf);
      f.i32_const(0).local_set(L.revCount);
      f.local_get(L.kf).local_set(L.kk);
      // for (d = D; d >= 1; d--)
      f.local_get(L.D).local_set(L.d);
      f.while_(
        (g) => { g.local_get(L.d).i32_const(1).i32_ge_s(); },
        (g) => {
          rowStart(L.d, L.base);
          g.local_get(L.d).i32_const(1).i32_sub().local_set(L.t0);
          rowStart(L.t0, L.prev);
          // k = 2*kk - d
          g.local_get(L.kk).i32_const(2).i32_mul().local_get(L.d).i32_sub().local_set(L.k);
          // xx = trace[base+kk] - 2
          traceLoad(L.base, L.kk, L.t0);
          g.local_get(L.t0).i32_const(2).i32_sub().local_set(L.xx);
          // rm = kk>0 ? trace[prev+kk-1] : 0
          g.ifElse(
            (h) => { h.local_get(L.kk).i32_const(0).i32_gt_s(); },
            (h) => { h.local_get(L.kk).i32_const(1).i32_sub().local_set(L.t0); traceLoad(L.prev, L.t0, L.rm); },
            (h) => { h.i32_const(0).local_set(L.rm); },
          );
          // ad = kk<d ? trace[prev+kk] : 0
          g.ifElse(
            (h) => { h.local_get(L.kk).local_get(L.d).i32_lt_s(); },
            (h) => { traceLoad(L.prev, L.kk, L.ad); },
            (h) => { h.i32_const(0).local_set(L.ad); },
          );
          g.local_get(L.rm).i32_const(0).i32_ne()
            .local_get(L.rm).i32_const(1).i32_sub().local_get(2).i32_lt_s().i32_and()
            .local_set(L.canR);
          g.local_get(L.ad).i32_const(0).i32_ne()
            .local_get(L.ad).i32_const(2).i32_sub().local_get(L.k).i32_sub()
            .local_get(3).i32_lt_s().i32_and()
            .local_set(L.canA);
          g.local_get(L.rm).i32_const(1).i32_sub().i32_const(-2).local_get(L.canR).select().local_set(L.byDel);
          g.local_get(L.ad).i32_const(2).i32_sub().i32_const(-2).local_get(L.canA).select().local_set(L.byIns);
          // deletion = byDel >= byIns
          g.local_get(L.byDel).local_get(L.byIns).i32_ge_s().local_set(L.deletion);
          // xc = deletion ? byDel : byIns
          g.local_get(L.byDel).local_get(L.byIns).local_get(L.deletion).select().local_set(L.xc);
          // snake = xx - xc
          g.local_get(L.xx).local_get(L.xc).i32_sub().local_set(L.snake);
          // if (snake > 0) rev.push(KEEP, snake)
          g.ifElse(
            (h) => { h.local_get(L.snake).i32_const(0).i32_gt_s(); },
            (h) => {
              h.i32_const(KEEP).local_set(L.kind);
              h.local_get(L.snake).local_set(L.count);
              revPush(L.kind, L.count);
            },
          );
          // rev.push(deletion ? DELETE : INSERT, 1)
          g.local_get(L.deletion).ifStack(
            (h) => { h.i32_const(DELETE).local_set(L.kind); },
            (h) => { h.i32_const(INSERT).local_set(L.kind); },
          );
          g.i32_const(1).local_set(L.count);
          revPush(L.kind, L.count);
          // kk = deletion ? kk-1 : kk
          g.local_get(L.kk).i32_const(1).i32_sub().local_get(L.kk).local_get(L.deletion).select().local_set(L.kk);
          g.local_get(L.d).i32_const(1).i32_sub().local_set(L.d);
        },
      );
      // first = trace[0] - 2; if (first+1 > 0) rev.push(KEEP, first+1)
      f.local_get(0).i32_load().i32_const(2).i32_sub().local_set(L.first);
      f.ifElse(
        (g) => { g.local_get(L.first).i32_const(1).i32_add().i32_const(0).i32_gt_s(); },
        (g) => {
          g.i32_const(KEEP).local_set(L.kind);
          g.local_get(L.first).i32_const(1).i32_add().local_set(L.count);
          revPush(L.kind, L.count);
        },
      );
      // merge rev (latest-first) into runs (earliest-first) by iterating rev backwards
      f.i32_const(0).local_set(L.runCount);
      f.local_get(L.revCount).i32_const(1).i32_sub().local_set(L.i);
      f.while_(
        (g) => { g.local_get(L.i).i32_const(0).i32_ge_s(); },
        (g) => {
          // kind = scratch[2*i]; count = scratch[2*i+1]
          g.local_get(5).local_get(L.i).i32_const(3).i32_shl().i32_add().i32_load().local_set(L.kind);
          g.local_get(5).local_get(L.i).i32_const(3).i32_shl().i32_const(4).i32_add().i32_add().i32_load().local_set(L.count);
          // if (runCount>0 && runs[2*(runCount-1)] == kind) runs[2*(runCount-1)+1] += count
          // else { runs[2*runCount]=kind; runs[2*runCount+1]=count; runCount++; }
          // merge = (runCount>0) && (runs[2*(runCount-1)] == kind); the load is safe
          // even when runCount==0 (reads runsPtr-8, valid memory, result ANDed away).
          g.local_get(L.runCount).i32_const(0).i32_gt_s().local_set(L.t0);
          g.local_get(4).local_get(L.runCount).i32_const(1).i32_sub().i32_const(3).i32_shl().i32_add().i32_load().local_get(L.kind).i32_eq().local_set(L.t1);
          g.local_get(L.t0).local_get(L.t1).i32_and().local_set(L.merge);
          g.ifElse(
            (h) => { h.local_get(L.merge); },
            (h) => {
              // runs[2*(runCount-1)+1] += count
              h.local_get(4).local_get(L.runCount).i32_const(1).i32_sub().i32_const(3).i32_shl().i32_const(4).i32_add().i32_add()
                .local_get(4).local_get(L.runCount).i32_const(1).i32_sub().i32_const(3).i32_shl().i32_const(4).i32_add().i32_add().i32_load()
                .local_get(L.count).i32_add().i32_store();
            },
            (h) => {
              h.local_get(4).local_get(L.runCount).i32_const(3).i32_shl().i32_add().local_get(L.kind).i32_store();
              h.local_get(4).local_get(L.runCount).i32_const(3).i32_shl().i32_const(4).i32_add().i32_add().local_get(L.count).i32_store();
              h.local_get(L.runCount).i32_const(1).i32_add().local_set(L.runCount);
            },
          );
          g.local_get(L.i).i32_const(1).i32_sub().local_set(L.i);
        },
      );
      f.local_get(L.runCount).ret();
    });
    b.exportFunc('backtrack', fi);
  }


  // ============ decompose(aId, bId, n, m, aLo, aHi, bLo, bHi, L, minTrim, imbT, runsPtr, maxRuns, tracePtr, metaPtr, scratchPtr) -> runCount ============
  // Unique-core block decomposition for one L. Returns the middle runs
  // (aLo..aHi into bLo..bHi) in runsPtr, or -1 on failure (too many blocks,
  // a gap too large for the trace, or too many runs). The caller adds the
  // prefix/suffix keeps. Gap Myers uses v2's search/backtrack (funcs 7, 8)
  // with the id array as both hash arrays (ids are exact).
  {
    const t = b.type([I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32], [I32]);
    // params: 0=aId 1=bId 2=n 3=m 4=aLo 5=aHi 6=bLo 7=bHi 8=L 9=minTrim 10=imbT
    //         11=runsPtr 12=maxRuns 13=tracePtr 14=metaPtr 15=scratchPtr
    // locals: 16=blockCount 17=trimCount 18=chainCount 19=filtCount 20=runCount
    //         21=a0 22=b0 23=bi 24=ba 25=bb 26=blen 27=t 28=gapN 29=gapM 30=gapRuns
    //         31=kind 32=count 33=gi 34=t0
    const L = {
      blockCount: 16, trimCount: 17, chainCount: 18, filtCount: 19, runCount: 20,
      a0: 21, b0: 22, bi: 23, ba: 24, bb: 25, blen: 26, t: 27, gapN: 28, gapM: 29,
      gapRuns: 30, kind: 31, count: 32, gi: 33, t0: 34,
    };
    const fi = b.func(t, [{ n: 19, t: I32 }], (f) => {
      // appendRun(kindLocal, countLocal): appends (kind,count) to runsPtr,
      // merging with the previous run when kinds match; returns -1 on overflow.
      const emitAppendRun = (kindL, countL) => {
        f.ifElse(
          (g) => {
            g.local_get(L.runCount).i32_const(0).i32_gt_s()
              .local_get(11).local_get(L.runCount).i32_const(1).i32_sub().i32_const(3).i32_shl().i32_add().i32_load()
              .local_get(kindL).i32_eq().i32_and();
          },
          (g) => {
            // runs[2*(runCount-1)+1] += count
            g.local_get(11).local_get(L.runCount).i32_const(1).i32_sub().i32_const(3).i32_shl().i32_const(4).i32_add().i32_add()
              .local_get(11).local_get(L.runCount).i32_const(1).i32_sub().i32_const(3).i32_shl().i32_const(4).i32_add().i32_add().i32_load()
              .local_get(countL).i32_add().i32_store();
          },
          (g) => {
            g.ifElse(
              (h) => { h.local_get(L.runCount).local_get(12).i32_ge_s(); },
              (h) => { h.i32_const(-1).ret(); },
            );
            g.local_get(11).local_get(L.runCount).i32_const(3).i32_shl().i32_add().local_get(kindL).i32_store();
            g.local_get(11).local_get(L.runCount).i32_const(3).i32_shl().i32_const(4).i32_add().i32_add().local_get(countL).i32_store();
            g.local_get(L.runCount).i32_const(1).i32_add().local_set(L.runCount);
          },
        );
      };
      // gapMyers(a0L, a1emit, b0L, b1emit): emits the runs for one gap.
      // a1/b1 are given as JS callbacks that emit an i32 each.
      const emitGap = (a0L, a1emit, b0L, b1emit) => {
        // gapN = a1-a0; gapM = b1-b0
        a1emit(f); f.local_get(a0L).i32_sub().local_set(L.gapN);
        b1emit(f); f.local_get(b0L).i32_sub().local_set(L.gapM);
        f.ifElse(
          (g) => { g.local_get(L.gapN).i32_const(0).i32_eq().local_get(L.gapM).i32_const(0).i32_eq().i32_and(); },
          (g) => { /* empty gap: nothing */ },
          (g) => {
            g.ifElse(
              (h) => { h.local_get(L.gapN).i32_const(0).i32_eq(); },
              (h) => {
                h.local_get(L.gapM).local_set(L.count);
                h.i32_const(INSERT).local_set(L.kind);
                emitAppendRun(L.kind, L.count);
              },
              (h) => {
                h.ifElse(
                  (i2) => { i2.local_get(L.gapM).i32_const(0).i32_eq(); },
                  (i2) => {
                    i2.local_get(L.gapN).local_set(L.count);
                    i2.i32_const(DELETE).local_set(L.kind);
                    emitAppendRun(L.kind, L.count);
                  },
                  (i2) => {
                    // trace guard: N+M <= 900
                    i2.ifElse(
                      (j) => { j.local_get(L.gapN).local_get(L.gapM).i32_add().i32_const(900).i32_gt_s(); },
                      (j) => { j.i32_const(-1).ret(); },
                    );
                    // search(aId+a0*4, aId+a0*4, gapN, bId+b0*4, bId+b0*4, gapM, trace, meta)
                    i2.local_get(0).local_get(a0L).i32_const(2).i32_shl().i32_add()
                      .local_get(0).local_get(a0L).i32_const(2).i32_shl().i32_add()
                      .local_get(L.gapN)
                      .local_get(1).local_get(b0L).i32_const(2).i32_shl().i32_add()
                      .local_get(1).local_get(b0L).i32_const(2).i32_shl().i32_add()
                      .local_get(L.gapM)
                      .local_get(13).local_get(14).call(7).drop();
                    // backtrack(trace, meta, gapN, gapM, tmpRuns, scratch) -> gapRuns
                    i2.local_get(13).local_get(14).local_get(L.gapN).local_get(L.gapM)
                      .i32_const(MEM.SCRATCH + 0x8000).local_get(15).call(8).local_set(L.gapRuns);
                    // append each temp run
                    i2.i32_const(0).local_set(L.gi);
                    i2.while_(
                      (j) => { j.local_get(L.gi).local_get(L.gapRuns).i32_lt_s(); },
                      (j) => {
                        j.i32_const(MEM.SCRATCH + 0x8000).local_get(L.gi).i32_const(3).i32_shl().i32_add().i32_load().local_set(L.kind);
                        j.i32_const(MEM.SCRATCH + 0x8000).local_get(L.gi).i32_const(3).i32_shl().i32_const(4).i32_add().i32_add().i32_load().local_set(L.count);
                        emitAppendRun(L.kind, L.count);
                        j.local_get(L.gi).i32_const(1).i32_add().local_set(L.gi);
                      },
                    );
                  },
                );
              },
            );
          },
        );
      };
      // 1. findBlocks
      f.local_get(0).local_get(1).local_get(2).local_get(3).local_get(4).local_get(5).local_get(6).local_get(7)
        .local_get(8).i32_const(MEM.BTABLE).i32_const(BTABLE_SIZE - 1).i32_const(MEM.BNEXT)
        .i32_const(MEM.BLOCKS).i32_const(MAX_BLOCKS).call(2).local_set(L.blockCount);
      f.ifElse(
        (g) => { g.local_get(L.blockCount).i32_const(0).i32_lt_s(); },
        (g) => { g.i32_const(-1).ret(); },
      );
      // 2. trimBlocks
      f.i32_const(MEM.BLOCKS).local_get(L.blockCount).local_get(0)
        .i32_const(MEM.COUNT_A).i32_const(MEM.COUNT_B).local_get(9)
        .i32_const(MEM.BLOCKS_T).call(3).local_set(L.trimCount);
      // 3. sortBlocks
      f.i32_const(MEM.BLOCKS_T).local_get(L.trimCount).call(4);
      // 4. chainBlocks
      f.i32_const(MEM.BLOCKS_T).local_get(L.trimCount).i32_const(MEM.DP).i32_const(MEM.CHAIN).call(5).local_set(L.chainCount);
      // 5. filterBlocks
      f.i32_const(MEM.CHAIN).local_get(L.chainCount).local_get(4).local_get(5).local_get(6).local_get(7)
        .local_get(10).i32_const(MEM.CHAIN_F).call(6).local_set(L.filtCount);
      // 6. gaps + anchors -> runs
      f.i32_const(0).local_set(L.runCount);
      f.local_get(4).local_set(L.a0);
      f.local_get(6).local_set(L.b0);
      f.i32_const(0).local_set(L.bi);
      f.while_(
        (g) => { g.local_get(L.bi).local_get(L.filtCount).i32_lt_s(); },
        (g) => {
          g.i32_const(MEM.CHAIN_F).local_get(L.bi).i32_const(12).i32_mul().i32_add().i32_load().local_set(L.ba);
          g.i32_const(MEM.CHAIN_F).local_get(L.bi).i32_const(12).i32_mul().i32_add().i32_const(4).i32_add().i32_load().local_set(L.bb);
          g.i32_const(MEM.CHAIN_F).local_get(L.bi).i32_const(12).i32_mul().i32_add().i32_const(8).i32_add().i32_load().local_set(L.blen);
          g.i32_const(0).local_set(L.t);
          g.while_(
            (h) => { h.local_get(L.t).local_get(L.blen).i32_lt_s(); },
            (h) => {
              emitGap(L.a0, (f2) => { f2.local_get(L.ba).local_get(L.t).i32_add(); },
                L.b0, (f2) => { f2.local_get(L.bb).local_get(L.t).i32_add(); });
              // append KEEP 1 (the anchor line)
              h.i32_const(KEEP).local_set(L.kind);
              h.i32_const(1).local_set(L.count);
              emitAppendRun(L.kind, L.count);
              h.local_get(L.ba).local_get(L.t).i32_add().i32_const(1).i32_add().local_set(L.a0);
              h.local_get(L.bb).local_get(L.t).i32_add().i32_const(1).i32_add().local_set(L.b0);
              h.local_get(L.t).i32_const(1).i32_add().local_set(L.t);
            },
          );
          g.local_get(L.bi).i32_const(1).i32_add().local_set(L.bi);
        },
      );
      // final gap
      emitGap(L.a0, (f2) => { f2.local_get(5); }, L.b0, (f2) => { f2.local_get(7); });
      f.local_get(L.runCount).ret();
    });
    b.exportFunc('decompose', fi);
  }

  return b.finish();
}
