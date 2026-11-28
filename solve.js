// diff-speed v2: the same exact answer as makefun-diff 1.0.0, faster.
//
// run(input) returns make.fun's own patch of input { old, new } as one JSON
// string, identical to makefun-diff 1.0.0's answer on every input. The patch
// rule, restated from the competition's description:
//
// - A text is cut into lines after every "\n" (the only separator; "\r" is
//   part of its line). A last line with no "\n" is a line too. Two lines are
//   equal only when they are the same code units, newline or its absence
//   included.
// - The common prefix of lines is kept, then the common suffix of the lines
//   left. Between them, Myers's greedy search from the first lines: for
//   d = 0, 1, 2, ... edits and each diagonal k = x - y from -d to d in
//   steps of 2, the furthest point a path of d edits reaches on k is either
//   one old line past the furthest (d-1)-point on diagonal k - 1 (a
//   deletion) or one new line past the furthest (d-1)-point on diagonal
//   k + 1 (an insertion), whichever lies further into the old text, and
//   the deletion when both reach the same point; a move past the end of
//   either text is no candidate, no edge diagonal is pruned, and from that
//   point the path follows every run of lines equal in both as far as it
//   goes. The first path to reach both ends is the script.
// - The patch: a line "makefun-diff/1 old=N new=M hunks=H deleted=D
//   inserted=I", then each hunk's line "@ os ol ns nl" and one line per
//   line it covers ("=" kept, "-" deleted, "+" inserted). Each run of
//   changes lists its deletions before its insertions and shows up to 3
//   kept lines before and after it; two runs at most 6 kept lines apart
//   share a hunk. A line that ends its text with no newline is written
//   with one and followed by a line "%". Identical texts are the first
//   line alone.
//
// How v2 is faster than the reference while answering exactly as it does:
//
// - The hot work (tokenize, the Myers search, the backtrack) runs in a
//   WebAssembly module that this file builds from its own JavaScript source
//   at load time (wasm-diff.js / wasm-kit.js). No compiled binary is
//   shipped: the deliverable is JavaScript source, and the WebAssembly is
//   produced when the program runs, from that source.
// - Lines are identified inside the module by two independent 32-bit hashes
//   (FNV-1a and djb2) over the line's bytes, so the search compares integers
//   and never builds a string-keyed map. Two different lines sharing both
//   hashes is a ~2^-64 event per pair; and the JavaScript side verifies
//   every kept line of the result against the real strings, falling back
//   to the pure-JavaScript path below on any mismatch, so the answer is
//   exact even in that event.
// - The search keeps its furthest-reaching points in one flat Int32Array
//   in the module's memory, one row per edit depth, instead of allocating
//   a path object per diagonal per depth. The row for depth d holds d + 1
//   points, stored as x + 2 (x the last old line consumed, -1 for none),
//   with 0 meaning "no path reaches this diagonal".
// - The script is recovered by walking those rows back down, re-deriving
//   each step's choice with the same tie-break the forward search used.
//   (Walking the longest run of equal lines backwards instead would pick
//   a different equally short script wherever repeated lines offer a
//   choice, so the choice is re-derived, never guessed from the lines.)
// - Fast paths for identical texts and for a middle that is all
//   insertions or all deletions.
// - The pure-JavaScript path (v1: interned ids, typed-array Myers) is kept
//   as the fallback for any case the module cannot take (oversize input,
//   a module trap, or a verification mismatch), so run() is exact on
//   every input either way.
//
// Dependency-free ES module (stdlib only). Nothing is cached from one case
// to the next: every run() call hashes and searches from scratch.

import { buildDiffModule } from './wasm-diff.js';

const FORMAT = 'makefun-diff/1';
const CONTEXT = 3;

const KEEP = 0;
const DELETE = -1;
const INSERT = 1;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  const lines = new Array(last);
  for (let i = 0; i < last; i++) lines[i] = parts[i] + '\n';
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * The edit runs of A[a0..a1) into B[b0..b1): [{ kind, count }] in order,
 * kind KEEP / DELETE / INSERT, exactly the runs the reference's search
 * produces (same depths, same diagonals, same tie-break, same snakes).
 * Pure-JavaScript path; kept as the fallback.
 */
