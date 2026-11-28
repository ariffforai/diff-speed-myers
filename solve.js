// diff-speed: a faster drop-in for makefun-diff 1.0.0.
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
// How this file is faster than the reference while answering exactly as it
// does:
//
// - Lines are interned to small integers (one Map per case, so the same
//   string always gets the same id and different strings different ids).
//   The whole search then runs on Int32Arrays, and every line comparison
//   is one integer comparison.
// - The search keeps its furthest-reaching points in one flat Int32Array,
//   one row per edit depth, instead of allocating a path object per
//   diagonal per depth. The row for depth d holds d + 1 points, stored
//   as x + 2 (x the last old line consumed, -1 for none), with 0 meaning
//   "no path reaches this diagonal".
// - The script is recovered by walking those rows back down, re-deriving
//   each step's choice with the same tie-break the forward search used.
//   (Walking the longest run of equal lines backwards instead would pick
//   a different equally short script wherever repeated lines offer a
//   choice, so the choice is re-derived, never guessed from the lines.)
// - Fast paths for identical texts and for a middle that is all
//   insertions or all deletions.
//
// Dependency-free ES module. Nothing is cached from one case to the next:
// every run() call interns and searches from scratch.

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

/** make.fun's own patch of input.old into input.new (the header's rule). */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('diff-speed: the input is { old, new }, two strings');
  }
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
