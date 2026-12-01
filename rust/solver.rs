// Rubik's Cube solver (Kociemba two-phase), ported to Rust for WASM.
// Faithful translation of solver.mjs: same tables, same search order, same
// node-count budgets, so identical budgets give identical solutions.
// Exports a tiny C ABI for Node (fs + WebAssembly only, no deps).
#![allow(dead_code)]

use std::sync::OnceLock;

// ---------------------------------------------------------------------------
// Small combinatorics helpers
// ---------------------------------------------------------------------------
const FACT: [i32; 9] = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

fn binom(n: i32, k: i32) -> i32 {
    if k < 0 || k > n {
        return 0;
    }
    if k == 0 || k == n {
        return 1;
    }
    let mut r = 1i32;
    for i in 0..k {
        r = (r * (n - i)) / (i + 1);
    }
    r
}

fn perm_rank(p: &[u8]) -> u32 {
    let n = p.len();
    let mut rank: u32 = 0;
    for i in 0..n {
        let mut smaller = 0u32;
        for j in (i + 1)..n {
            if p[j] < p[i] {
                smaller += 1;
            }
        }
        rank += smaller * FACT[n - 1 - i] as u32;
    }
    rank
}

fn perm_unrank(mut rank: u32, n: usize, out: &mut [u8]) {
    let mut avail: Vec<u8> = (0..n as u8).collect();
    for i in 0..n {
        let f = FACT[n - 1 - i] as u32;
        let idx = (rank / f) as usize;
        rank -= idx as u32 * f;
        out[i] = avail.remove(idx);
    }
}

fn comb_rank4(sorted: &[i32; 4]) -> i32 {
    binom(sorted[0], 1) + binom(sorted[1], 2) + binom(sorted[2], 3) + binom(sorted[3], 4)
}

fn comb_unrank4(mut rank: i32, out: &mut [i32; 4]) {
    let mut max = 12i32;
    for k in (1..=4).rev() {
        let mut x = max - 1;
        while binom(x, k) > rank {
            x -= 1;
        }
        out[(k - 1) as usize] = x;
        rank -= binom(x, k);
        max = x;
    }
}

// ---------------------------------------------------------------------------
// Coordinate encode / decode
// ---------------------------------------------------------------------------
fn twist_encode(co: &[u8; 8]) -> u32 {
    let mut t = 0u32;
    for i in 0..7 {
        t = t * 3 + co[i] as u32;
    }
    t
}

fn twist_decode(mut t: u32, co: &mut [u8; 8]) {
    let mut sum = 0u32;
    for i in (0..7).rev() {
        co[i] = (t % 3) as u8;
        sum += co[i] as u32;
        t /= 3;
    }
    co[7] = ((3 - (sum % 3)) % 3) as u8;
}

fn flip_encode(eo: &[u8; 12]) -> u32 {
    let mut f = 0u32;
    for i in 0..11 {
        f = f * 2 + eo[i] as u32;
    }
    f
}

fn flip_decode(mut f: u32, eo: &mut [u8; 12]) {
    let mut sum = 0u32;
    for i in (0..11).rev() {
        eo[i] = (f & 1) as u8;
        sum += eo[i] as u32;
        f >>= 1;
    }
    eo[11] = (sum % 2) as u8;
}

fn slice_encode(ep: &[u8; 12]) -> u32 {
    let mut pos = [0i32; 4];
    let mut k = 0;
    for i in 0..12 {
        if ep[i] >= 8 {
            pos[k] = i as i32;
            k += 1;
        }
    }
    let rev = [11 - pos[3], 11 - pos[2], 11 - pos[1], 11 - pos[0]];
    comb_rank4(&rev) as u32
}

fn slice_decode(s: u32, ep: &mut [u8; 12]) {
    let mut rev = [0i32; 4];
    comb_unrank4(s as i32, &mut rev);
    let pos = [11 - rev[3], 11 - rev[2], 11 - rev[1], 11 - rev[0]];
    let mut next = 0u8;
    let mut k = 0usize;
    for i in 0..12 {
        if k < 4 && i as i32 == pos[k] {
            ep[i] = 8 + k as u8;
            k += 1;
        } else {
            ep[i] = next;
            next += 1;
        }
    }
}

// ---------------------------------------------------------------------------
// Moves: BASIC face turns (copied from cube.mjs) and EFF[18] composites.
// ---------------------------------------------------------------------------
#[derive(Clone, Copy)]
struct CubieMove {
    cp: [u8; 8],
    co: [u8; 8],
    ep: [u8; 12],
    eo: [u8; 12],
}

