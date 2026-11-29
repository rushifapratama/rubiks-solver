// Rubik's Cube solver: Herbert Kociemba's two-phase algorithm, implemented from
// scratch for rubiks-cube-solver-01-run-20261129.
//
// The cube is a 3x3x3 in cubie form (cp/co for 8 corners, ep/eo for 12 edges),
// using the kit's cube.mjs only for its move definitions (BASIC) and its
// facelet parsing (Cube.fromFacelets). Everything else here — coordinates,
// move tables, pruning tables, search — is written fresh.
//
// Phase 1 reaches a state with corners and edges oriented and the four
// middle-layer (UD-slice) edges in the middle layer, using any of the 18 moves.
// Phase 2 then solves the cube using only U, D quarter turns and R, L, F, B
// half turns, which keep phase 1's properties. Both phases are IDA* over
// pruning tables, and the search is budgeted by NODE COUNT, never by the wall
// clock, so two runs on the same set answer byte for byte the same.
//
// Coordinates:
//   twist  0..2186   corner orientation (3^7)
//   flip   0..2047   edge orientation (2^11)
//   slice  0..494    UD-slice edges: which 4 of 12 slots they sit in (495)
//                       (their order is a phase-2 coordinate, sperm)
//   cperm  0..40319  corner permutation (8!)
//   eperm  0..40319  permutation of the 8 U/D edges (8!)
//   sperm  0..23     permutation of the 4 slice edges (4!)

import { BASIC, Cube } from './cube.mjs';

// ---------------------------------------------------------------------------
// Small combinatorics helpers
// ---------------------------------------------------------------------------

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

function binom(n, k) {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  let r = 1;
  for (let i = 0; i < k; i++) r = (r * (n - i)) / (i + 1);
  return r;
}

// Factoradic rank of a permutation p of 0..n-1.
function permRank(p) {
  const n = p.length;
  let rank = 0;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) smaller++;
    rank += smaller * FACT[n - 1 - i];
  }
  return rank;
}

// Inverse of permRank: writes the permutation of 0..n-1 with the given rank
// into out (length n).
function permUnrank(rank, n, out) {
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const idx = (rank / f) | 0;
    rank -= idx * f;
    out[i] = avail.splice(idx, 1)[0];
  }
}

// Colexicographic rank of a 4-subset of {0..11}, given as sorted positions.
// rank 0 is the subset {0,1,2,3}.
function combRank4(sorted) {
  return (
    binom(sorted[0], 1) +
    binom(sorted[1], 2) +
    binom(sorted[2], 3) +
    binom(sorted[3], 4)
  );
}

// Inverse of combRank4: writes the sorted 4-subset of the given rank.
// Colex unranking: pick the largest x with C(x, k) <= remaining, top down.
function combUnrank4(rank, out) {
  let r = rank;
  let max = 12;
  for (let k = 4; k >= 1; k--) {
    let x = max - 1;
    while (binom(x, k) > r) x--;
    out[k - 1] = x;
    r -= binom(x, k);
    max = x;
  }
}

// ---------------------------------------------------------------------------
// Coordinate encode / decode
// ---------------------------------------------------------------------------

function twistEncode(co) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}

function twistDecode(t, co) {
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    co[i] = t % 3;
    sum += co[i];
    t = (t / 3) | 0;
  }
  co[7] = (3 - (sum % 3)) % 3;
}

function flipEncode(eo) {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}

function flipDecode(f, eo) {
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    eo[i] = f & 1;
    sum += eo[i];
    f >>= 1;
  }
  eo[11] = sum % 2;
}

// Slice coordinate: WHICH four of the twelve edge slots hold the UD-slice
// edges (FR, FL, BL, BR) — the set only, not their order. The order is a
// phase-2 coordinate (sperm). This is what makes phase 1's goal invariant
// under phase-2 moves: U/D turns never touch the slice, and R2/L2/F2/B2
// move slice edges only among the slice slots. Ranked over the reversed
// positions, so the solved slice {8,9,10,11} ranks 0. Range 0..494.
function sliceEncode(ep) {
  const pos = [];
  for (let i = 0; i < 12; i++) {
    if (ep[i] >= 8) pos.push(i);
  }
  const rev = [11 - pos[3], 11 - pos[2], 11 - pos[1], 11 - pos[0]];
  return combRank4(rev);
}