function editRuns(A, a0, a1, B, b0, b1) {
  const N = a1 - a0;
  const M = b1 - b0;
  if (N === 0 && M === 0) return [];
  if (N === 0) return [{ kind: INSERT, count: M }];
  if (M === 0) return [{ kind: DELETE, count: N }];

  // One flat trace: row d starts at d * (d + 1) / 2 and holds d + 1
  // entries, index kk = 0..d for diagonal k = 2 * kk - d.
  let cap = 1024;
  let trace = new Int32Array(((cap + 1) * (cap + 2)) / 2);
  const rowStart = (d) => (d * (d + 1)) >> 1;

  // Depth 0: the snake from before both texts' first lines.
  let x = -1;
  let y = -1;
  while (x + 1 < N && y + 1 < M && A[a0 + x + 1] === B[b0 + y + 1]) {
    x++;
    y++;
  }
  trace[0] = x + 2;
  let D = 0;
  let kf = 0;
  if (x + 1 < N || y + 1 < M) {
    let done = false;
    for (let d = 1; d <= N + M && !done; d++) {
      if (d > cap) {
        const grown = new Int32Array((((cap * 2) + 1) * ((cap * 2) + 2)) / 2);
        grown.set(trace);
        trace = grown;
        cap *= 2;
      }
      const base = rowStart(d);
      const prev = rowStart(d - 1);
      for (let kk = 0; kk <= d; kk++) {
        const k = kk * 2 - d;
        const rm = kk > 0 ? trace[prev + kk - 1] : 0;
        const ad = kk < d ? trace[prev + kk] : 0;
        // A deletion is a candidate when its path exists and its next
        // old line is inside the text; an insertion when its path exists
        // and its next new line is inside the text.
        const canRemove = rm !== 0 && rm - 1 < N;
        const canAdd = ad !== 0 && ad - 2 - k < M;
        if (!canRemove && !canAdd) {
          trace[base + kk] = 0;
          continue;
        }
        // Further into the old text wins; the deletion wins a tie.
        const byDeletion = canRemove ? rm - 1 : -2;
        const byInsertion = canAdd ? ad - 2 : -2;
        let xx = byDeletion >= byInsertion ? byDeletion : byInsertion;
        let yy = xx - k;
        let ai = a0 + xx + 1;
        let bi = b0 + yy + 1;
        while (ai < a1 && bi < b1 && A[ai] === B[bi]) {
          xx++;
          yy++;
          ai++;
          bi++;
        }
        trace[base + kk] = xx + 2;
        if (xx + 1 >= N && yy + 1 >= M) {
          D = d;
          kf = kk;
          done = true;
          break;
        }
      }
    }
    if (!done) throw new Error('diff-speed: the search ended without reaching both ends');
  }

  // Walk the trace back down, re-deriving each step's choice with the
  // same rule the forward search used, so the recovered script is the
  // forward search's own. Steps come out latest-first; the list is
  // reversed and neighbouring runs of one kind are joined.
  const rev = [];
  let kk = kf;
  for (let d = D; d >= 1; d--) {
    const base = rowStart(d);
    const prev = rowStart(d - 1);
    const k = kk * 2 - d;
    const xx = trace[base + kk] - 2;
    const rm = kk > 0 ? trace[prev + kk - 1] : 0;
    const ad = kk < d ? trace[prev + kk] : 0;
    const canRemove = rm !== 0 && rm - 1 < N;
    const canAdd = ad !== 0 && ad - 2 - k < M;
    const byDeletion = canRemove ? rm - 1 : -2;
    const byInsertion = canAdd ? ad - 2 : -2;
    const deletion = byDeletion >= byInsertion;
    const xc = deletion ? byDeletion : byInsertion;
    const snake = xx - xc;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: deletion ? DELETE : INSERT, count: 1 });
    kk = deletion ? kk - 1 : kk;
  }
  const first = trace[0] - 2;
  if (first + 1 > 0) rev.push({ kind: KEEP, count: first + 1 });
  rev.reverse();
  const runs = [];
  for (const r of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** The patch text for a text pair's lines and its edit runs (shared by both paths). */
function formatPatch(aLines, bLines, runs) {
  const n = aLines.length;
  const m = bLines.length;
  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', aLines[at]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', aLines[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', bLines[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', aLines[at]));
  }
  return out.join('');
}