const BASIC: [CubieMove; 6] = [
    CubieMove { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    CubieMove { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    CubieMove { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
    CubieMove { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    CubieMove { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
    CubieMove { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

fn compose_move(a: &CubieMove, b: &CubieMove) -> CubieMove {
    let mut cp = [0u8; 8];
    let mut co = [0u8; 8];
    let mut ep = [0u8; 12];
    let mut eo = [0u8; 12];
    for to in 0..8 {
        cp[to] = a.cp[b.cp[to] as usize];
        co[to] = (a.co[b.cp[to] as usize] + b.co[to]) % 3;
    }
    for to in 0..12 {
        ep[to] = a.ep[b.ep[to] as usize];
        eo[to] = (a.eo[b.ep[to] as usize] + b.eo[to]) % 2;
    }
    CubieMove { cp, co, ep, eo }
}

fn build_eff() -> [CubieMove; 18] {
    let mut eff = [BASIC[0]; 18];
    for face in 0..6 {
        let mut cur = BASIC[face];
        for power in 0..3 {
            eff[face * 3 + power] = cur;
            cur = compose_move(&cur, &BASIC[face]);
        }
    }
    eff
}

// --- G1-Sandwich helpers (v5) ---
// The sandwich splits the phase-1 work: P from the scramble side and a
// short Q from the inverse side, with (P.S).Q in G1. Equivalently A = Q^-1
// takes (P.S)^-1 to G1, so at a phase-1 node x = P.S we run a bounded
// search on x^-1; for each G1 state h = A.x^-1 found, phase 2 gives R and
// the full solution is M = P ++ invert(R) ++ invert(A). Every candidate M
// is verified against the original cube before it is accepted.
fn invert_move(m: usize) -> usize {
    let p = m % 3;
    (m / 3) * 3 + if p == 1 { 1 } else { 2 - p }
}

// Inverse cube: C^-1 (mirrors rotate.mjs inverseCube).
fn inverse_cube(
    cp: &[u8; 8], co: &[u8; 8], ep: &[u8; 12], eo: &[u8; 12],
) -> ([u8; 8], [u8; 8], [u8; 12], [u8; 12]) {
    let mut icp = [0u8; 8];
    let mut ico = [0u8; 8];
    let mut iep = [0u8; 12];
    let mut ieo = [0u8; 12];
    for i in 0..8 {
        icp[cp[i] as usize] = i as u8;
        ico[cp[i] as usize] = ((3 - co[i]) % 3) as u8;
    }
    for i in 0..12 {
        iep[ep[i] as usize] = i as u8;
        ieo[ep[i] as usize] = eo[i];
    }
    (icp, ico, iep, ieo)
}

// Apply move mv (a CubieMove) to a full cube state, in place.
fn apply_move_full(cp: &mut [u8; 8], co: &mut [u8; 8], ep: &mut [u8; 12], eo: &mut [u8; 12], mv: &CubieMove) {
    let ocp = *cp;
    let oco = *co;
    let oep = *ep;
    let oeo = *eo;
    for to in 0..8 {
        cp[to] = ocp[mv.cp[to] as usize];
        co[to] = (oco[mv.cp[to] as usize] + mv.co[to]) % 3;
    }
    for to in 0..12 {
        ep[to] = oep[mv.ep[to] as usize];
        eo[to] = (oeo[mv.ep[to] as usize] + mv.eo[to]) % 2;
    }
}

const P2_MOVES: [usize; 10] = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];
const P2_FACE: [usize; 10] = [0, 0, 0, 3, 3, 3, 1, 4, 2, 5];

// Unchecked table reads: every index below is in-bounds by construction
// (coordinates are always in range, move numbers < 18 / < 10). Bounds
// checks on ~80 lookups per search node cost ~30% of the node rate.
#[inline(always)]
unsafe fn u16at(v: &[u16], i: usize) -> u16 { *v.get_unchecked(i) }
#[inline(always)]
unsafe fn u8at(v: &[u8], i: usize) -> u8 { *v.get_unchecked(i) }
#[inline(always)]
unsafe fn i8at(v: &[i8], i: usize) -> i8 { *v.get_unchecked(i) }

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------
pub struct Tables {
    twist_move: Vec<u16>,
    flip_move: Vec<u16>,
    slice_move: Vec<u16>,
    corner_move: Vec<u16>,
    edge_move: Vec<u16>,
    slice_move2: Vec<u8>,
    slice_twist_prun: Vec<i8>,
    slice_flip_prun: Vec<i8>,
    twist_flip_prun: Vec<i8>,
    corner_slice_prun: Vec<i8>,
    edge_slice_prun: Vec<i8>,
}

fn build_pruning_table(size: usize, moves: usize, move_table: &[u16]) -> Vec<i8> {
    let mut prun = vec![-1i8; size];
    prun[0] = 0;
    let mut queue = vec![0u32; size];
    let mut head = 0usize;
    let mut tail = 0usize;
    queue[tail] = 0;
    tail += 1;
    while head < tail {
        let cur = queue[head] as usize;
        head += 1;
        let d = prun[cur];
        let base = cur * moves;
        for m in 0..moves {
            let nxt = move_table[base + m] as usize;
            if prun[nxt] == -1 {
                prun[nxt] = d + 1;
                queue[tail] = nxt as u32;
                tail += 1;
            }
        }
    }
    prun
}

fn build_pruning_table_u8(size: usize, moves: usize, move_table: &[u8]) -> Vec<i8> {
    let mut prun = vec![-1i8; size];
    prun[0] = 0;
    let mut queue = vec![0u32; size];
    let mut head = 0usize;
    let mut tail = 0usize;
    queue[tail] = 0;
    tail += 1;
    while head < tail {
        let cur = queue[head] as usize;
        head += 1;
        let d = prun[cur];
        let base = cur * moves;
        for m in 0..moves {
            let nxt = move_table[base + m] as usize;
            if prun[nxt] == -1 {
                prun[nxt] = d + 1;
                queue[tail] = nxt as u32;
                tail += 1;
            }
        }
    }
    prun
}

fn build_combined_table(size_a: usize, size_b: usize, moves: usize, move_a: &[u16], move_b: &[u16]) -> Vec<i8> {
    let size = size_a * size_b;
    let mut prun = vec![-1i8; size];
    prun[0] = 0;
    let mut queue = vec![0u32; size];
    let mut head = 0usize;
    let mut tail = 0usize;
    queue[tail] = 0;
    tail += 1;
    while head < tail {
        let cur = queue[head] as usize;
        head += 1;
        let a = cur / size_b;
        let b = cur % size_b;
        let d = prun[cur];
        let base_a = a * moves;
        let base_b = b * moves;
        for m in 0..moves {
            let nxt = move_a[base_a + m] as usize * size_b + move_b[base_b + m] as usize;
            if prun[nxt] == -1 {
                prun[nxt] = d + 1;
                queue[tail] = nxt as u32;
                tail += 1;
            }
        }
    }
    prun
}

fn build_combined_table_mixed(size_a: usize, size_b: usize, moves: usize, move_a: &[u16], move_b: &[u8]) -> Vec<i8> {
    let size = size_a * size_b;
    let mut prun = vec![-1i8; size];
    prun[0] = 0;
    let mut queue = vec![0u32; size];
    let mut head = 0usize;
    let mut tail = 0usize;
    queue[tail] = 0;
    tail += 1;
    while head < tail {
        let cur = queue[head] as usize;
        head += 1;
        let a = cur / size_b;
        let b = cur % size_b;
        let d = prun[cur];
        let base_a = a * moves;
        let base_b = b * moves;
        for m in 0..moves {
            let nxt = move_a[base_a + m] as usize * size_b + move_b[base_b + m] as usize;
            if prun[nxt] == -1 {
                prun[nxt] = d + 1;
                queue[tail] = nxt as u32;
                tail += 1;
            }
        }
    }
    prun
}

impl Tables {
    fn build() -> Tables {
        let eff = build_eff();
        let mut twist_move = vec![0u16; 2187 * 18];
        let mut flip_move = vec![0u16; 2048 * 18];
        let mut slice_move = vec![0u16; 495 * 18];
        let mut corner_move = vec![0u16; 40320 * 10];
        let mut edge_move = vec![0u16; 40320 * 10];
        let mut slice_move2 = vec![0u8; 24 * 10];

        let mut co = [0u8; 8];
        let mut nco = [0u8; 8];
        let mut eo = [0u8; 12];
        let mut neo = [0u8; 12];
        let mut ep = [0u8; 12];
        let mut nep = [0u8; 12];
        let mut cp = [0u8; 8];
        let mut ncp = [0u8; 8];
        let mut ep8 = [0u8; 8];
        let mut nep8 = [0u8; 8];
        let mut sp = [0u8; 4];
        let mut nsp = [0u8; 4];

        for t in 0..2187u32 {
            twist_decode(t, &mut co);
            for m in 0..18 {
                let mv = &eff[m];
                for to in 0..8 {
                    nco[to] = (co[mv.cp[to] as usize] + mv.co[to]) % 3;
                }
                twist_move[t as usize * 18 + m] = twist_encode(&nco) as u16;
            }
        }
        for f in 0..2048u32 {
            flip_decode(f, &mut eo);
            for m in 0..18 {
                let mv = &eff[m];
                for to in 0..12 {
                    neo[to] = (eo[mv.ep[to] as usize] + mv.eo[to]) % 2;
                }
                flip_move[f as usize * 18 + m] = flip_encode(&neo) as u16;
            }
        }
        for s in 0..495u32 {
            slice_decode(s, &mut ep);
            for m in 0..18 {
                let mv = &eff[m];
                for to in 0..12 {
                    nep[to] = ep[mv.ep[to] as usize];
                }
                slice_move[s as usize * 18 + m] = slice_encode(&nep) as u16;
            }
        }
        for c in 0..40320u32 {
            perm_unrank(c, 8, &mut cp);
            for j in 0..10 {
                let mv = &eff[P2_MOVES[j]];
                for to in 0..8 {
                    ncp[to] = cp[mv.cp[to] as usize];
                }
                corner_move[c as usize * 10 + j] = perm_rank(&ncp) as u16;
            }
        }
        for e in 0..40320u32 {
            perm_unrank(e, 8, &mut ep8);
            for j in 0..10 {
                let mv = &eff[P2_MOVES[j]];
                for to in 0..8 {
                    nep8[to] = ep8[mv.ep[to] as usize];
                }
                edge_move[e as usize * 10 + j] = perm_rank(&nep8) as u16;
            }
        }
        for s in 0..24u32 {
            perm_unrank(s, 4, &mut sp);
            for j in 0..10 {
                let mv = &eff[P2_MOVES[j]];
                for to in 0..4 {
                    nsp[to] = sp[mv.ep[8 + to] as usize - 8];
                }
                slice_move2[s as usize * 10 + j] = perm_rank(&nsp) as u8;
            }
        }

        let slice_twist_prun = build_combined_table(495, 2187, 18, &slice_move, &twist_move);
        let slice_flip_prun = build_combined_table(495, 2048, 18, &slice_move, &flip_move);
        let twist_flip_prun = build_combined_table(2187, 2048, 18, &twist_move, &flip_move);
        let corner_slice_prun = build_combined_table_mixed(40320, 24, 10, &corner_move, &slice_move2);
        let edge_slice_prun = build_combined_table_mixed(40320, 24, 10, &edge_move, &slice_move2);

        Tables {
            twist_move,
            flip_move,
            slice_move,
            corner_move,
            edge_move,
            slice_move2,
            slice_twist_prun,
            slice_flip_prun,
            twist_flip_prun,
            corner_slice_prun,
            edge_slice_prun,
        }
    }

    #[inline]
    fn h1(&self, t: u32, f: u32, s: u32) -> i32 {
        let a = unsafe { i8at(&self.slice_twist_prun, s as usize * 2187 + t as usize) } as i32;
        let b = unsafe { i8at(&self.slice_flip_prun, s as usize * 2048 + f as usize) } as i32;
        let c = unsafe { i8at(&self.twist_flip_prun, t as usize * 2048 + f as usize) } as i32;
        let m = if a > b { a } else { b };
        if c > m { c } else { m }
    }

    #[inline]
    fn h2(&self, cp: u32, ep: u32, sp: u32) -> i32 {
        let a = unsafe { i8at(&self.corner_slice_prun, cp as usize * 24 + sp as usize) } as i32;
        let b = unsafe { i8at(&self.edge_slice_prun, ep as usize * 24 + sp as usize) } as i32;
        if a > b { a } else { b }
    }
}

// ---------------------------------------------------------------------------
// Search: IDA* phase 1 + IDA* phase 2, budgeted by node count.
// Faithful port of solver.mjs (same order of operations, same node counts).
// ---------------------------------------------------------------------------
const MAX_D1: i32 = 14;
const MAX_LEN: i32 = 22;
const P2_NODE_CAP: u64 = 20000;

fn opposite_face(face: i32) -> i32 {
    (face + 3) % 6
}

pub struct Search<'a> {
    tables: &'a Tables,
    eff: [CubieMove; 18],
    nodes: u64,
    node_budget: u64,
    aborted: bool,
    best_moves: Vec<u8>,
    best_len: i32,
    total_nodes_spent: u64,
    order_shift1: usize,
    order_shift2: usize,
    order_mode: u32,
    p1_path: [u8; 16],
    p2_path: [u8; 24],
    p1_len: i32,
    p2_nodes: u64,
    order1_buf: [[u8; 18]; 16],
    childh1_buf: [[i8; 18]; 16],
    order_buf: [[u8; 10]; 24],
    childh_buf: [[i8; 10]; 24],
    work_cp: [[u8; 8]; 2],
    work_ep: [[u8; 12]; 2],
    work_side: usize,
    orig_cp: [u8; 8],
    orig_ep: [u8; 12],
    sandwich: bool,
    orig_co: [u8; 8],
    orig_eo: [u8; 12],
    // Sandwich working state (reused across triggers).
    sw_cp: [u8; 8],
    sw_co: [u8; 8],
    sw_ep: [u8; 12],
    sw_eo: [u8; 12],
    sw_path: [u8; 8],
    sw_p2_path: [u8; 24],
    sw_p2_nodes: u64,
    sw_inner_nodes: u64,
    sw_inner_cap: u64,
}

impl<'a> Search<'a> {
    fn new(tables: &'a Tables) -> Search<'a> {
        Search {
            tables,
            eff: build_eff(),
            nodes: 0,
            node_budget: 0,
            aborted: false,
            best_moves: Vec::new(),
            best_len: i32::MAX / 2,
            total_nodes_spent: 0,
            order_shift1: 0,
            order_shift2: 0,
            order_mode: 0,
            p1_path: [0; 16],
            p2_path: [0; 24],
            p1_len: 0,
            p2_nodes: 0,
            order1_buf: [[0; 18]; 16],
            childh1_buf: [[0; 18]; 16],
            order_buf: [[0; 10]; 24],
            childh_buf: [[0; 10]; 24],
            work_cp: [[0; 8]; 2],
            work_ep: [[0; 12]; 2],
            work_side: 0,
            orig_cp: [0; 8],
            orig_ep: [0; 12],
            sandwich: false,
            orig_co: [0; 8],
            orig_eo: [0; 12],
            sw_cp: [0; 8],
            sw_co: [0; 8],
            sw_ep: [0; 12],
            sw_eo: [0; 12],
            sw_path: [0; 8],
            sw_p2_path: [0; 24],
            sw_p2_nodes: 0,
            sw_inner_nodes: 0,
            sw_inner_cap: 0,
        }
    }

    fn apply_move_to_work(&mut self, m: usize) {
        let mv = self.eff[m];
        let src_cp = self.work_cp[self.work_side];
        let src_ep = self.work_ep[self.work_side];
        let dst = 1 - self.work_side;
        for to in 0..8 {
            self.work_cp[dst][to] = src_cp[mv.cp[to] as usize];
        }
        for to in 0..12 {
            self.work_ep[dst][to] = src_ep[mv.ep[to] as usize];
        }
        self.work_side = dst;
    }

    fn replay_path_to_work(&mut self, depth: usize) {
        self.work_cp[0] = self.orig_cp;
        self.work_ep[0] = self.orig_ep;
        self.work_side = 0;
        for i in 0..depth {
            let m = self.p1_path[i] as usize;
            self.apply_move_to_work(m);
        }
    }

    // Phase 2: one depth-limited DFS; returns true when it found (and recorded) a solution.
    fn dfs2(&mut self, depth: i32, cp: u32, ep: u32, sp: u32, limit: i32) -> bool {
        if self.aborted {
            return true;
        }
        self.nodes += 1;
        self.p2_nodes += 1;
        if self.nodes >= self.node_budget || self.p2_nodes >= P2_NODE_CAP {
            if self.nodes >= self.node_budget {
                self.aborted = true;
            }
            return false;
        }
        let h = self.tables.h2(cp, ep, sp);
        if h == 0 {
            let total = self.p1_len + depth;
            if total < self.best_len {
                self.best_len = total;
                self.best_moves.clear();
                for i in 0..self.p1_len as usize {
                    self.best_moves.push(self.p1_path[i]);
                }
                for i in 0..depth as usize {
                    self.best_moves.push(P2_MOVES[self.p2_path[i] as usize] as u8);
                }
            }
            return true;
        }
        if depth + h > limit {
            return false;
        }
        let prev_face: i32 = if depth > 0 { P2_FACE[self.p2_path[(depth - 1) as usize] as usize] as i32 } else { -1 };
        // Order admissible moves by child heuristic (cheapest first).
        let mut order = [0u8; 10];
        let mut child_h = [0i8; 10];
        let mut n_cand = 0usize;
        for ji in 0..10 {
            let j = (ji + self.order_shift2) % 10;
            let face = P2_FACE[j] as i32;
            if face == prev_face {
                continue;
            }
            if prev_face != -1 && face == opposite_face(prev_face) && prev_face < face {
                continue;
            }
            child_h[n_cand] = unsafe { self.tables.h2(
                u16at(&self.tables.corner_move, cp as usize * 10 + j) as u32,
                u16at(&self.tables.edge_move, ep as usize * 10 + j) as u32,
                u8at(&self.tables.slice_move2, sp as usize * 10 + j) as u32,
            ) } as i8;
            order[n_cand] = j as u8;
            n_cand += 1;
        }
        // Stable insertion sort by child_h.
        for i in 1..n_cand {
            let key = order[i];
            let kh = child_h[i];
            let mut k = i as i32 - 1;
            while k >= 0 && child_h[k as usize] > kh {
                order[(k + 1) as usize] = order[k as usize];
                child_h[(k + 1) as usize] = child_h[k as usize];
                k -= 1;
            }
            order[(k + 1) as usize] = key;
            child_h[(k + 1) as usize] = kh;
        }
        for oi in 0..n_cand {
            let j = order[oi] as usize;
            self.p2_path[depth as usize] = j as u8;
            if self.dfs2(
                depth + 1,
                unsafe { u16at(&self.tables.corner_move, cp as usize * 10 + j) } as u32,
                unsafe { u16at(&self.tables.edge_move, ep as usize * 10 + j) } as u32,
                unsafe { u8at(&self.tables.slice_move2, sp as usize * 10 + j) } as u32,
                limit,
            ) {
                return true;
            }
            if self.aborted {
                return true;
            }
        }
        false
    }

    fn solve_phase2(&mut self, cp: u32, ep: u32, sp: u32, limit: i32) -> bool {
        let h0 = self.tables.h2(cp, ep, sp);
        if h0 > limit {
            return false;
        }
        self.p2_nodes = 0;
        let mut lim = h0;
        while lim <= limit {
            if self.dfs2(0, cp, ep, sp, lim) {
                return true;
            }
            if self.aborted || self.p2_nodes >= P2_NODE_CAP {
                return false;
            }
            lim += 1;
        }
        false
    }

    // --- G1-Sandwich (v5) ---
    // Standalone phase 2: IDA* over phase-2 moves, returns the move list
    // (P2_MOVES values) or None. Mirrors dfs2/solve_phase2 but returns the
    // path instead of recording into best_moves, so the sandwich can build
    // M = P ++ invert(R) ++ invert(A) from it. Move order is the natural
    // one (no restart rotation), matching the JS sandwich experiment.
    fn dfs2_moves(&mut self, depth: i32, cp: u32, ep: u32, sp: u32, limit: i32) -> bool {
        if self.aborted {
            return true;
        }
        self.nodes += 1;
        self.sw_p2_nodes += 1;
        if self.nodes >= self.node_budget || self.sw_p2_nodes >= P2_NODE_CAP {
            if self.nodes >= self.node_budget {
                self.aborted = true;
            }
            return false;
        }
        let h = self.tables.h2(cp, ep, sp);
        if h == 0 {
            return true;
        }
        if depth + h > limit {
            return false;
        }
        let prev_face: i32 = if depth > 0 { P2_FACE[self.sw_p2_path[(depth - 1) as usize] as usize] as i32 } else { -1 };
        let mut order = [0u8; 10];
        let mut child_h = [0i8; 10];
        let mut n_cand = 0usize;
        for j in 0..10 {
            let face = P2_FACE[j] as i32;
            if face == prev_face {
                continue;
            }
            if prev_face != -1 && face == opposite_face(prev_face) && prev_face < face {
                continue;
            }
            child_h[n_cand] = unsafe { self.tables.h2(
                u16at(&self.tables.corner_move, cp as usize * 10 + j) as u32,
                u16at(&self.tables.edge_move, ep as usize * 10 + j) as u32,
                u8at(&self.tables.slice_move2, sp as usize * 10 + j) as u32,
            ) } as i8;
            order[n_cand] = j as u8;
            n_cand += 1;
        }
        for i in 1..n_cand {
            let key = order[i];
            let kh = child_h[i];
            let mut k = i as i32 - 1;
            while k >= 0 && child_h[k as usize] > kh {
                order[(k + 1) as usize] = order[k as usize];
                child_h[(k + 1) as usize] = child_h[k as usize];
                k -= 1;
            }
            order[(k + 1) as usize] = key;
            child_h[(k + 1) as usize] = kh;
        }
        for oi in 0..n_cand {
            let j = order[oi] as usize;
            self.sw_p2_path[depth as usize] = j as u8;
            if self.dfs2_moves(
                depth + 1,
                unsafe { u16at(&self.tables.corner_move, cp as usize * 10 + j) } as u32,
                unsafe { u16at(&self.tables.edge_move, ep as usize * 10 + j) } as u32,
                unsafe { u8at(&self.tables.slice_move2, sp as usize * 10 + j) } as u32,
                limit,
            ) {
                return true;
            }
            if self.aborted {
                return true;
            }
        }
        false
    }

    fn phase2_moves(&mut self, cp: u32, ep: u32, sp: u32, limit: i32) -> Option<Vec<u8>> {
        let h0 = self.tables.h2(cp, ep, sp);
        if h0 > limit {
            return None;
        }
        self.sw_p2_nodes = 0;
        let mut lim = h0;
        while lim <= limit {
            if self.dfs2_moves(0, cp, ep, sp, lim) {
                if self.aborted {
                    return None;
                }
                let mut out = Vec::new();
                for i in 0..lim as usize {
                    out.push(P2_MOVES[self.sw_p2_path[i] as usize] as u8);
                }
                return Some(out);
            }
            if self.aborted || self.sw_p2_nodes >= P2_NODE_CAP {
                return None;
            }
            lim += 1;
        }
        None
    }

    // Verify a full move list against the original cube. Every sandwich
    // candidate is checked before it is accepted.
    fn verify_moves(&self, moves: &[u8]) -> bool {
        let mut cp = self.orig_cp;
        let mut co = self.orig_co;
        let mut ep = self.orig_ep;
        let mut eo = self.orig_eo;
        for &m in moves {
            let mv = self.eff[m as usize];
            apply_move_full(&mut cp, &mut co, &mut ep, &mut eo, &mv);
        }
        cp == [0, 1, 2, 3, 4, 5, 6, 7]
            && co == [0; 8]
            && ep == [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
            && eo == [0; 12]
    }

    // Inner sandwich search: bounded phase-1 search on the inverse state
    // (self.sw_cp/co/ep/eo, tracked with (t, f, s)). On reaching G1, run
    // phase 2 and build M = P ++ invert(R) ++ invert(A).
    fn dfs_inv(&mut self, q: i32, t: u32, f: u32, s: u32, outer_depth: i32, tail: i32) {
        if self.aborted {
            return;
        }
        self.nodes += 1;
        self.sw_inner_nodes += 1;
        if self.nodes >= self.node_budget || self.sw_inner_nodes >= self.sw_inner_cap {
            if self.nodes >= self.node_budget {
                self.aborted = true;
            }
            return;
        }
        if t == 0 && f == 0 && s == 0 {
            let cp = perm_rank(&self.sw_cp);
            let mut ep8 = [0u8; 8];
            ep8.copy_from_slice(&self.sw_ep[0..8]);
            let ep = perm_rank(&ep8);
            let mut sp4 = [0u8; 4];
            for i in 0..4 {
                sp4[i] = self.sw_ep[8 + i] - 8;
            }
            let sp = perm_rank(&sp4);
            let room = std::cmp::min(self.best_len - 1, MAX_LEN) - (outer_depth + q);
            if room >= 0 {
                if let Some(r) = self.phase2_moves(cp, ep, sp, room) {
                    let mut m: Vec<u8> = Vec::new();
                    for i in 0..outer_depth as usize {
                        m.push(self.p1_path[i]);
                    }
                    for i in (0..r.len()).rev() {
                        m.push(invert_move(r[i] as usize) as u8);
                    }
                    for i in (0..q as usize).rev() {
                        m.push(invert_move(self.sw_path[i] as usize) as u8);
                    }
                    if (m.len() as i32) < self.best_len && self.verify_moves(&m) {
                        self.best_len = m.len() as i32;
                        self.best_moves = m;
                    }
                }
            }
            return;
        }
        if q >= tail {
            return;
        }
        let h = self.tables.h1(t, f, s);
        if q + h > tail {
            return;
        }
        if outer_depth + q + h >= self.best_len {
            return;
        }
        let prev_face: i32 = if q > 0 { (self.sw_path[(q - 1) as usize] / 3) as i32 } else { -1 };
        let mut order = [0u8; 18];
        let mut child_h = [0i8; 18];
        let mut n_cand = 0usize;
        for m in 0..18 {
            let face = (m / 3) as i32;
            if face == prev_face {
                continue;
            }
            if prev_face != -1 && face == opposite_face(prev_face) && prev_face < face {
                continue;
            }
            child_h[n_cand] = unsafe { self.tables.h1(
                u16at(&self.tables.twist_move, t as usize * 18 + m) as u32,
                u16at(&self.tables.flip_move, f as usize * 18 + m) as u32,
                u16at(&self.tables.slice_move, s as usize * 18 + m) as u32,
            ) } as i8;
            order[n_cand] = m as u8;
            n_cand += 1;
        }
        for i in 1..n_cand {
            let key = order[i];
            let kh = child_h[i];
            let mut k = i as i32 - 1;
            while k >= 0 && child_h[k as usize] > kh {
                order[(k + 1) as usize] = order[k as usize];
                child_h[(k + 1) as usize] = child_h[k as usize];
                k -= 1;
            }
            order[(k + 1) as usize] = key;
            child_h[(k + 1) as usize] = kh;
        }
        for oi in 0..n_cand {
            let m = order[oi] as usize;
            self.sw_path[q as usize] = m as u8;
            let mv = self.eff[m];
            apply_move_full(&mut self.sw_cp, &mut self.sw_co, &mut self.sw_ep, &mut self.sw_eo, &mv);
            self.dfs_inv(
                q + 1,
                unsafe { u16at(&self.tables.twist_move, t as usize * 18 + m) } as u32,
                unsafe { u16at(&self.tables.flip_move, f as usize * 18 + m) } as u32,
                unsafe { u16at(&self.tables.slice_move, s as usize * 18 + m) } as u32,
                outer_depth,
                tail,
            );
            let mv_inv = self.eff[invert_move(m)];
            apply_move_full(&mut self.sw_cp, &mut self.sw_co, &mut self.sw_ep, &mut self.sw_eo, &mv_inv);
            if self.aborted {
                return;
            }
        }
    }

    // Sandwich check at a phase-1 node: replay P from the original cube,
    // take the inverse, and if it is within TAIL of G1, run the bounded
    // inverse search. TAIL = 4, proxy threshold 5 (matches the JS
    // experiment, which found i006 19 -> 16 with these values).
    fn try_sandwich(&mut self, depth: i32) {
        let mut cp = self.orig_cp;
        let mut co = self.orig_co;
        let mut ep = self.orig_ep;
        let mut eo = self.orig_eo;
        for i in 0..depth as usize {
            let mv = self.eff[self.p1_path[i] as usize];
            apply_move_full(&mut cp, &mut co, &mut ep, &mut eo, &mv);
        }
        let (icp, ico, iep, ieo) = inverse_cube(&cp, &co, &ep, &eo);
        let it = twist_encode(&ico);
        let i_f = flip_encode(&ieo);
        let i_s = slice_encode(&iep);
        let hinv = self.tables.h1(it, i_f, i_s);
        if hinv > 4 || depth + hinv >= self.best_len {
            return;
        }
        self.sw_cp = icp;
        self.sw_co = ico;
        self.sw_ep = iep;
        self.sw_eo = ieo;
        self.sw_inner_nodes = 0;
        self.sw_inner_cap = 5000;
        self.dfs_inv(0, it, i_f, i_s, depth, 4);
    }


    fn dfs1<const SW: bool>(&mut self, depth: i32, t: u32, f: u32, s: u32, d1lim: i32, h_in: i32) {
        if self.aborted {
            return;
        }
        self.nodes += 1;
        if self.nodes >= self.node_budget {
            self.aborted = true;
            return;
        }
        if t == 0 && f == 0 && s == 0 {
            self.replay_path_to_work(depth as usize);
            let cp = perm_rank(&self.work_cp[self.work_side]);
            let mut ep8 = [0u8; 8];
            ep8.copy_from_slice(&self.work_ep[self.work_side][0..8]);
            let ep = perm_rank(&ep8);
            let mut sp4 = [0u8; 4];
            for i in 0..4 {
                sp4[i] = self.work_ep[self.work_side][8 + i] - 8;
            }
            let sp = perm_rank(&sp4);
            self.p1_len = depth;
            let room = std::cmp::min(self.best_len - 1, MAX_LEN) - depth;
            if room >= 0 {
                self.solve_phase2(cp, ep, sp, room);
            }
            return;
        }
        if depth >= d1lim {
            return;
        }
        let h = if h_in >= 0 { h_in } else { self.tables.h1(t, f, s) };
        if depth + h > d1lim {
            return;
        }
        // G1-Sandwich (v5): if the forward state is close to G1, the
        // inverse state may be within a short tail of G1 too; try it.
        // Proxy h <= 4 keeps the replay cost low (h <= 5 cost +7 s for no
        // gain: the wins need h1(y) <= 4, and h1(y) is within ~1 of h1(x)).
        // SW is a const generic, so when the sandwich is off this block
        // is compiled out entirely and the plain path runs at v4 speed.
        if SW && h <= 4 && depth + h < self.best_len {
            self.try_sandwich(depth);
            if self.aborted {
                return;
            }
        }
        let prev_face: i32 = if depth > 0 { (self.p1_path[(depth - 1) as usize] / 3) as i32 } else { -1 };
        let mut order = [0u8; 18];
        let mut child_h = [0i8; 18];
        let mut n_cand = 0usize;
        for mi in 0..18 {
            let m = (mi + self.order_shift1) % 18;
            let face = (m / 3) as i32;
            if face == prev_face {
                continue;
            }
            if prev_face != -1 && face == opposite_face(prev_face) && prev_face < face {
                continue;
            }
            if self.order_mode == 1 {
                // Cheap ordering: sliceTwist pair distance only (2 move
                // lookups + 1 pruning lookup instead of 3 + 3). Ordering
                // need not be admissible; node pruning still uses full h1.
                let ct = unsafe { u16at(&self.tables.twist_move, t as usize * 18 + m) };
                let cs = unsafe { u16at(&self.tables.slice_move, s as usize * 18 + m) };
                child_h[n_cand] = unsafe { i8at(&self.tables.slice_twist_prun, cs as usize * 2187 + ct as usize) };
            } else {
                child_h[n_cand] = unsafe { self.tables.h1(
                    u16at(&self.tables.twist_move, t as usize * 18 + m) as u32,
                    u16at(&self.tables.flip_move, f as usize * 18 + m) as u32,
                    u16at(&self.tables.slice_move, s as usize * 18 + m) as u32,
                ) } as i8;
            }
            order[n_cand] = m as u8;
            n_cand += 1;
        }
        // Stable counting sort by child_h (h1 values are 0..=9; 16 buckets
        // cover them with margin). Identical order to the stable insertion
        // sort it replaces, so search results are unchanged; fewer
        // instructions and no data-dependent branches per node.
        let mut cnt = [0usize; 16];
        for i in 0..n_cand {
            cnt[child_h[i] as usize] += 1;
        }
        let mut pos = [0usize; 16];
        let mut acc = 0usize;
        for b in 0..16 {
            pos[b] = acc;
            acc += cnt[b];
        }
        let mut sorder = [0u8; 18];
        let mut schild = [0i8; 18];
        for i in 0..n_cand {
            let b = child_h[i] as usize;
            let p = pos[b];
            sorder[p] = order[i];
            schild[p] = child_h[i];
            pos[b] = p + 1;
        }
        order = sorder;
        child_h = schild;
        for oi in 0..n_cand {
            let m = order[oi] as usize;
            self.p1_path[depth as usize] = m as u8;
            self.dfs1::<SW>(
                depth + 1,
                unsafe { u16at(&self.tables.twist_move, t as usize * 18 + m) } as u32,
                unsafe { u16at(&self.tables.flip_move, f as usize * 18 + m) } as u32,
                unsafe { u16at(&self.tables.slice_move, s as usize * 18 + m) } as u32,
                d1lim,
                child_h[oi] as i32,
            );
            if self.aborted {
                return;
            }
        }
    }

    fn solve_cube(&mut self, t0: u32, f0: u32, s0: u32, orig_cp: &[u8; 8], orig_ep: &[u8; 12], budget: u64, restarts: u32) -> (Vec<u8>, u64) {
        self.order_mode = unsafe { ORDER_MODE };
        self.best_moves.clear();
        self.best_len = i32::MAX / 2;
        self.total_nodes_spent = 0;
        self.orig_cp = *orig_cp;
        self.orig_ep = *orig_ep;
        // Sandwich needs the original cube's full state; co/eo are
        // determined by the phase-1 coordinates, so decode them here
        // (no ABI change). Only when the sandwich is on, so the plain
        // path pays nothing.
        self.sandwich = unsafe { SANDWICH_MODE } != 0;
        if self.sandwich {
            twist_decode(t0, &mut self.orig_co);
            flip_decode(f0, &mut self.orig_eo);
        }
        let h0 = self.tables.h1(t0, f0, s0);
        let per_restart = budget / restarts as u64;
        for r in 0..restarts {
            self.order_shift1 = (r as usize * 7) % 18;
            self.order_shift2 = (r as usize * 3) % 10;
            self.nodes = 0;
            self.node_budget = per_restart;
            self.aborted = false;
            // v13 dual mode: IDA* iterates d1lim up to MAX_D1; 1-pass
            // runs only a cheap prefix (d1lim <= 12, ~7.5M nodes, to
            // establish an incumbent) and then ONE deep pass to MAX_D1
            // with the remaining budget. The phase-1 tree is never pruned
            // by best_len, so the deep pass visits the depth-14 nodes
            // IDA* starves on (see STATUS.md v13) — it found i008 FB 17
            // at 105M where IDA* needs 235-250M.
            let onepass = unsafe { ONEPASS_MODE } != 0;
            let top = if onepass { 12 } else { MAX_D1 };
            let mut d1lim = h0;
            while d1lim <= top {
                if self.aborted {
                    break;
                }
                self.p1_len = 0;
                // Dispatch once per depth limit: the plain path runs the
                // SW=false specialization with the sandwich compiled out.
                if self.sandwich {
                    self.dfs1::<true>(0, t0, f0, s0, d1lim, -1);
                } else {
                    self.dfs1::<false>(0, t0, f0, s0, d1lim, -1);
                }
                if !self.best_moves.is_empty() && d1lim + 1 >= self.best_len {
                    break;
                }
                d1lim += 1;
            }
            if onepass && !self.aborted {
                self.p1_len = 0;
                if self.sandwich {
                    self.dfs1::<true>(0, t0, f0, s0, MAX_D1, -1);
                } else {
                    self.dfs1::<false>(0, t0, f0, s0, MAX_D1, -1);
                }
            }
            self.total_nodes_spent += self.nodes;
        }
        (std::mem::take(&mut self.best_moves), self.total_nodes_spent)
    }
}

// ---------------------------------------------------------------------------
// C ABI for Node
// ---------------------------------------------------------------------------
static TABLES: OnceLock<Tables> = OnceLock::new();
static mut ORDER_MODE: u32 = 0; // 0 = full-h1 ordering, 1 = sliceTwist-only ordering (cheaper)
static mut SANDWICH_MODE: u32 = 0; // 0 = plain two-phase, 1 = G1-sandwich enabled (v5)
static mut ONEPASS_MODE: u32 = 0; // v13: 0 = IDA* phase-1 loop, 1 = 1-pass deep DFS (prefix to 12, then one pass to MAX_D1)
static mut OUT_BUF: [u8; 32] = [0; 32];
static mut OUT_LEN: u32 = 0;

#[no_mangle]
pub extern "C" fn init_tables() {
    let _ = TABLES.set(Tables::build());
}

#[no_mangle]
pub extern "C" fn set_order_mode(m: u32) {
    unsafe { ORDER_MODE = m; }
}

#[no_mangle]
pub extern "C" fn set_sandwich(m: u32) {
    unsafe { SANDWICH_MODE = m; }
}

#[no_mangle]
pub extern "C" fn set_onepass(m: u32) {
    unsafe { ONEPASS_MODE = m; }
}

/// Scratch buffer for cp/ep inputs (8 + 12 bytes), owned by the module so
/// it can never overlap the caller's data or the tables.
static mut SCRATCH: [u8; 64] = [0; 64];

#[no_mangle]
pub extern "C" fn scratch_ptr() -> *mut u8 {
    unsafe { SCRATCH.as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn out_ptr() -> *mut u8 {
    unsafe { OUT_BUF.as_mut_ptr() }
}

#[no_mangle]
pub extern "C" fn out_len() -> u32 {
    unsafe { OUT_LEN }
}

/// Solve one cube. t0/f0/s0 are the phase-1 coordinates; cp/ep point at the
/// original cube's 8 corner / 12 edge permutation bytes. Returns nodes spent
/// (as f64, exact); the solution moves are written to out_ptr()/out_len().
#[no_mangle]
pub extern "C" fn solve(
    t0: u32,
    f0: u32,
    s0: u32,
    cp_ptr: *const u8,
    ep_ptr: *const u8,
    budget: f64,
    restarts: u32,
) -> f64 {
    let tables = TABLES.get().expect("init_tables not called");
    let mut orig_cp = [0u8; 8];
    let mut orig_ep = [0u8; 12];
    unsafe {
        std::ptr::copy_nonoverlapping(cp_ptr, orig_cp.as_mut_ptr(), 8);
        std::ptr::copy_nonoverlapping(ep_ptr, orig_ep.as_mut_ptr(), 12);
    }
    let mut search = Search::new(tables);
    let (moves, nodes) = search.solve_cube(t0, f0, s0, &orig_cp, &orig_ep, budget as u64, restarts);
    unsafe {
        OUT_LEN = moves.len() as u32;
        OUT_BUF[..moves.len()].copy_from_slice(&moves);
    }
    nodes as f64
}