function sliceDecode(s, ep) {
  const rev = [0, 0, 0, 0];
  combUnrank4(s, rev);
  const pos = [11 - rev[3], 11 - rev[2], 11 - rev[1], 11 - rev[0]];
  // Canonical representative: slice edges in home order at the positions,
  // non-slice edges elsewhere in increasing order. The slice coordinate
  // never depends on the representative's permutation.
  let next = 0;
  let k = 0;
  for (let i = 0; i < 12; i++) {
    if (k < 4 && i === pos[k]) {
      ep[i] = 8 + k;
      k++;
    } else {
      ep[i] = next++;
    }
  }
}

// ---------------------------------------------------------------------------
// Effective moves: the cubie transform of each of the 18 moves.
// move m = face*3 + power; power 0/1/2 = one/two/three quarter turns.
// Compose A then B: cp[to] = A.cp[B.cp[to]], co[to] = (A.co[B.cp[to]] + B.co[to]) % 3.
// ---------------------------------------------------------------------------

function composeMove(a, b) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let to = 0; to < 8; to++) {
    cp[to] = a.cp[b.cp[to]];
    co[to] = (a.co[b.cp[to]] + b.co[to]) % 3;
  }
  for (let to = 0; to < 12; to++) {
    ep[to] = a.ep[b.ep[to]];
    eo[to] = (a.eo[b.ep[to]] + b.eo[to]) % 2;
  }
  return { cp, co, ep, eo };
}

// EFF[18]: the effective transform of each move.
const EFF = [];
for (let face = 0; face < 6; face++) {
  let cur = BASIC[face];
  for (let power = 0; power < 3; power++) {
    EFF.push(cur);
    cur = composeMove(cur, BASIC[face]);
  }
}

// Phase-2 moves: U, U2, U', D, D2, D', R2, L2, F2, B2 (move numbers).
export const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const P2_FACE = P2_MOVES.map((m) => (m / 3) | 0);

// ---------------------------------------------------------------------------
// Move tables (built once at init)
// ---------------------------------------------------------------------------

let twistMove, flipMove, sliceMove; // phase 1: [coord][18]
let cornerMove, edgeMove, sliceMove2; // phase 2: [coord][10]
let twistPrun, flipPrun, slicePrun; // phase 1 pruning tables (single coords)
let cornerPrun, edgePrun, slicePrun2; // phase 2 pruning tables (single coords)
// Combined pruning tables: the single-coordinate distances badly
// underestimate the true depth (a random cube reads 4-5 but needs 11), so
// the search drowns. The combined tables count the distance to solve two
// coordinates at once and are far tighter: slice×twist, slice×flip and
// twist×flip for phase 1; corner×slice and edge×slice for phase 2.
let sliceTwistPrun; // [slice*2187 + twist], phase 1
let sliceFlipPrun; // [slice*2048 + flip], phase 1
let twistFlipPrun; // [twist*2048 + flip], phase 1
let cornerSlicePrun; // [cperm*24 + sperm], phase 2
let edgeSlicePrun; // [eperm*24 + sperm], phase 2

