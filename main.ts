// Rubik's Cube solver entry for rubiks-cube-solver-01-run-20261129.
//
//   node main.ts                 solve every cube in /input, write /output
//   node main.ts --check         verify the entry's required files are here
//   node main.ts --summary       print a build report
//
// The solver (solver.mjs) is Herbert Kociemba's two-phase algorithm, written
// from scratch. The search is budgeted by NODE COUNT, never by the wall
// clock, so two runs on the same set answer byte for byte the same: each
// cube gets an equal share of the node budget still unspent, so a hard cube
// never starves the ones after it and an easy cube's leftover rolls on.
//
// Input:  /input/<id>/cube.txt (or $MAKEFUN_INPUT_DIR), a 54-letter facelet
//         string in Kociemba's order.
// Output: /output/<id>/solution.txt (or $MAKEFUN_OUTPUT_DIR), the solving
//         moves separated by spaces, at most 1,024 bytes.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { moveName } from './cube.mjs';
import { cubeFromFacelets, initTables, solveCube, tableStats } from './solver.mjs';

// Total node budget for the whole set of 10 cubes. Calibrated so a full set
// finishes in ~30 s on one CPU (the wall budget is 60 s), with the table
// build on top of it; the count, not the clock, decides when to stop.
const TOTAL_NODES = 140000000; // ~14M nodes per cube; ~29 s on 1 CPU here

const REQUIRED_FILES = [
  'main.ts',
  'solver.mjs',
  'cube.mjs',
  'README.md',
  'LICENSE',
  '.makefun/owner.json',
];

const HERE = fileURLToPath(new URL('.', import.meta.url));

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
  const walk = (dir) => {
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
  console.log('Rubik\'s Cube solver — Kociemba two-phase entry');
  console.log(`files: ${files}, bytes: ${bytes} (cap 1,048,576)`);
  console.log(`node budget: ${TOTAL_NODES} for the set`);
  console.log('solver: Kociemba two-phase, IDA* phase 1 + phase 2, node-budgeted');
  console.log('entrypoint: main.ts (Node 22, zero dependencies, no network)');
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

  initTables();

  const ids = readdirSync(inputDir).sort();
  let remaining = TOTAL_NODES;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const facelets = readFileSync(join(inputDir, id, 'cube.txt'), 'utf8').trim();
    const cube = cubeFromFacelets(facelets);
    if (cube === null) throw new Error(`${id}/cube.txt names no cube`);
    const share = Math.floor(remaining / (ids.length - i));
    const { moves, nodes } = solveCube(cube, share);
    remaining -= nodes;
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'solution.txt'), moves.map(moveName).join(' ') + '\n');
  }
}

main();
