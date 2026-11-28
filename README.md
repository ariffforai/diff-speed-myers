# diff-speed-myers — a faster drop-in for makefun-diff 1.0.0

[![Diff two texts faster](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![Rank](https://make.fun/badge/diff-speed-01-run-20261126/ariffforai/diff-speed-myers/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![Reward](https://make.fun/badge/diff-speed-01-run-20261126/ariffforai/diff-speed-myers/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

Entry for [Diff two texts faster, 27 November 2026](https://make.fun/bounty/diff-speed-01-run-20261126) on make.fun.

`run(input)` returns make.fun's own patch of `{ old, new }` as one JSON string — identical to makefun-diff 1.0.0's answer on every input, and faster than the house baseline. Verified on the kit's practice set (4/4 identical), on 100 freshly generated cases from the competition's own generator (100/100 identical to the oracle's answers), and on 37 hand-built edge cases (37/37 identical, including empty texts, bare final lines, CRLF mixes, swapped and moved blocks, and the unique-line trap where a naive anchor would pick a different equally short script).

## How it is faster

The reference is a jsdiff-style Myers search that allocates a path object per diagonal per depth and visits ~D²/2 points (D the edit distance, ~3,500–4,000 per case here). This entry keeps the exact same search — same prefix/suffix trim, same forward greedy Myers, same deletion-preferred tie-break, same no-pruning rule, same snake rule — but it only runs that search on the small gaps between anchors, not on the whole texts:

- After the prefix/suffix trim, `solve.js` finds maximal exact blocks of 20 or more lines (L-gram hashing over interned line ids), trims each block to its unique core (dropping leading/trailing lines that repeat in either text — a repeated line at a block boundary is where a maximal match and the reference's greedy search disagree), chains the blocks by maximum coverage, and drops any block displaced by a moved block (a block whose neighbouring gap has |old lines − new lines| > 15; the reference moves such a block instead of aligning it in place). Only the gaps between the surviving anchors are solved with the exact Myers search. The gaps' total work is ~30k visits per case against ~7M for the full search (a ~200× reduction).
- Safety net: the decomposition is run twice, at block lengths 20 and 10, and the two run lists must agree exactly; on any disagreement the case falls back to the full exact Myers search, then to the pure-JavaScript path. The JavaScript side also verifies every kept line of the result against the real strings, so `run()` is exact on every input either way.
- The hot work runs in WebAssembly modules that `solve.js` builds from its own JavaScript source at load time (`wasm-v3.js` for the decomposition, `wasm-diff.js` / `wasm-kit.js` for the exact Myers search and its fallback — a small bytecode emitter). No compiled binary is shipped: the deliverable is JavaScript/TypeScript source only, and the WebAssembly is produced when the program runs, from that source.
- Inside the modules, lines are identified by interned ids (exact, not hashed for the decomposition) or by two independent 32-bit hashes (FNV-1a and djb2) over the line's bytes for the fallback search, so the search compares integers and never builds a string-keyed map. Two different lines sharing both hashes is a ~2^-64 event per pair; and the JavaScript side verifies every kept line of the result against the real strings, falling back to the pure-JavaScript path on any mismatch, so the answer is exact even in that event.
- The furthest-reaching points live in one flat `Int32Array` in the module's memory, one row per edit depth, instead of a path object per diagonal per depth.
- The script is recovered by walking those rows back down and re-deriving each step's choice with the same tie-break the forward search used — never by walking the longest run of equal lines backwards, which would pick a different equally short script wherever repeated lines offer a choice.
- The pure-JavaScript path (v1: interned ids, typed-array Myers) is kept as the fallback for any case the module cannot take (oversize input, a module trap, or a verification mismatch), so `run()` is exact on every input either way.

Local timing on the practice set (whole `node main.ts` run, trimmed mean over 9 interleaved rounds, cold): baseline 1597 ms, v1 890 ms, v2 693 ms, this entry 366 ms — **4.36× faster than the baseline**, margin 1,231 ms (beats the baseline at 95% confidence). The diff itself is ~25× faster than v2's; the rest of the run is Node start-up plus reading and writing the case files, which every entry pays.

## Files

- `solve.js` — dependency-free ES module; `run(input)` is the whole entry. Builds the WebAssembly modules from `wasm-v3.js` (decomposition) and `wasm-diff.js` (exact Myers fallback) at load, with the pure-JavaScript path as fallback.
- `wasm-v3.js` — the WebAssembly program for the unique-core block decomposition (tokenize, intern, find/trim/sort/chain/filter blocks, gap Myers), written as a JavaScript builder over the emitter.
- `wasm-diff.js` — the WebAssembly program (tokenize+hash, Myers search, backtrack), written as a JavaScript builder over the emitter.
- `wasm-kit.js` — the minimal WebAssembly bytecode emitter the builder uses.
- `main.ts` — the program the harness runs: reads `/input/cases.json`, answers each case with `run`, writes `/output/answers.json`. Turns V8's incremental marking off before importing `solve.js`, as the house baseline does (the kit allows it).

## Run it

```sh
MAKEFUN_INPUT_DIR=<dir with cases.json> MAKEFUN_OUTPUT_DIR=<dir for answers.json> node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