function buildMoveTables() {
  twistMove = new Uint16Array(2187 * 18);
  flipMove = new Uint16Array(2048 * 18);
  sliceMove = new Uint16Array(495 * 18);
  cornerMove = new Uint16Array(40320 * 10);
  edgeMove = new Uint16Array(40320 * 10);
  sliceMove2 = new Uint8Array(24 * 10);

  const co = new Array(8);
  const nco = new Array(8);
  const eo = new Array(12);
  const neo = new Array(12);
  const ep = new Array(12);
  const nep = new Array(12);
  const cp = new Array(8);
  const ncp = new Array(8);
  const ep8 = new Array(8);
  const nep8 = new Array(8);
  const sp = new Array(4);
  const nsp = new Array(4);

  for (let t = 0; t < 2187; t++) {
    twistDecode(t, co);
    for (let m = 0; m < 18; m++) {
      const mv = EFF[m];
      for (let to = 0; to < 8; to++) nco[to] = (co[mv.cp[to]] + mv.co[to]) % 3;
      twistMove[t * 18 + m] = twistEncode(nco);
    }
  }
  for (let f = 0; f < 2048; f++) {
    flipDecode(f, eo);
    for (let m = 0; m < 18; m++) {
      const mv = EFF[m];
      for (let to = 0; to < 12; to++) neo[to] = (eo[mv.ep[to]] + mv.eo[to]) % 2;
      flipMove[f * 18 + m] = flipEncode(neo);
    }
  }
  for (let s = 0; s < 495; s++) {
    sliceDecode(s, ep);
    for (let m = 0; m < 18; m++) {
      const mv = EFF[m];
      for (let to = 0; to < 12; to++) nep[to] = ep[mv.ep[to]];
      sliceMove[s * 18 + m] = sliceEncode(nep);
    }
  }
  for (let c = 0; c < 40320; c++) {
    permUnrank(c, 8, cp);
    for (let j = 0; j < 10; j++) {
      const mv = EFF[P2_MOVES[j]];
      for (let to = 0; to < 8; to++) ncp[to] = cp[mv.cp[to]];
      cornerMove[c * 10 + j] = permRank(ncp);
    }
  }
  for (let e = 0; e < 40320; e++) {
    permUnrank(e, 8, ep8);
    for (let j = 0; j < 10; j++) {
      const mv = EFF[P2_MOVES[j]];
      for (let to = 0; to < 8; to++) nep8[to] = ep8[mv.ep[to]];
      edgeMove[e * 10 + j] = permRank(nep8);
    }
  }
  for (let s = 0; s < 24; s++) {
    permUnrank(s, 4, sp);
    for (let j = 0; j < 10; j++) {
      const mv = EFF[P2_MOVES[j]];
      for (let to = 0; to < 4; to++) nsp[to] = sp[mv.ep[8 + to] - 8];
      sliceMove2[s * 10 + j] = permRank(nsp);
    }
  }
}

// Breadth-first pruning table: shortest distance from coordinate 0, using
// the given move table (moves = number of columns).
function buildPruningTable(size, moves, moveTable) {
  const prun = new Int8Array(size).fill(-1);
  prun[0] = 0;
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const d = prun[cur];
    const base = cur * moves;
    for (let m = 0; m < moves; m++) {
      const nxt = moveTable[base + m];
      if (prun[nxt] === -1) {
        prun[nxt] = d + 1;
        queue[tail++] = nxt;
      }
    }
  }
  return prun;
}

export function initTables() {
  buildMoveTables();
  twistPrun = buildPruningTable(2187, 18, twistMove);
  flipPrun = buildPruningTable(2048, 18, flipMove);
  slicePrun = buildPruningTable(495, 18, sliceMove);
  cornerPrun = buildPruningTable(40320, 10, cornerMove);
  edgePrun = buildPruningTable(40320, 10, edgeMove);
  slicePrun2 = buildPruningTable(24, 10, sliceMove2);
  sliceTwistPrun = buildCombinedTable(495, 2187, 18, sliceMove, twistMove);
  sliceFlipPrun = buildCombinedTable(495, 2048, 18, sliceMove, flipMove);
  twistFlipPrun = buildCombinedTable(2187, 2048, 18, twistMove, flipMove);
  cornerSlicePrun = buildCombinedTable(40320, 24, 10, cornerMove, sliceMove2);
  edgeSlicePrun = buildCombinedTable(40320, 24, 10, edgeMove, sliceMove2);
}

// Breadth-first pruning table over a PAIR of coordinates (a, b): the
// distance to solve both at once. Index = a * sizeB + b. The pair's move
// tables are moveA (moves columns) and moveB.
function buildCombinedTable(sizeA, sizeB, moves, moveA, moveB) {
  const size = sizeA * sizeB;
  const prun = new Int8Array(size).fill(-1);
  prun[0] = 0;
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const cur = queue[head++];
    const a = (cur / sizeB) | 0;
    const b = cur % sizeB;
    const d = prun[cur];
    const baseA = a * moves;
    const baseB = b * moves;
    for (let m = 0; m < moves; m++) {
      const nxt = moveA[baseA + m] * sizeB + moveB[baseB + m];
      if (prun[nxt] === -1) {
        prun[nxt] = d + 1;
        queue[tail++] = nxt;
      }
    }
  }
  return prun;
}

