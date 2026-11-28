# diff-speed-myers — a faster drop-in for makefun-diff 1.0.0

[![Diff two texts faster](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![Rank](https://make.fun/badge/diff-speed-01-run-20261126/ariffforai/diff-speed-myers/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![Reward](https://make.fun/badge/diff-speed-01-run-20261126/ariffforai/diff-speed-myers/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

Entry for [Diff two texts faster, 27 November 2026](https://make.fun/bounty/diff-speed-01-run-20261126) on make.fun.

`run(input)` returns make.fun's own patch of `{ old, new }` as one JSON string — identical to makefun-diff 1.0.0's answer on every input, and faster than the house baseline. Verified on the kit's practice set (4/4 identical), on 80 freshly generated cases from the competition's own generator (80/80 identical), and on 33 hand-built edge cases (33/33 identical, including empty texts, bare final lines, CRLF mixes, swapped lines, and the unique-line trap where a naive anchor would pick a different equally short script).

## How it is faster

The reference is a jsdiff-style Myers search that allocates a path object per diagonal per depth. This file keeps the exact same search — same prefix/suffix trim, same forward greedy Myers, same deletion-preferred tie-break, same no-pruning rule, same snake rule — but:

- lines are interned to integer ids (one Map per case), so the whole search runs on `Int32Array`s and every line comparison is one integer comparison;
- the furthest-reaching points live in one flat `Int32Array`, one row per edit depth, instead of a path object per diagonal per depth;
- the script is recovered by walking those rows back down and re-deriving each step's choice with the same tie-break the forward search used — never by walking the longest run of equal lines backwards, which would pick a different equally short script wherever repeated lines offer a choice.

Local timing on the practice set (whole `node main.ts` run, trimmed mean over 9 interleaved rounds): baseline 1581 ms, this entry 858 ms — **1.84× faster**, margin 724 ms (Welch t ≈ 57, beats the baseline at 95% confidence). The diff itself is ~2.5× faster; the rest of the run is Node start-up plus reading and writing the case files, which every entry pays.

## Files

- `solve.js` — dependency-free ES module; `run(input)` is the whole entry.
- `main.ts` — the program the harness runs: reads `/input/cases.json`, answers each case with `run`, writes `/output/answers.json`. Turns V8's incremental marking off before importing `solve.js`, as the house baseline does (the kit allows it).

## Run it

```sh
MAKEFUN_INPUT_DIR=<dir with cases.json> MAKEFUN_OUTPUT_DIR=<dir for answers.json> node main.ts
```

## License

MIT — see [LICENSE](LICENSE).
