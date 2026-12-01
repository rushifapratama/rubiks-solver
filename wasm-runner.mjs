// WASM runner for the Rubik's Cube solver.
//
// Loads solver.wasm (the Rust port of solver.mjs: same tables, same search
// order, same node-count budgets, so identical budgets give identical
// solutions at ~2x the node rate of the JS search) with Node built-ins only
// (fs + WebAssembly, zero dependencies, no network) and exposes one solve
// call per cube. All budgets are fixed node counts, never the wall clock,
// so two runs on the same set answer byte for byte the same.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));

let wasm = null;
let mem = null;
let scratch = 0;

export function initWasm() {
  const buf = readFileSync(HERE + 'solver.wasm');
  const module = new WebAssembly.Module(buf);
  const instance = new WebAssembly.Instance(module, {});
  wasm = instance.exports;
  mem = wasm.memory;
  scratch = wasm.scratch_ptr();
  wasm.init_tables();
}

// Enable/disable the G1-sandwich search (v5) in the WASM solver.
export function setSandwich(on) {
  wasm.set_sandwich(on ? 1 : 0);
}

// Enable/disable the 1-pass deep DFS (v13) in the WASM solver.
export function setOnePass(on) {
  wasm.set_onepass(on ? 1 : 0);
}

function twistEncode(co) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}

function flipEncode(eo) {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}

function binom(n, k) {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

function sliceEncode(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  const rev = [11 - pos[3], 11 - pos[2], 11 - pos[1], 11 - pos[0]];
  return binom(rev[0], 1) + binom(rev[1], 2) + binom(rev[2], 3) + binom(rev[3], 4);
}

// Solve one cube with a fixed node budget. Returns { moves, nodes }.
export function solveWasm(cube, budget) {
  const cp = new Uint8Array(mem.buffer, scratch, 8);
  const ep = new Uint8Array(mem.buffer, scratch + 8, 12);
  cp.set(cube.cp);
  ep.set(cube.ep);
  const nodes = wasm.solve(
    twistEncode(cube.co),
    flipEncode(cube.eo),
    sliceEncode(cube.ep),
    scratch,
    scratch + 8,
    budget,
    1,
  );
  const len = wasm.out_len();
  const moves = Array.from(new Uint8Array(mem.buffer, wasm.out_ptr(), len));
  return { moves, nodes };
}