// Phase-1 heuristic: the distance to solve (slice, twist), (slice, flip)
// and (twist, flip) at once. This dominates the single-coordinate distances.
function h1(t, f, s) {
  const a = sliceTwistPrun[s * 2187 + t];
  const b = sliceFlipPrun[s * 2048 + f];
  const c = twistFlipPrun[t * 2048 + f];
  let m = a > b ? a : b;
  return c > m ? c : m;
}

// Phase-2 heuristic: the distance to solve (corner perm, slice perm) and
// (edge perm, slice perm) at once.
function h2(cp, ep, sp) {
  const a = cornerSlicePrun[cp * 24 + sp];
  const b = edgeSlicePrun[ep * 24 + sp];
  return a > b ? a : b;
}

export function tableStats() {
  const mx = (a) => {
    let m = 0;
    for (let i = 0; i < a.length; i++) if (a[i] > m) m = a[i];
    return m;
  };
  return {
    twistMax: mx(twistPrun),
    flipMax: mx(flipPrun),
    sliceMax: mx(slicePrun),
    cornerMax: mx(cornerPrun),
    edgeMax: mx(edgePrun),
  };
}

// ---------------------------------------------------------------------------
// Search: IDA* phase 1 + IDA* phase 2, budgeted by node count.
// ---------------------------------------------------------------------------

const MAX_D1 = 14; // deepest phase 1 searched
const MAX_LEN = 22; // longest total solution kept
const P2_NODE_CAP = 20000; // nodes one phase-2 call may spend

let nodes = 0; // nodes spent in the current solve
let nodeBudget = 0;
let aborted = false;
let bestMoves = null; // best solution found (array of move numbers)
let bestLen = Infinity;
let totalNodesSpent = 0; // nodes spent across restarts in one solveCube call
// Per-restart move-order rotation: ties in the heuristic ordering keep the
// rotated order (the insertion sorts below are stable), so different
// restarts explore different prefixes of the same search tree.
let orderShift1 = 0; // phase 1: rotation of the 18 moves
let orderShift2 = 0; // phase 2: rotation of the 10 moves
let p1Path = new Int8Array(16); // phase-1 moves on the current path
let p2Path = new Int8Array(24); // phase-2 moves on the current path
let p1Len = 0; // depth of the phase-1 state phase 2 is solving from
let p2Nodes = 0; // nodes spent in the current phase-2 call

// Per-depth scratch for phase-1 move ordering (depth-indexed: recursion
// levels never share a depth, so these are safe to reuse).
const ORDER1_BUF = [];
const CHILDH1_BUF = [];
for (let d = 0; d < 16; d++) {
  ORDER1_BUF.push(new Int8Array(18));
  CHILDH1_BUF.push(new Int8Array(18));
}

// Per-depth scratch for phase-2 move ordering (depth-indexed: recursion
// levels never share a depth, so these are safe to reuse).
const ORDER_BUF = [];
const CHILDH_BUF = [];
for (let d = 0; d < 24; d++) {
  ORDER_BUF.push(new Int8Array(10));
  CHILDH_BUF.push(new Int8Array(10));
}

// Working permutations for replaying the phase-1 path at a solved state
// (ping-pong buffers, so applying a move allocates nothing). Only cp/ep
// are needed: the phase-2 coordinates at a solved node come from these.
// NOTE: the descent itself no longer tracks cp/ep — the path is replayed
// only at the rare solved states (see dfs1), which is far cheaper than
// tracking every edge traversed.
const workCp = [new Int8Array(8), new Int8Array(8)];
const workEp = [new Int8Array(12), new Int8Array(12)];
let workSide = 0;
// The original cube's permutations, the replay's starting point.
const origCp = new Int8Array(8);
const origEp = new Int8Array(12);

function applyMoveToWork(m) {
  const mv = EFF[m];
  const srcCp = workCp[workSide];
  const srcEp = workEp[workSide];
  const dstCp = workCp[1 - workSide];
  const dstEp = workEp[1 - workSide];
  for (let to = 0; to < 8; to++) dstCp[to] = srcCp[mv.cp[to]];
  for (let to = 0; to < 12; to++) dstEp[to] = srcEp[mv.ep[to]];
  workSide = 1 - workSide;
}

