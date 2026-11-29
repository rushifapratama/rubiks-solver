# Rubik's Cube Solver — Kociemba Two-Phase

[![competition](https://make.fun/badge/rubiks-cube-solver-01-run-20261129.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/rushifapratama/rubiks-solver/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261129/rushifapratama/rubiks-solver/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)

A solver for the 3x3x3 Rubik's Cube, written from scratch in plain Node.js
(zero dependencies, no network) for the Make Fun bounty
[rubiks-cube-solver-01-run-20261129](https://make.fun/bounty/rubiks-cube-solver-01-run-20261129)
($175, entries close 2 December 2026, results 9 December 2026).

## How it works

Herbert Kociemba's two-phase algorithm, implemented from scratch:

- **Phase 1** — IDA* over the orientation coordinates (corner twist 2187,
  edge flip 2048, UD-slice edge set 495) to reach a state whose twist, flip
  and slice are all solved, using only the 18 face turns.
- **Phase 2** — IDA* over the permutation coordinates (corner perm 40320,
  U/D-edge perm 40320, slice perm 24) using only the 10 moves that keep
  phase 1 solved (U, U2, U', D, D2, D', R2, L2, F2, B2).
- **Pruning tables** — the key to speed is not the single-coordinate
  distances (a random cube reads 4–5 but needs 11 moves to phase 1) but the
  *combined* tables: slice×twist (495×2187) and slice×flip (495×2048) for
  phase 1, corner×slice and edge×slice (40320×24 each) for phase 2. They
  are built by breadth-first search at startup in ~0.6 s.
- **Work budget, not wall clock** — the whole 10-cube set shares one fixed
  node budget (140,000,000 nodes); each cube gets an equal share of what is
  still unspent, so a hard cube never starves the ones after it and an easy
  cube's leftover rolls on. Nothing reads the clock, a file outside
  `/bot`, `/input`, `/output` or `/tmp`, or the environment, so two runs on
  the same set answer byte for byte the same.

`cube.mjs` is the kit's own cubie model and move definitions (the interface
to the generator/checker); every coordinate, move table, pruning table and
line of search code in `solver.mjs` is written fresh for this entry.

## Run it

```sh
node main.ts                 # solve every cube in /input, write /output
node main.ts --check         # verify the entry's required files are here
node main.ts --summary       # print a build report
```

Input: `/input/<id>/cube.txt` (or `$MAKEFUN_INPUT_DIR`), a 54-letter
facelet string in Kociemba's order. Output: `/output/<id>/solution.txt`
(or `$MAKEFUN_OUTPUT_DIR`), the solving moves separated by spaces in the
half-turn metric (U, U2, U' each count one move).

## Validation

Practice set (10 cubes, 16–18-move scrambles, par 14–16), scored with the
kit's own scorer:

| cube | scramble | par | solved in | points |
|------|----------|-----|-----------|--------|
| i001 | 16 | 14 | 16 | 812,500 |
| i002 | 17 | 15 | 21 | 608,163 |
| i003 | 16 | 14 | 20 | 592,000 |
| i004 | 16 | 14 | 21 | 555,556 |
| i005 | 18 | 16 | 19 | 767,313 |
| i006 | 16 | 14 | 20 | 592,000 |
| i007 | 16 | 14 | 20 | 592,000 |
| i008 | 17 | 15 | 19 | 698,615 |
| i009 | 18 | 16 | 20 | 712,000 |
| i010 | 17 | 15 | 20 | 650,000 |

**Practice score 658,015 / 1,000,000** (all 10 answered, all solved) —
above the house two-phase baseline's 564,967. Full set runs in **26.3 s
on 1 CPU** (table build ~0.6 s included), inside the 60 s wall budget.
Two runs on the practice set produce byte-identical outputs.

Ten further random 16–18-move scrambles (seeded generator, same no-
cancelling-neighbours rule as the kit) were each solved in 19–22 moves
and verified by applying the solution to the scrambled cube.
