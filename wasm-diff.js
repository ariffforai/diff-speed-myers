// Wasm diff pipeline (v2): tokenize+hash, scalar Myers search (two-hash line identity),
// backtrack -> runs. Exactness safety net: the JS caller verifies KEEP lines and falls
// back to v1's run() on any mismatch (hash collision ~1e-13/case).
import { WasmBuilder } from './wasm-kit.js';

const I32 = 0x7f;
const KEEP = 0, DELETE = -1, INSERT = 1;

export function buildDiffModule(memPages = 4096) {
  const b = new WasmBuilder();
  b.memory(memPages, 16384);
  b.exportMemory('memory');

  // ---------- tokenize(textPtr, textLen, h1Ptr, h2Ptr) -> lineCount ----------
  // Splits on '\n' exactly like v1's tokenize; per line stores FNV-1a (h1) and djb2 (h2).
  {
    const t = b.type([I32, I32, I32, I32], [I32]);
    // params 0=textPtr 1=textLen 2=h1Ptr 3=h2Ptr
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
          // byte = text[i]
          g.local_get(0).local_get(L.i).i32_add().i32_load8_u().local_set(L.byte);
          // h1 = (h1 ^ byte) * 16777619
          g.local_get(L.h1).local_get(L.byte).i32_xor().i32_const(16777619).i32_mul().local_set(L.h1);
          // h2 = (h2 << 5) + h2 + byte
          g.local_get(L.h2).i32_const(5).i32_shl().local_get(L.h2).i32_add().local_get(L.byte).i32_add().local_set(L.h2);
          // if byte == '\n': store hashes, count++, reset
          g.ifElse(
            (h) => { h.local_get(L.byte).i32_const(10).i32_eq(); },
            (h) => {
              h.local_get(2).local_get(L.count).i32_const(2).i32_shl().i32_add().local_get(L.h1).i32_store();
              h.local_get(3).local_get(L.count).i32_const(2).i32_shl().i32_add().local_get(L.h2).i32_store();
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
          g.local_get(2).local_get(L.count).i32_const(2).i32_shl().i32_add().local_get(L.h1).i32_store();
          g.local_get(3).local_get(L.count).i32_const(2).i32_shl().i32_add().local_get(L.h2).i32_store();
          g.local_get(L.count).i32_const(1).i32_add().local_set(L.count);
        },
      );
      f.local_get(L.count).ret();
    });
    b.exportFunc('tokenize', fi);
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

  return b.finish();
}