// Replay the current phase-1 path from the original cube into the work
// buffers, so the solved state's permutations are available for phase 2.
function replayPathToWork(depth) {
  workCp[0].set(origCp);
  workEp[0].set(origEp);
  workSide = 0;
  for (let i = 0; i < depth; i++) applyMoveToWork(p1Path[i]);
}

function oppositeFace(face) {
  return (face + 3) % 6;
}

// Phase 2: one depth-limited DFS, returning the first solution it finds
// (moves ordered by the child's heuristic, so the first is usually short).
// The caller only accepts totals shorter than the best so far, so repeated
// calls with a tightening limit hunt for shorter solutions.
function dfs2(depth, cp, ep, sp, limit) {
  if (aborted) return true;
  nodes++;
  p2Nodes++;
  if (nodes >= nodeBudget || p2Nodes >= P2_NODE_CAP) {
    if (nodes >= nodeBudget) aborted = true;
    return false;
  }
  const h = h2(cp, ep, sp);
  if (h === 0) {
    const total = p1Len + depth;
    if (total < bestLen) {
      bestLen = total;
      bestMoves = [];
      for (let i = 0; i < p1Len; i++) bestMoves.push(p1Path[i]);
      for (let i = 0; i < depth; i++) bestMoves.push(P2_MOVES[p2Path[i]]);
    }
    return true;
  }
  if (depth + h > limit) return false;
  const prevFace = depth > 0 ? P2_FACE[p2Path[depth - 1]] : -1;
  // Order the admissible moves by the child's heuristic (cheapest first).
  // Only admissible moves get their heuristic computed.
  const order = ORDER_BUF[depth];
  const childH = CHILDH_BUF[depth];
  let nCand = 0;
  for (let ji = 0; ji < 10; ji++) {
    const j = (ji + orderShift2) % 10;
    const face = P2_FACE[j];
    if (face === prevFace) continue;
    if (prevFace !== -1 && face === oppositeFace(prevFace) && prevFace < face) continue;
    childH[nCand] = h2(cornerMove[cp * 10 + j], edgeMove[ep * 10 + j], sliceMove2[sp * 10 + j]);
    order[nCand] = j;
    nCand++;
  }
  // Stable insertion sort by childH; the rotated candidate order breaks ties.
  for (let i = 1; i < nCand; i++) {
    const key = order[i];
    const kh = childH[i];
    let k = i - 1;
    while (k >= 0 && childH[k] > kh) {
      order[k + 1] = order[k];
      childH[k + 1] = childH[k];
      k--;
    }
    order[k + 1] = key;
    childH[k + 1] = kh;
  }
  for (let oi = 0; oi < nCand; oi++) {
    const j = order[oi];
    p2Path[depth] = j;
    if (
      dfs2(
        depth + 1,
        cornerMove[cp * 10 + j],
        edgeMove[ep * 10 + j],
        sliceMove2[sp * 10 + j],
        limit,
      )
    ) {
      return true;
    }
    if (aborted) return true;
  }
  return false;
}

// Phase 2 driver: iterative deepening on the phase-2 length, from the
// heuristic up to `limit`. The first solution found is the shortest
// phase-2 completion for this state. Iterative deepening matters: at a
// small limit a bad first branch is pruned after a few nodes, so the search
// reaches the good branch instead of wandering to the full limit. The node
// cap bounds the whole call (all limits together), so one bad state cannot
// eat the cube's budget.
function solvePhase2(cp, ep, sp, limit) {
  const h0 = h2(cp, ep, sp);
  if (h0 > limit) return false;
  p2Nodes = 0;
  for (let lim = h0; lim <= limit; lim++) {
    if (dfs2(0, cp, ep, sp, lim)) return true;
    if (aborted || p2Nodes >= P2_NODE_CAP) return false;
  }
  return false;
}

