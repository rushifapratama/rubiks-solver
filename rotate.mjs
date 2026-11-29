// Rotation / NISS utilities for the Rubik's solver experiments.
// A whole-cube rotation is implemented on the facelet string as:
//   newS[ indexOf(rho(p)) ] = psi( oldS[ indexOf(p) ] )
// where rho is a 3D rotation of facelet positions and psi renames colours
// by the same rotation (this restores the centre convention, i.e. it is
// the rotation as an automorphism of the cube group, conjugation by rho).
// A solution for the rotated cube maps back by applying psi^{-1} to faces.
// NISS: solve the inverse cube; the inverse of that solution solves the
// original cube.

import { Cube } from './cube.mjs';

export const FACES = 'URFDLB';

// --- facelet 3D coordinates (x:+R, y:+U, z:+F), derived from cube.mjs net ---
// A facelet is (cubie position p, outward normal n); two facelets of one
// cubie share p but differ in n, so both are needed to identify a facelet.
function idxToXYZ(i) {
  const face = (i / 9) | 0;
  const r = (((i % 9) / 3) | 0);
  const c = i % 3;
  switch (face) {
    case 0: return [c - 1, 1, r - 1, 0, 1, 0];       // U: row0=B, col0=L
    case 1: return [1, 1 - r, 1 - c, 1, 0, 0];       // R: row0=U, col0=F
    case 2: return [c - 1, 1 - r, 1, 0, 0, 1];      // F: row0=U, col0=L
    case 3: return [c - 1, -1, 1 - r, 0, -1, 0];     // D: row0=F, col0=L
    case 4: return [-1, 1 - r, c - 1, -1, 0, 0];     // L: row0=U, col0=B
    case 5: return [1 - c, 1 - r, -1, 0, 0, -1];     // B: row0=U, col0=R
  }
}
function xyzToIdx(x, y, z, nx, ny, nz) {
  if (ny === 1) return 0 * 9 + (z + 1) * 3 + (x + 1);
  if (ny === -1) return 3 * 9 + (1 - z) * 3 + (x + 1);
  if (nx === 1) return 1 * 9 + (1 - y) * 3 + (1 - z);
  if (nx === -1) return 4 * 9 + (1 - y) * 3 + (z + 1);
  if (nz === 1) return 2 * 9 + (1 - y) * 3 + (x + 1);
  return 5 * 9 + (1 - y) * 3 + (1 - x);
}

// direction -> face index
const DIR_FACE = { '1,0,0': 1, '-1,0,0': 4, '0,1,0': 0, '0,-1,0': 3, '0,0,1': 2, '0,0,-1': 5 };

// rho: (x,y,z) -> (x',y',z'). psi: colour letter -> colour letter.
function makeRotation(rho) {
  const posMap = new Array(54); // old idx -> new idx
  for (let i = 0; i < 54; i++) {
    const [x, y, z, nx, ny, nz] = idxToXYZ(i);
    const [px, py, pz] = rho(x, y, z);
    const [qx, qy, qz] = rho(nx, ny, nz);
    posMap[i] = xyzToIdx(px, py, pz, qx, qy, qz);
  }
  // psi: face direction d -> rho(d); colour letter = face name of that direction
  const psi = {};
  for (const [key, fi] of Object.entries(DIR_FACE)) {
    const [x, y, z] = key.split(',').map(Number);
    const [nx, ny, nz] = rho(x, y, z);
    psi[FACES[fi]] = FACES[DIR_FACE[[nx, ny, nz].join(',')]];
  }
  const psiInv = {};
  for (const [a, b] of Object.entries(psi)) psiInv[b] = a;
  return { posMap, psi, psiInv };
}

// rho_RL: old R(+x) -> new U(+y); rotation about the F/B axis: (x,y,z)->(-y,x,z)
export const ROT_RL = makeRotation((x, y, z) => [-y, x, z]);
// rho_FB: old F(+z) -> new U(+y); rotation about the R/L axis: (x,y,z)->(x,z,-y)
export const ROT_FB = makeRotation((x, y, z) => [x, z, -y]);
export const ROT_UD = makeRotation((x, y, z) => [x, y, z]);

export const AXES = [
  { name: 'UD', rot: ROT_UD },
  { name: 'RL', rot: ROT_RL },
  { name: 'FB', rot: ROT_FB },
];

// Rotate a facelet string; returns a parseable facelet string.
export function rotateFacelets(s, rot) {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[rot.posMap[i]] = rot.psi[s[i]];
  return out.join('');
}

// Rotate a Cube object (via its facelets).
export function rotateCube(cube, rot) {
  const s = rotateFacelets(cube.toFacelets(), rot);
  const c = Cube.fromFacelets(s);
  if (c === null) throw new Error('rotated facelets do not parse: ' + s);
  return c;
}

// Map a solution (move numbers) from the rotated frame back to the original.
export function mapMovesBack(moves, rot) {
  return moves.map((m) => {
    const face = (m / 3) | 0;
    const newFace = FACES.indexOf(rot.psiInv[FACES[face]]);
    return newFace * 3 + (m % 3);
  });
}

// Inverse cube: C^{-1}. cp'[cp[i]]=i, co'[cp[i]]=(-co[i]) mod 3; same for edges (eo self-inverse).
export function inverseCube(cube) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[cube.cp[i]] = i;
    co[cube.cp[i]] = (3 - cube.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[cube.ep[i]] = i;
    eo[cube.ep[i]] = cube.eo[i];
  }
  return new Cube({ cp, co, ep, eo });
}

// Inverse of a move list: reverse order, invert each move (power 0<->2, 1 stays).
export function invertMoves(moves) {
  const out = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i];
    const p = m % 3;
    out.push(((m / 3) | 0) * 3 + (p === 1 ? 1 : 2 - p));
  }
  return out;
}
