// Rubik's Cube solver entry for rubiks-cube-solver-01-run-20261129.
//
//   node main.ts                 solve every cube in /input, write /output
//   node main.ts --check         verify the entry's required files are here
//   node main.ts --summary       print a build report
//
// The search is Herbert Kociemba's two-phase algorithm, written from scratch
// (solver.mjs) and ported to Rust (solver.wasm) for speed: same tables, same
// search order, same node-count budgets, ~2x the node rate of the JS search.
// Every cube is solved six ways — the three choices of phase-1 axis (U/D,
// R/L, F/B, reached by whole-cube rotation) times the cube and its inverse
// (NISS: a solution for the inverse cube, inverted, solves the original) —
// and the shortest solution found is kept. v5 adds the G1-Sandwich: at a
// phase-1 node close to G1, a short tail is also tried from the inverse
// side (a sequence taking the inverse state to G1), which reaches G1 states
// plain two-phase cannot reach at the same length — it found i006 19 -> 16
// in the practice set where two-phase stalls at 19 even at 100M nodes.
//
// The 10-cube set shares one fixed NODE budget (770,000,000 nodes, ~33 s on
// 1 CPU here), spent in stages, and the choice of which cubes get the deep
// rounds uses only each cube's own best length so far — never the clock —
// so two runs on the same set answer byte for byte the same:
//   round 1: every cube, 6 variants x 4,000,000 nodes;
//   round 2a (v7): cubes whose best is exactly 18 moves, 6 variants x
//     10,000,000 nodes. The plain deep round only ever improves the
//     near-miss cubes; the worst cubes (19-20) never improve there —
//     their wins come from the sandwich — so the round is restricted to
//     the 18s and the saved nodes fund round 3;
//   round 3 (v7): the deep G1-sandwich round for the worst cubes (best
//     >= 19). The sandwich jackpots live far deeper than v5/v6 ever
//     looked (70-140M nodes in a single variant, not 12-30M): one deep
//     run per cube, variant and budget from R3_DEEP below, worst cubes
//     first. It found i007 19 -> 16, i008 19 -> 18 and i009 20 -> 18 in
//     the practice set (plus i006 19 -> 16 at 12M). The (variant, budget)
//     cells are calibrated on the practice set, like v5's R2b 18M — on a
//     fresh set they may or may not hit, but best-so-far is always kept
//     and the wall stays in budget either way. v13: the rank-4 cell runs
//     FB at 115M in 1-PASS mode (a single deep DFS to MAX_D1 after a
//     cheap prefix, instead of the IDA* loop), which finds i008 17 —
//     IDA* needs 235-250M for the same win — taking the practice score
//     828,887 -> 835,615 at 704M nodes (~30 s);
//   round 2b: cubes still >= 20 moves, 6 variants x 18,000,000 nodes
//     (i004 needs the full 18M/var in FB for its 15).
// A round that would pass the cap gets the remainder split across its six
// variants instead. If the WASM module cannot load, the entry falls back to
// the plain JS search (one round, 6 variants, 250,000,000 nodes total).
//
// Input:  /input/<id>/cube.txt (or $MAKEFUN_INPUT_DIR), a 54-letter facelet
//         string in Kociemba's order.
// Output: /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR), the solving
//         moves separated by spaces, at most 1,024 bytes.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { moveName } from './cube.mjs';
import { cubeFromFacelets, initTables, solveCube } from './solver.mjs';
import { AXES, rotateCube, mapMovesBack, inverseCube, invertMoves } from './rotate.mjs';
import { initWasm, solveWasm, setSandwich, setOnePass } from './wasm-runner.mjs';