// Phase 1: DFS to depth d1lim. Whenever the state is phase-1 solved, try
// phase 2 with the remaining length. A solved state needs no deeper phase-1
// walk: any continuation from it is a phase-2 move, which phase 2 explores.
function dfs1(depth, t, f, s, d1lim) {
  if (aborted) return;
  nodes++;
  if (nodes >= nodeBudget) {
    aborted = true;
    return;
  }
  if (t === 0 && f === 0 && s === 0) {
    replayPathToWork(depth);
    const cp = permRank(workCp[workSide]);
    const ep = permRank(Array.from(workEp[workSide].slice(0, 8)));
    const sp = permRank(Array.from(workEp[workSide].slice(8)).map((v) => v - 8));
    p1Len = depth;
    const room = Math.min(bestLen - 1, MAX_LEN) - depth;
    if (room >= 0) solvePhase2(cp, ep, sp, room);
    return;
  }
  if (depth >= d1lim) return;
  const h = h1(t, f, s);
  if (depth + h > d1lim) return;
  const prevFace = depth > 0 ? (p1Path[depth - 1] / 3) | 0 : -1;
  // Order the admissible moves by the child's heuristic (cheapest first),
  // so good phase-1 states are reached early. Only admissible moves get
  // their heuristic computed (same-face and redundant opposite-face moves
  // are never tried, so scoring them is wasted work).
  const order = ORDER1_BUF[depth];
  const childH = CHILDH1_BUF[depth];
  let nCand = 0;
  for (let mi = 0; mi < 18; mi++) {
    const m = (mi + orderShift1) % 18;
    const face = (m / 3) | 0;
    if (face === prevFace) continue;
    if (prevFace !== -1 && face === oppositeFace(prevFace) && prevFace < face) continue;
    childH[nCand] = h1(twistMove[t * 18 + m], flipMove[f * 18 + m], sliceMove[s * 18 + m]);
    order[nCand] = m;
    nCand++;
  }
  // Stable insertion sort by childH; the rotated candidate order above
  // breaks ties, so different restarts explore different tree prefixes.
  for (let i = 1; i < nCand; i++) {
    const key = order[i];
    const kh = childH[i];
    let k = i - 1;
    while (k >= 0 && childH[k] > kh) {
      order[k + 1] = order[k];
      childH[k + 1] = childH[k];
      k--;
    }
    order[k + 1] = key;
    childH[k + 1] = kh;
  }
  for (let oi = 0; oi < nCand; oi++) {
    const m = order[oi];
    p1Path[depth] = m;
    dfs1(depth + 1, twistMove[t * 18 + m], flipMove[f * 18 + m], sliceMove[s * 18 + m], d1lim);
    if (aborted) return;
  }
}

// Solve one cube. Returns { moves: number[], nodes: number }.
// The budget is split evenly over `restarts` passes, each with a different
// move-order rotation, and only the shortest solution found is kept. The
// incumbent bestLen tightens later passes, so they only accept strictly
// shorter solutions. All budgets are fixed node counts, never the clock,
// so the result is deterministic.
export function solveCube(cube, budget, restarts = 1) {
  bestMoves = null;
  bestLen = Infinity;
  totalNodesSpent = 0;

  origCp.set(cube.cp);
  origEp.set(cube.ep);

  const t0 = twistEncode(cube.co);
  const f0 = flipEncode(cube.eo);
  const s0 = sliceEncode(cube.ep);
  const h0 = h1(t0, f0, s0);

  const perRestart = Math.floor(budget / restarts);
  for (let r = 0; r < restarts; r++) {
    orderShift1 = (r * 7) % 18;
    orderShift2 = (r * 3) % 10;
    nodes = 0;
    nodeBudget = perRestart;
    aborted = false;
    for (let d1lim = h0; d1lim <= MAX_D1; d1lim++) {
      if (aborted) break;
      p1Len = 0;
      dfs1(0, t0, f0, s0, d1lim);
      // A solution needs phase 1 strictly shorter than its total length.
      if (bestMoves !== null && d1lim + 1 >= bestLen) break;
    }
    totalNodesSpent += nodes;
  }

  if (bestMoves === null) return { moves: [], nodes: totalNodesSpent };
  return { moves: bestMoves, nodes: totalNodesSpent };
}

// Parse a facelet string into a Cube (null when invalid).
export function cubeFromFacelets(s) {
  return Cube.fromFacelets(s);
}