/** Pure-JavaScript patch (v1). Exact; the fallback for the module path. */
function runV1(input) {
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;

  // Intern both texts' lines to integer ids (fresh Map per case).
  const ids = new Map();
  let nextId = 0;
  const A = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const s = aLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
      ids.set(s, id);
    }
    A[i] = id;
  }
  const B = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const s = bLines[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = nextId++;
      ids.set(s, id);
    }
    B[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(A, prefix, n - suffix, B, prefix, m - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
  return formatPatch(aLines, bLines, runs);
}

// ---------------------------------------------------------------------------
// WebAssembly fast path: the module is built from JavaScript source at load
// time (wasm-diff.js), so the deliverable stays JavaScript source.
// ---------------------------------------------------------------------------

// Fixed layout inside the module's memory (256 MiB). Texts are at most
// ~1.6 MB each and lines at most 40,000 in the graded sets; anything
// larger falls back to the JavaScript path.
const OLD_TEXT = 0;
const NEW_TEXT = 0x200000; // 2 MiB; old text must fit below this
const H1A = 0x400000;
const H2A = 0x440000;
const H1B = 0x500000;
const H2B = 0x540000;
const META = 0x700000;
const RUNS = 0x740000;
const SCRATCH = 0x780000;
const TRACE = 0x800000; // 8 MiB; room to 256 MiB holds D up to ~11,000
const MAX_LINES = 60000;
const MAX_TEXT_BYTES = 0x1f0000;

let wasm = null;
try {
  const mod = new WebAssembly.Module(buildDiffModule());
  const inst = new WebAssembly.Instance(mod, {});
  wasm = {
    memory: inst.exports.memory,
    tokenize: inst.exports.tokenize,
    search: inst.exports.search,
    backtrack: inst.exports.backtrack,
  };
} catch {
  wasm = null; // no WebAssembly here: every case takes the JavaScript path
}

const enc = new TextEncoder();

/**
 * The WebAssembly patch. Returns the patch string, or null when this case
 * must take the JavaScript path (oversize input, a module trap, or a kept
 * line that does not match the real strings, which would mean the two
 * line hashes collided).
 */
function runWasm(input) {
  if (wasm === null) return null;
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;
  if (n > MAX_LINES || m > MAX_LINES) return null;
  const oldBytes = enc.encode(input.old);
  const newBytes = enc.encode(input.new);
  if (oldBytes.length > MAX_TEXT_BYTES || newBytes.length > MAX_TEXT_BYTES) return null;
  try {
    const u8 = new Uint8Array(wasm.memory.buffer);
    const u32 = new Uint32Array(wasm.memory.buffer);
    const i32 = new Int32Array(wasm.memory.buffer);
    u8.set(oldBytes, OLD_TEXT);
    u8.set(newBytes, NEW_TEXT);
    const nA = wasm.tokenize(OLD_TEXT, oldBytes.length, H1A, H2A);
    const nB = wasm.tokenize(NEW_TEXT, newBytes.length, H1B, H2B);
    if (nA !== n || nB !== m) return null;
    // Common prefix, then common suffix, on the two line hashes.
    let prefix = 0;
    while (prefix < n && prefix < m
      && u32[H1A / 4 + prefix] === u32[H1B / 4 + prefix]
      && u32[H2A / 4 + prefix] === u32[H2B / 4 + prefix]) prefix++;
    let suffix = 0;
    while (suffix < n - prefix && suffix < m - prefix
      && u32[H1A / 4 + n - 1 - suffix] === u32[H1B / 4 + m - 1 - suffix]
      && u32[H2A / 4 + n - 1 - suffix] === u32[H2B / 4 + m - 1 - suffix]) suffix++;
    const N = n - prefix - suffix;
    const M = m - prefix - suffix;
    const runs = [];
    if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
    if (N !== 0 || M !== 0) {
      if (N === 0) runs.push({ kind: INSERT, count: M });
      else if (M === 0) runs.push({ kind: DELETE, count: N });
      else {
        wasm.search(H1A + prefix * 4, H2A + prefix * 4, N, H1B + prefix * 4, H2B + prefix * 4, M, TRACE, META);
        const runCount = wasm.backtrack(TRACE, META, N, M, RUNS, SCRATCH);
        for (let i = 0; i < runCount; i++) {
          runs.push({ kind: i32[RUNS / 4 + 2 * i], count: i32[RUNS / 4 + 2 * i + 1] });
        }
      }
    }
    if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
    // Verify every kept line against the real strings: a kept line the
    // module reports must be the same line in both texts. A mismatch
    // means the two hashes collided, and the JavaScript path answers.
    let o = 0;
    let p = 0;
    for (const r of runs) {
      if (r.kind === KEEP) {
        for (let k = 0; k < r.count; k++) {
          if (aLines[o + k] !== bLines[p + k]) return null;
        }
        o += r.count;
        p += r.count;
      } else if (r.kind === DELETE) o += r.count;
      else p += r.count;
    }
    if (o !== n || p !== m) return null;
    return formatPatch(aLines, bLines, runs);
  } catch {
    return null; // a module trap: the JavaScript path answers
  }
}

/** make.fun's own patch of input.old into input.new (the header's rule). */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
  return runWasm(input) ?? runV1(input);
}