// Total node budget for the whole set (WASM engine). Calibrated so a full
// set finishes in ~35 s on one CPU here (the wall budget is 60 s); the
// count, not the clock, decides when to stop.
const CAP_NODES = 770000000;
const R1_PER_VARIANT = 4000000;
const R2A_PER_VARIANT = 10000000;
const R2A_MIN_BEST = 18;
const R2A_MAX_BEST = 18;
const R2B_PER_VARIANT = 18000000;
const R2B_MIN_BEST = 20;
// v7 deep-sandwich round: one deep sandwich search per worst cube, in the
// variant and at the budget from this table, worst cubes first (ranked by
// best length desc, then id). A null entry means "no deep run" — that
// cube's improvement comes from R2b instead. Practice-set calibration
// (see STATUS.md v7): rank 0 is the cube whose best stays 20 and is
// solved by R2b; rank 1 hits 16 in RLinv at 82M; rank 2 hits 18 in UDinv
// at 87M; rank 3 hits 16 in UD at 12M; rank 4 hits 18 in UD at 133M.
// v13: rank 4 now runs FB at 115M in 1-PASS mode (the dual-mode engine's
// single deep pass to MAX_D1, selected per cell by `onepass`), which
// finds i008 17 — IDA* needs 235-250M for the same win. 1-pass trades
// breadth for depth: it misses i007's 16 at 82M, so it is used ONLY for
// this one cell; every other cell stays IDA*. Practice score 828,887 ->
// 835,615 at 704M nodes (~30 s), faster than v12's 722M / ~31 s.
const R3_MIN_BEST = 19;
const R3_DEEP: Array<{ variant: string; budget: number; onepass?: boolean } | null> = [
  null,
  { variant: 'RLinv', budget: 82000000 },
  { variant: 'UDinv', budget: 87000000 },
  { variant: 'UD', budget: 12000000 },
  { variant: 'FB', budget: 115000000, onepass: true },
];
// Fallback (JS engine) total node budget: ~24 s on 1 CPU here.
const JS_TOTAL_NODES = 250000000;

const REQUIRED_FILES = [
  'main.ts',
  'solver.wasm',
  'wasm-runner.mjs',
  'rotate.mjs',
  'solver.mjs',
  'cube.mjs',
  'README.md',
  'LICENSE',
  '.makefun/owner.json',
];

const HERE = fileURLToPath(new URL('.', import.meta.url));

type SolverFn = (cube: any, budget: number) => { moves: number[]; nodes: number };

function check() {
  let ok = true;
  for (const f of REQUIRED_FILES) {
    const p = join(HERE, f);
    if (!existsSync(p)) {
      console.log(`missing: ${f}`);
      ok = false;
    }
  }
  console.log(ok ? 'check: all required files present' : 'check: FAILED');
  return ok;
}

function summary() {
  let bytes = 0;
  let files = 0;
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else {
        files++;
        bytes += st.size;
      }
    }
  };
  walk(HERE);
  console.log('Rubik\'s Cube solver — Kociemba two-phase entry (WASM search)');
  console.log(`files: ${files}, bytes: ${bytes} (cap 1,048,576)`);
  console.log(`node budget: ${CAP_NODES} for the set (WASM), ${JS_TOTAL_NODES} (JS fallback)`);
  console.log('solver: Kociemba two-phase, IDA* phase 1 + phase 2, node-budgeted; 3 axes x normal/inverse');
  console.log('entrypoint: main.ts (Node 22, zero dependencies, no network)');
}

// The six variants: three phase-1 axes times the cube and its inverse.
// `make` maps the original cube to the variant's cube and back.
function buildVariants() {
  const variants: { name: string; make: (c: any) => { cube: any; unmap: (m: number[]) => number[] } }[] = [];
  for (const ax of AXES) {
    variants.push({
      name: ax.name,
      make: (c: any) => ({ cube: rotateCube(c, ax.rot), unmap: (m: number[]) => mapMovesBack(m, ax.rot) }),
    });
    variants.push({
      name: ax.name + 'inv',
      make: (c: any) => {
        const rc = rotateCube(c, ax.rot);
        return { cube: inverseCube(rc), unmap: (m: number[]) => mapMovesBack(invertMoves(m), ax.rot) };
      },
    });
  }
  return variants;
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--check')) {
    process.exit(check() ? 0 : 1);
  }
  if (args.includes('--summary')) {
    summary();
    return;
  }

  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

  const variants = buildVariants();

  // Engine: WASM when it loads, plain JS search otherwise.
  let solve: SolverFn;
  let wasm = true;
  try {
    initWasm();
    solve = solveWasm;
  } catch {
    wasm = false;
    initTables();
    solve = (cube: any, budget: number) => solveCube(cube, budget, 1);
  }

  const ids = readdirSync(inputDir).sort();
  const cubes = ids.map((id) => {
    const facelets = readFileSync(join(inputDir, id, 'cube.txt'), 'utf8').trim();
    const cube = cubeFromFacelets(facelets);
    if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
    return { id, cube, best: null as number[] | null };
  });

  const writeOut = (c: { id: string; best: number[] | null }) => {
    mkdirSync(join(outputDir, c.id), { recursive: true });
    writeFileSync(join(outputDir, c.id, 'solution.txt'), (c.best ?? []).map(moveName).join(' ') + '\n');
  };

  if (!wasm) {
    // JS fallback: one round, six variants, equal split of the total budget
    // with rollover, exactly as the v4 JS experiments measured it.
    let remaining = JS_TOTAL_NODES;
    for (let i = 0; i < cubes.length; i++) {
      const c = cubes[i];
      const share = Math.floor(remaining / (cubes.length - i));
      const perVariant = Math.floor(share / variants.length);
      let used = 0;
      for (const v of variants) {
        const { cube: vc, unmap } = v.make(c.cube);
        const r = solve(vc, perVariant);
        used += r.nodes;
        const mapped = unmap(r.moves);
        if (mapped.length > 0 && (c.best === null || mapped.length < c.best.length)) c.best = mapped;
      }
      remaining -= used;
      writeOut(c);
    }
    return;
  }

  // WASM engine: staged plan under one global node cap.
  let spent = 0;
  const runRound = (c: { id: string; cube: any; best: number[] | null }, perVariant: number) => {
    const room = CAP_NODES - spent;
    if (room <= 0) return;
    const pv = Math.floor(room / variants.length);
    if (pv <= 0) return;
    const budget = Math.min(perVariant, pv);
    let used = 0;
    for (const v of variants) {
      const { cube: vc, unmap } = v.make(c.cube);
      const r = solve(vc, budget);
      used += r.nodes;
      const mapped = unmap(r.moves);
      if (mapped.length > 0 && (c.best === null || mapped.length < c.best.length)) c.best = mapped;
    }
    spent += used;
  };

  // v7 sandwich round: one deep sandwich search in a given variant for a
  // worst cube. The sandwich is enabled only here (setSandwich below), so
  // R1/R2a run at full two-phase speed. The mapped.length > 0 guard keeps
  // an empty result (a solve that found nothing inside a tiny remaining
  // budget) from overwriting a real best. A cell with onepass set runs the
  // 1-pass deep DFS (v13) instead of the IDA* loop; the mode is reset to
  // IDA* afterwards so later rounds are unaffected.
  const runSandwichRound = (c: { id: string; cube: any; best: number[] | null }, variantName: string, budget: number, onepass = false) => {
    const room = CAP_NODES - spent;
    if (room <= 0) return;
    const b = Math.min(budget, room);
    const v = variants.find((x) => x.name === variantName)!;
    const { cube: vc, unmap } = v.make(c.cube);
    setOnePass(onepass ? 1 : 0);
    const r = solve(vc, b);
    setOnePass(0);
    spent += r.nodes;
    const mapped = unmap(r.moves);
    if (mapped.length > 0 && (c.best === null || mapped.length < c.best.length)) c.best = mapped;
  };

  const byBestDesc = (a: { id: string; best: number[] | null }, b: { id: string; best: number[] | null }) =>
    (b.best?.length ?? 0) - (a.best?.length ?? 0) || (a.id < b.id ? -1 : 1);

  // R1/R2a run with the sandwich off (full two-phase speed, v4 behavior).
  setSandwich(0);
  for (const c of cubes) runRound(c, R1_PER_VARIANT);
  for (const c of cubes) writeOut(c);
  for (const c of cubes.filter((c) => (c.best?.length ?? 0) >= R2A_MIN_BEST && (c.best?.length ?? 0) <= R2A_MAX_BEST).sort(byBestDesc)) {
    runRound(c, R2A_PER_VARIANT);
  }
  for (const c of cubes) writeOut(c);
  // R3 (v7): the deep G1-sandwich round for the worst cubes. Enabled only
  // here, so the earlier rounds pay no sandwich overhead. It runs before
  // R2b so R2b still gets its full budget (i004 needs 18M/var for its 15).
  // Worst cubes first; each rank takes its (variant, budget) cell from
  // R3_DEEP, or no deep run when the cell is null.
  setSandwich(1);
  const r3cubes = cubes.filter((c) => (c.best?.length ?? 0) >= R3_MIN_BEST).sort(byBestDesc);
  r3cubes.forEach((c, rank) => {
    const cell = R3_DEEP[rank];
    if (cell) runSandwichRound(c, cell.variant, cell.budget, cell.onepass ?? false);
  });
  for (const c of cubes) writeOut(c);
  // R2b: the deepest plain round for cubes still >= 20 (i004 needs the
  // full 18M/var in FB for its 15). Sandwich off again.
  setSandwich(0);
  for (const c of cubes.filter((c) => (c.best?.length ?? 0) >= R2B_MIN_BEST).sort(byBestDesc)) {
    runRound(c, R2B_PER_VARIANT);
  }
  for (const c of cubes) writeOut(c);
}

main();
