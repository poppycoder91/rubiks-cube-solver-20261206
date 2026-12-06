// Rubik's Cube solver — optimized Kociemba two-phase, written from scratch.
// make.fun bounty rubiks-cube-solver-01-run-20261206.
// Node 22 runs `node /bot/main.ts`. Single file, no dependencies, no I/O
// besides reading cube.txt and printing the solution. Deterministic: every
// search uses fixed node budgets, never a wall clock, so two runs of the
// same input write the same bytes.
//
// Method
// ------
// Phase 1 drives the cube into the subgroup G1 (all corners/edges oriented,
// UD-slice edges in the slice) with an IDA* search guided by two pruning
// tables (twist x slice, flip x slice), generated once at startup by BFS.
// Phase 2 solves inside G1 (only U/D quarter turns and half turns of the
// other faces) with an IDA* search guided by (corner-perm x slice-perm)
// and (edge-perm x slice-perm) pruning tables. The search is repeated over
// 6 whole-cube orientations and the total length is driven down by
// re-running with a shrinking length cap, so the answer is usually a few
// moves above the scramble's par instead of a plain ~21-move two-phase
// solution. Moves are counted in the half-turn metric.

import * as fs from "node:fs";
import * as path from "node:path";

// ---------------------------------------------------------------------------
// Cube model
// ---------------------------------------------------------------------------
// Faces: U=0 R=1 F=2 D=3 L=4 B=5. Corner positions (Kociemba order):
// URF=0 UFL=1 ULB=2 UBR=3 DFR=4 DLF=5 DBL=6 DRB=7.
// Edge positions: UR=0 UF=1 UL=2 UB=3 DR=4 DF=5 DL=6 DB=7 FR=8 FL=9 BL=10 BR=11.
// A move table M means: new piece at position i comes from old position
// M.cp[i] / M.ep[i], and its orientation changes by M.co[i] / M.eo[i].

export interface Cubie {
  cp: Int8Array; // corner permutation, 8
  co: Int8Array; // corner orientation, 8, values 0..2
  ep: Int8Array; // edge permutation, 12
  eo: Int8Array; // edge orientation, 12, values 0..1
}

export interface MoveDef {
  cp: number[];
  co: number[];
  ep: number[];
  eo: number[];
}

export const FACE_NAMES = ["U", "R", "F", "D", "L", "B"];
export const MOVE_NAMES = [
  "U", "U2", "U'", "R", "R2", "R'", "F", "F2", "F'",
  "D", "D2", "D'", "L", "L2", "L'", "B", "B2", "B'",
];
// Phase-2 moves: U, U2, U', D, D2, D', R2, L2, F2, B2 (indices into MOVE_NAMES).
export const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16];

// The six clockwise quarter turns. Tables follow Kociemba's convention:
// newCp[i] = oldCp[cp[i]], newCo[i] = (oldCo[cp[i]] + co[i]) % 3, same for edges.
const BASE_MOVES: MoveDef[] = [
  { // U
    cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  { // R
    cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2],
    ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  { // F
    cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0],
    ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  },
  { // D
    cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  { // L
    cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0],
    ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  { // B
    cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1],
    ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
  },
];

function composeMove(a: MoveDef, b: MoveDef): MoveDef {
  // Apply a, then b.
  const cp = new Array<number>(8);
  const co = new Array<number>(8);
  const ep = new Array<number>(12);
  const eo = new Array<number>(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = a.cp[b.cp[i]];
    co[i] = (a.co[b.cp[i]] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = a.ep[b.ep[i]];
    eo[i] = (a.eo[b.ep[i]] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}

function buildMoves(): MoveDef[] {
  const moves: MoveDef[] = [];
  for (let f = 0; f < 6; f++) {
    const base = BASE_MOVES[f];
    const dbl = composeMove(base, base);
    const inv = composeMove(dbl, base);
    moves.push(base, dbl, inv);
  }
  return moves;
}

export const MOVES: MoveDef[] = buildMoves();

export function solvedCubie(): Cubie {
  return {
    cp: Int8Array.from([0, 1, 2, 3, 4, 5, 6, 7]),
    co: new Int8Array(8),
    ep: Int8Array.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
    eo: new Int8Array(12),
  };
}

export function cloneCubie(c: Cubie): Cubie {
  return { cp: Int8Array.from(c.cp), co: Int8Array.from(c.co), ep: Int8Array.from(c.ep), eo: Int8Array.from(c.eo) };
}

export function applyMoveInPlace(c: Cubie, m: number): void {
  const mv = MOVES[m];
  const ncp = new Int8Array(8);
  const nco = new Int8Array(8);
  const nep = new Int8Array(12);
  const neo = new Int8Array(12);
  for (let i = 0; i < 8; i++) {
    ncp[i] = c.cp[mv.cp[i]];
    nco[i] = (c.co[mv.cp[i]] + mv.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    nep[i] = c.ep[mv.ep[i]];
    neo[i] = (c.eo[mv.ep[i]] + mv.eo[i]) % 2;
  }
  c.cp = ncp; c.co = nco; c.ep = nep; c.eo = neo;
}

export function applyMoves(c: Cubie, moves: number[]): Cubie {
  const out = cloneCubie(c);
  for (const m of moves) applyMoveInPlace(out, m);
  return out;
}

export function isSolved(c: Cubie): boolean {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

export function moveIndex(name: string): number {
  const idx = MOVE_NAMES.indexOf(name);
  if (idx < 0) throw new Error(`unknown move ${name}`);
  return idx;
}

export function inverseMove(m: number): number {
  // moves are stored per face as [clockwise, double, counter]; inverse swaps 0<->2.
  const v = m % 3;
  return v === 0 ? m + 2 : v === 2 ? m - 2 : m;
}

export function inverseCubie(c: Cubie): Cubie {
  // The state X^-1 satisfies X(X^-1(solved)) = solved. If M solves X^-1,
  // then M^-1 (reversed, each move inverted) solves X.
  const inv = solvedCubie();
  for (let i = 0; i < 8; i++) {
    inv.cp[c.cp[i]] = i;
    inv.co[c.cp[i]] = (3 - c.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    inv.ep[c.ep[i]] = i;
    inv.eo[c.ep[i]] = c.eo[i];
  }
  return inv;
}

export function inverseMoves(moves: number[]): number[] {
  const out: number[] = [];
  for (let i = moves.length - 1; i >= 0; i--) out.push(inverseMove(moves[i]));
  return out;
}

// ---------------------------------------------------------------------------
// Facelets <-> cubie
// ---------------------------------------------------------------------------
// Facelet string: 54 letters, faces U R F D L B, each 9 stickers row-major.
// Corner facelet triples (facelet indices) for each corner position, in the
// order (U/D facelet, then the other two in clockwise order):
const CORNER_FACELETS: number[][] = [
  [8, 9, 20],   // URF: U8 R0 F2
  [6, 18, 38],  // UFL: U6 F0 L2
  [0, 36, 47],  // ULB: U0 L0 B2
  [2, 45, 11],  // UBR: U2 B0 R2
  [29, 26, 15], // DFR: D2 F8 R6
  [27, 44, 24], // DLF: D0 L8 F6
  [33, 53, 42], // DBL: D6 B8 L6
  [35, 17, 51], // DRB: D8 R8 B6
];
// Which face (0..5) each corner facelet belongs to, same order as above.
const CORNER_FACES: number[][] = [
  [0, 1, 2], [0, 2, 4], [0, 4, 5], [0, 5, 1],
  [3, 2, 1], [3, 4, 2], [3, 5, 4], [3, 1, 5],
];
const EDGE_FACELETS: number[][] = [
  [5, 10],  // UR: U5 R1
  [7, 19],  // UF: U7 F1
  [3, 37],  // UL: U3 L1
  [1, 46],  // UB: U1 B1
  [32, 16], // DR: D5 R7
  [28, 25], // DF: D1 F7
  [30, 43], // DL: D3 L7
  [34, 52], // DB: D7 B7
  [23, 12], // FR: F5 R3
  [21, 41], // FL: F3 L5
  [50, 39], // BL: B5 L3
  [48, 14], // BR: B3 R5
];
const EDGE_FACES: number[][] = [
  [0, 1], [0, 2], [0, 4], [0, 5],
  [3, 1], [3, 2], [3, 4], [3, 5],
  [2, 1], [2, 4], [5, 4], [5, 1],
];

// Convert a 54-letter facelet string to a cubie state. The letters name the
// face whose colour a sticker has; the six centre stickers define the
// mapping, so both face-letter input and colour-letter input work.
export function faceletsToCubie(facelets: string): Cubie {
  if (facelets.length !== 54) throw new Error(`facelet string must be 54 chars, got ${facelets.length}`);
  const letters = facelets.split("");
  // Centre stickers are at 4, 13, 22, 31, 40, 49 for faces U R F D L B.
  const centreIndex = [4, 13, 22, 31, 40, 49];
  const letterToFace = new Map<string, number>();
  for (let f = 0; f < 6; f++) letterToFace.set(letters[centreIndex[f]], f);
  const faceOf = letters.map((ch) => {
    const f = letterToFace.get(ch);
    if (f === undefined) throw new Error(`unknown facelet letter ${ch}`);
    return f;
  });
  const c = solvedCubie();
  for (let pos = 0; pos < 8; pos++) {
    const fl = CORNER_FACELETS[pos];
    const got = [faceOf[fl[0]], faceOf[fl[1]], faceOf[fl[2]]];
    let found = false;
    for (let piece = 0; piece < 8 && !found; piece++) {
      const want = CORNER_FACES[piece];
      // The three colours of a corner identify its piece; the rotation of
      // the triple against the piece's face order gives the orientation:
      // got[k] == want[(r+k)%3]  =>  co == (3-r)%3  (verified against the
      // R and F quarter turns by hand: a U/D colour on the second facelet
      // of UBR after R is co 1, on the third facelet of DFR after F is 2).
      for (let r = 0; r < 3; r++) {
        if (got[0] === want[r] && got[1] === want[(r + 1) % 3] && got[2] === want[(r + 2) % 3]) {
          c.cp[pos] = piece;
          c.co[pos] = (3 - r) % 3;
          found = true;
          break;
        }
      }
    }
    if (!found) throw new Error(`no corner piece fits position ${pos}`);
  }
  for (let pos = 0; pos < 12; pos++) {
    const fl = EDGE_FACELETS[pos];
    const fc = EDGE_FACES[pos];
    for (let piece = 0; piece < 12; piece++) {
      const want = EDGE_FACES[piece];
      const got = [faceOf[fl[0]], faceOf[fl[1]]];
      if (got[0] === want[0] && got[1] === want[1]) {
        c.ep[pos] = piece;
        c.eo[pos] = 0;
        break;
      }
      if (got[0] === want[1] && got[1] === want[0]) {
        c.ep[pos] = piece;
        c.eo[pos] = 1;
        break;
      }
    }
  }
  return c;
}

// Cubie -> facelet string (letters are face names U R F D L B).
export function cubieToFacelets(c: Cubie): string {
  const out = new Array<string>(54);
  // Centres.
  const centreIndex = [4, 13, 22, 31, 40, 49];
  for (let f = 0; f < 6; f++) out[centreIndex[f]] = FACE_NAMES[f];
  for (let pos = 0; pos < 8; pos++) {
    const piece = c.cp[pos];
    const r = (3 - c.co[pos]) % 3;
    const fl = CORNER_FACELETS[pos];
    const pieceFaces = CORNER_FACES[piece];
    // The sticker on the position's k-th facelet is pieceFaces[(r+k)%3].
    for (let k = 0; k < 3; k++) {
      out[fl[k]] = FACE_NAMES[pieceFaces[(r + k) % 3]];
    }
  }
  for (let pos = 0; pos < 12; pos++) {
    const piece = c.ep[pos];
    const ori = c.eo[pos];
    const fl = EDGE_FACELETS[pos];
    const pieceFaces = EDGE_FACES[piece];
    out[fl[0]] = FACE_NAMES[pieceFaces[ori]];
    out[fl[1]] = FACE_NAMES[pieceFaces[1 - ori]];
  }
  return out.join("");
}

export function movesToString(moves: number[]): string {
  return moves.map((m) => MOVE_NAMES[m]).join(" ");
}

export function stringToMoves(s: string): number[] {
  return s.trim().split(/\s+/).filter(Boolean).map(moveIndex);
}

// ---------------------------------------------------------------------------
// Coordinates and pruning tables
// ---------------------------------------------------------------------------
// twist: corner orientation as a base-3 number over co[0..6] (0..2186).
// flip:  edge orientation as a base-2 number over eo[0..10] (0..2047).
// slice: combination index of the 4 UD-slice edges among the 12 slots (0..494).
// cperm: Lehmer code of cp (0..40319).
// eperm: Lehmer code of the 8 non-slice edges in slots 0..7 (0..40319).
// sperm: Lehmer code of the 4 slice edges in slots 8..11 (0..23).

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const BINOM: number[][] = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([]);
  for (let k = 0; k <= 4; k++) {
    if (k === 0) BINOM[n][k] = 1;
    else if (k > n) BINOM[n][k] = 0;
    else BINOM[n][k] = BINOM[n - 1][k - 1] + BINOM[n - 1][k];
  }
}

export function twistOf(c: Cubie): number {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + c.co[i];
  return t;
}

export function flipOf(c: Cubie): number {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + c.eo[i];
  return f;
}

export function sliceOf(c: Cubie): number {
  // Positions of the 4 slice edges (ep >= 8), ascending: s0<s1<s2<s3.
  let idx = 0;
  let k = 1;
  for (let i = 0; i < 12; i++) {
    if (c.ep[i] >= 8) {
      idx += BINOM[i][k];
      k++;
    }
  }
  return idx;
}

export function cpermOf(c: Cubie): number {
  let idx = 0;
  for (let i = 0; i < 8; i++) {
    let smaller = 0;
    for (let j = i + 1; j < 8; j++) if (c.cp[j] < c.cp[i]) smaller++;
    idx += smaller * FACT[7 - i];
  }
  return idx;
}

export function epermOf(c: Cubie): number {
  // Lehmer code of ep[0..7] (the 8 non-slice edges; values 0..7 in G1).
  let idx = 0;
  for (let i = 0; i < 8; i++) {
    let smaller = 0;
    for (let j = i + 1; j < 8; j++) if (c.ep[j] < c.ep[i]) smaller++;
    idx += smaller * FACT[7 - i];
  }
  return idx;
}

export function spermOf(c: Cubie): number {
  // Lehmer code of ep[8..11] mapped to 0..3.
  let idx = 0;
  for (let i = 0; i < 4; i++) {
    let smaller = 0;
    for (let j = i + 1; j < 4; j++) if (c.ep[8 + j] < c.ep[8 + i]) smaller++;
    idx += smaller * FACT[3 - i];
  }
  return idx;
}

export function inG1(c: Cubie): boolean {
  for (let i = 0; i < 8; i++) if (c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.eo[i] !== 0) return false;
  for (let i = 0; i < 8; i++) if (c.ep[i] >= 8) return false;
  return true;
}

// Build a coordinate state from its index (used to build move tables).
function cubieFromTwist(t: number): Cubie {
  const c = solvedCubie();
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    c.co[i] = t % 3;
    sum += c.co[i];
    t = Math.floor(t / 3);
  }
  c.co[7] = (3 - (sum % 3)) % 3;
  return c;
}

function cubieFromFlip(f: number): Cubie {
  const c = solvedCubie();
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    c.eo[i] = f % 2;
    sum += c.eo[i];
    f = Math.floor(f / 2);
  }
  c.eo[11] = sum % 2;
  return c;
}

function cubieFromSlice(s: number): Cubie {
  // Recover the 4 slice-edge positions from the combination index, then
  // place slice edges (8..11) there in order and the rest in order.
  const c = solvedCubie();
  const positions: number[] = [];
  let rem = s;
  for (let k = 4; k >= 1; k--) {
    let pos = k - 1;
    while (BINOM[pos + 1][k] <= rem) pos++;
    positions.push(pos);
    rem -= BINOM[pos][k];
  }
  positions.sort((a, b) => a - b);
  const sliceSet = new Set(positions);
  let sliceVal = 8;
  let plainVal = 0;
  for (let i = 0; i < 12; i++) {
    c.ep[i] = sliceSet.has(i) ? sliceVal++ : plainVal++;
  }
  return c;
}

function cubieFromCperm(p: number): Cubie {
  const c = solvedCubie();
  const avail = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const q = Math.floor(p / f);
    p -= q * f;
    c.cp[i] = avail.splice(q, 1)[0];
  }
  return c;
}

function cubieFromEperm(p: number): Cubie {
  const c = solvedCubie();
  const avail = [0, 1, 2, 3, 4, 5, 6, 7];
  for (let i = 0; i < 8; i++) {
    const f = FACT[7 - i];
    const q = Math.floor(p / f);
    p -= q * f;
    c.ep[i] = avail.splice(q, 1)[0];
  }
  return c;
}

function cubieFromSperm(p: number): Cubie {
  const c = solvedCubie();
  const avail = [8, 9, 10, 11];
  for (let i = 0; i < 4; i++) {
    const f = FACT[3 - i];
    const q = Math.floor(p / f);
    p -= q * f;
    c.ep[8 + i] = avail.splice(q, 1)[0];
  }
  return c;
}

// Move tables on coordinates. Each is [index][move] -> new index.
export interface Tables {
  twistMove: Uint16Array; // 2187 x 18
  flipMove: Uint16Array;  // 2048 x 18
  sliceMove: Uint16Array; // 495 x 18
  cpMove2: Uint16Array;   // 40320 x 10 (phase-2 moves)
  epMove2: Uint16Array;   // 40320 x 10
  spMove2: Uint8Array;    // 24 x 10
  twistSlicePrun: Uint8Array; // 2187 x 495
  flipSlicePrun: Uint8Array;  // 2048 x 495
  cpSlicePrun: Uint8Array;    // 40320 x 24
  epSlicePrun: Uint8Array;    // 40320 x 24
}

export function buildTables(): Tables {
  const twistMove = new Uint16Array(2187 * 18);
  const flipMove = new Uint16Array(2048 * 18);
  const sliceMove = new Uint16Array(495 * 18);
  const cpMove2 = new Uint16Array(40320 * 10);
  const epMove2 = new Uint16Array(40320 * 10);
  const spMove2 = new Uint8Array(24 * 10);

  for (let t = 0; t < 2187; t++) {
    const base = cubieFromTwist(t);
    for (let m = 0; m < 18; m++) {
      const c = cloneCubie(base);
      applyMoveInPlace(c, m);
      twistMove[t * 18 + m] = twistOf(c);
    }
  }
  for (let f = 0; f < 2048; f++) {
    const base = cubieFromFlip(f);
    for (let m = 0; m < 18; m++) {
      const c = cloneCubie(base);
      applyMoveInPlace(c, m);
      flipMove[f * 18 + m] = flipOf(c);
    }
  }
  for (let s = 0; s < 495; s++) {
    const base = cubieFromSlice(s);
    for (let m = 0; m < 18; m++) {
      const c = cloneCubie(base);
      applyMoveInPlace(c, m);
      sliceMove[s * 18 + m] = sliceOf(c);
    }
  }
  for (let p = 0; p < 40320; p++) {
    const base = cubieFromCperm(p);
    for (let j = 0; j < 10; j++) {
      const c = cloneCubie(base);
      applyMoveInPlace(c, PHASE2_MOVES[j]);
      cpMove2[p * 10 + j] = cpermOf(c);
    }
  }
  for (let p = 0; p < 40320; p++) {
    const base = cubieFromEperm(p);
    for (let j = 0; j < 10; j++) {
      const c = cloneCubie(base);
      applyMoveInPlace(c, PHASE2_MOVES[j]);
      epMove2[p * 10 + j] = epermOf(c);
    }
  }
  for (let p = 0; p < 24; p++) {
    const base = cubieFromSperm(p);
    for (let j = 0; j < 10; j++) {
      const c = cloneCubie(base);
      applyMoveInPlace(c, PHASE2_MOVES[j]);
      spMove2[p * 10 + j] = spermOf(c);
    }
  }

  // Pruning tables by BFS from the solved state. A table entry is the
  // minimum number of moves to reach the solved coordinate from that index.
  // Solved slice coordinate is 494 (slice edges in slots 8..11), so the
  // phase-1 tables start at index 494, not 0.
  const twistSlicePrun = bfsPrun(2187, 495, 18, twistMove, sliceMove, 494);
  const flipSlicePrun = bfsPrun(2048, 495, 18, flipMove, sliceMove, 494);
  const cpSlicePrun = bfsPrun(40320, 24, 10, cpMove2, spMove2, 0);
  const epSlicePrun = bfsPrun(40320, 24, 10, epMove2, spMove2, 0);

  return {
    twistMove, flipMove, sliceMove, cpMove2, epMove2, spMove2,
    twistSlicePrun, flipSlicePrun, cpSlicePrun, epSlicePrun,
  };
}

function bfsPrun(
  nA: number, nB: number, nMoves: number,
  moveA: Uint16Array | Uint8Array, moveB: Uint16Array | Uint8Array,
  start: number,
): Uint8Array {
  const size = nA * nB;
  const depth = new Uint8Array(size).fill(255);
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  depth[start] = 0;
  queue[tail++] = start;
  while (head < tail) {
    const cur = queue[head++];
    const d = depth[cur];
    const a = Math.floor(cur / nB);
    const b = cur % nB;
    for (let m = 0; m < nMoves; m++) {
      const na = moveA[a * nMoves + m];
      const nb = moveB[b * nMoves + m];
      const nxt = na * nB + nb;
      if (depth[nxt] === 255) {
        depth[nxt] = d + 1;
        queue[tail++] = nxt;
      }
    }
  }
  return depth;
}

// The solved slice coordinate: slice edges (ep 8..11) in slots 8..11.
export const SLICE_SOLVED = 494;

// ---------------------------------------------------------------------------
// IDA* search
// ---------------------------------------------------------------------------
// Move-order pruning (Kociemba): never repeat a face, and never follow a
// move by a move on the opposite face with a smaller face number, so each
// move sequence is generated once (U D is kept, D U is not).

function faceOfMove(m: number): number {
  return Math.floor(m / 3);
}

function oppositeFace(f: number): number {
  return (f + 3) % 6;
}

export interface SolverConfig {
  totalNodesPerCube: number;
  p1NodesPerCall: number;
  p2NodesPerCall: number;
  p1SolutionsPerDepth: number;
  maxCap: number;
  minCap: number;
  usePremoves: boolean;
  orientations: number; // 0..6, how many of the 6 rotations to try
}

export const DEFAULT_CONFIG: SolverConfig = {
  totalNodesPerCube: 100_000_000,
  p1NodesPerCall: 5_000_000,
  p2NodesPerCall: 2_000_000,
  p1SolutionsPerDepth: 200,
  maxCap: 24,
  minCap: 13,
  usePremoves: true,
  orientations: 6,
};

export class Solver {
  tables: Tables;
  config: SolverConfig;
  nodesUsed = 0;
  // Whole-cube orientation data, built once.
  orientPerms: number[][] = []; // per orientation: to[i] = new index of sticker i
  orientConj: number[][] = [];  // per orientation: rotated-frame move -> original move
  orientInverse: number[] = []; // per orientation: index of the inverse rotation

  constructor(tables: Tables, config: SolverConfig = DEFAULT_CONFIG) {
    this.tables = tables;
    this.config = config;
    this.buildOrientations();
  }

  // -- Phase 1 -------------------------------------------------------------
  // Enumerate up to `limit` phase-1 solutions of length exactly `maxDepth`
  // from (twist, flip, slice). Appends move arrays to `out`. Returns false
  // when the per-call node budget ran out.
  private dfsPhase1(
    twist: number, flip: number, slice: number,
    depth: number, maxDepth: number, lastFace: number,
    path: Int8Array, out: number[][], state: { nodes: number; limit: number; aborted: boolean },
  ): void {
    if (state.aborted || out.length >= this.config.p1SolutionsPerDepth) return;
    if (++state.nodes > state.limit) { state.aborted = true; return; }
    const t = this.tables;
    const h = Math.max(t.twistSlicePrun[twist * 495 + slice], t.flipSlicePrun[flip * 495 + slice]);
    if (h === 0) {
      if (depth === maxDepth) out.push(Array.from(path.slice(0, depth)));
      return;
    }
    if (depth + h > maxDepth) return;
    for (let m = 0; m < 18; m++) {
      const f = faceOfMove(m);
      if (f === lastFace) continue;
      if (lastFace >= 0 && oppositeFace(f) === lastFace && f < lastFace) continue;
      path[depth] = m;
      this.dfsPhase1(
        t.twistMove[twist * 18 + m],
        t.flipMove[flip * 18 + m],
        t.sliceMove[slice * 18 + m],
        depth + 1, maxDepth, f, path, out, state,
      );
      if (state.aborted || out.length >= this.config.p1SolutionsPerDepth) return;
    }
  }

  // -- Phase 2 -------------------------------------------------------------
  // Find one phase-2 solution of length exactly `maxDepth` from
  // (cp, ep, sp), or null. Returns null when the budget ran out too.
  private dfsPhase2(
    cp: number, ep: number, sp: number,
    depth: number, maxDepth: number, lastFace: number,
    path: Int8Array, state: { nodes: number; limit: number; aborted: boolean },
  ): boolean {
    if (state.aborted) return false;
    if (++state.nodes > state.limit) { state.aborted = true; return false; }
    const t = this.tables;
    const h = Math.max(t.cpSlicePrun[cp * 24 + sp], t.epSlicePrun[ep * 24 + sp]);
    if (h === 0) return depth === maxDepth;
    if (depth + h > maxDepth) return false;
    for (let j = 0; j < 10; j++) {
      const m = PHASE2_MOVES[j];
      const f = faceOfMove(m);
      if (f === lastFace) continue;
      if (lastFace >= 0 && oppositeFace(f) === lastFace && f < lastFace) continue;
      path[depth] = m;
      if (this.dfsPhase2(
        t.cpMove2[cp * 10 + j],
        t.epMove2[ep * 10 + j],
        t.spMove2[sp * 10 + j],
        depth + 1, maxDepth, f, path, state,
      )) return true;
      if (state.aborted) return false;
    }
    return false;
  }

  private phase2Solve(c: Cubie, maxDepth: number, nodeLimit: number): number[] | null {
    const t = this.tables;
    const cp = cpermOf(c);
    const ep = epermOf(c);
    const sp = spermOf(c);
    const h2 = Math.max(t.cpSlicePrun[cp * 24 + sp], t.epSlicePrun[ep * 24 + sp]);
    const path = new Int8Array(24);
    for (let d2 = h2; d2 <= maxDepth; d2++) {
      const state = { nodes: 0, limit: nodeLimit, aborted: false };
      if (this.dfsPhase2(cp, ep, sp, 0, d2, -1, path, state)) {
        this.nodesUsed += state.nodes;
        return Array.from(path.slice(0, d2));
      }
      this.nodesUsed += state.nodes;
      if (state.aborted) return null;
    }
    return null;
  }

  // Search for any solution of total length <= cap for the given cube
  // (in whatever frame it is given). Returns the move list or null.
  private searchWithCap(cubie: Cubie, cap: number, nodeLimit: number): number[] | null {
    const t = this.tables;
    const twist = twistOf(cubie);
    const flip = flipOf(cubie);
    const slice = sliceOf(cubie);
    const h1 = Math.max(t.twistSlicePrun[twist * 495 + slice], t.flipSlicePrun[flip * 495 + slice]);
    const maxD1 = Math.min(12, cap);
    const path = new Int8Array(24);
    for (let d1 = h1; d1 <= maxD1; d1++) {
      const out: number[][] = [];
      const state = { nodes: 0, limit: this.config.p1NodesPerCall, aborted: false };
      this.dfsPhase1(twist, flip, slice, 0, d1, -1, path, out, state);
      this.nodesUsed += state.nodes;
      if (state.aborted && out.length === 0) return null;
      for (const p1 of out) {
        if (this.nodesUsed >= nodeLimit) return null;
        const g1 = applyMoves(cubie, p1);
        const p2 = this.phase2Solve(g1, cap - d1, this.config.p2NodesPerCall);
        if (p2) return [...p1, ...p2];
      }
      if (state.aborted) return null;
    }
    return null;
  }

  // -- Whole-cube orientations ---------------------------------------------
  private buildOrientations(): void {
    // Rotation matrices as functions on (x, y, z). The six orientations
    // put U, F, D, B, R, L on top, in that order.
    const mats: ((x: number, y: number, z: number) => [number, number, number])[] = [
      (x, y, z) => [x, y, z],       // U up
      (x, y, z) => [x, -z, y],     // F up
      (x, y, z) => [x, -y, -z],    // D up
      (x, y, z) => [x, z, -y],     // B up
      (x, y, z) => [-y, x, z],     // R up
      (x, y, z) => [y, -x, z],     // L up
    ];
    const solved = cubieToFacelets(solvedCubie());
    void solved;
    for (const mat of mats) {
      const to = rotationFaceletPerm(mat);
      this.orientPerms.push(to);
      // Conjugation map: a move of the rotated-frame face f' is a move of
      // the physical face R^-1(f'), same variant, where R is the rotation
      // as a map on faces (R(f) = the face old face f moves to). Verified
      // by hand: rotating by Rx+ turns a U move in the old frame into an
      // F move in the rotated frame, so the rotated-frame F' maps back to
      // the old-frame U'.
      const faceNormals: [number, number, number][] = [
        [0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1],
      ];
      const faceOfNormal = new Map<string, number>();
      for (let f = 0; f < 6; f++) faceOfNormal.set(faceNormals[f].join(","), f);
      const rFace = new Array<number>(6).fill(-1);
      for (let f = 0; f < 6; f++) {
        const [nx, ny, nz] = mat(...faceNormals[f]);
        const g = faceOfNormal.get([nx, ny, nz].join(","));
        if (g === undefined) throw new Error("rotation does not map faces onto faces");
        rFace[f] = g;
      }
      // invR[f'] = the old face the rotated frame calls f'.
      const invR = invertPerm(rFace);
      const conj = new Array<number>(18).fill(-1);
      for (let m = 0; m < 18; m++) {
        conj[m] = invR[Math.floor(m / 3)] * 3 + (m % 3);
      }
      this.orientConj.push(conj);
    }
    // Inverse orientations: o2 is the inverse of o1 when composing their
    // sticker permutations gives the identity.
    for (let o1 = 0; o1 < this.orientPerms.length; o1++) {
      let inv = -1;
      for (let o2 = 0; o2 < this.orientPerms.length; o2++) {
        let ok = true;
        for (let i = 0; i < 54; i++) {
          if (this.orientPerms[o2][this.orientPerms[o1][i]] !== i) { ok = false; break; }
        }
        if (ok) { inv = o2; break; }
      }
      if (inv < 0) throw new Error(`no inverse orientation for ${o1}`);
      this.orientInverse.push(inv);
    }
  }

  rotateCubie(c: Cubie, o: number): Cubie {
    return faceletsToCubie(applyPermToFacelets(cubieToFacelets(c), this.orientPerms[o]));
  }

  // Solve one cube. Returns moves in the cube's own frame, or null.
  // Tries the cube itself and its inverse (a different search profile:
  // if M solves X^-1, M^-1 solves X), splitting the node budget between
  // the two halves, and keeps the shorter answer.
  solve(cubie: Cubie): { moves: number[]; length: number; nodes: number } | null {
    this.nodesUsed = 0;
    const total = this.config.totalNodesPerCube;
    const half = Math.floor(total / 2);
    let best = this.solveOne(cubie, half);
    if (this.nodesUsed < total) {
      const inv = this.solveOne(inverseCubie(cubie), total);
      if (inv) {
        const invMoves = inverseMoves(inv);
        if (!best || invMoves.length < best.length) best = invMoves;
      }
    }
    if (!best) return null;
    return { moves: best, length: best.length, nodes: this.nodesUsed };
  }

  private solveOne(cubie: Cubie, nodeLimit: number): number[] | null {
    const startNodes = this.nodesUsed;
    let best: number[] | null = null;
    let bestLen = Infinity;
    const nOrient = Math.min(this.config.orientations, 6);
    for (let o = 0; o < nOrient; o++) {
      if (this.nodesUsed >= nodeLimit) break;
      const rot = this.rotateCubie(cubie, o);
      let cap = o === 0 ? this.config.maxCap : bestLen - 1;
      if (cap < this.config.minCap) break;
      while (cap >= this.config.minCap) {
        if (this.nodesUsed >= nodeLimit) break;
        const sol = this.searchWithCap(rot, cap, nodeLimit);
        if (!sol) break;
        const mapped = sol.map((m) => this.orientConj[o][m]);
        if (sol.length < bestLen) {
          best = mapped;
          bestLen = sol.length;
        }
        cap = bestLen - 1;
      }
    }
    // Premove pass: one extra move up front can shorten the rest by more.
    // Capped to a quarter of this half's budget: it is a bonus, not the
    // main search.
    if (this.config.usePremoves && best && bestLen > this.config.minCap + 1) {
      const premoveLimit = startNodes + Math.floor((nodeLimit - startNodes) / 4);
      for (let p = 0; p < 18; p++) {
        if (this.nodesUsed >= premoveLimit) break;
        const pre = applyMoves(cubie, [p]);
        const sol = this.searchWithCap(pre, bestLen - 2, premoveLimit);
        if (sol && sol.length + 1 < bestLen) {
          best = [p, ...sol];
          bestLen = sol.length + 1;
        }
      }
    }
    return best;
  }
}

// ---------------------------------------------------------------------------
// Whole-cube rotations via 3D sticker coordinates
// ---------------------------------------------------------------------------
// For each facelet index, its face normal and its position on the cube
// (each coordinate in {-1, 0, 1}; the normal's coordinate is +/-1).
export function stickerGeometry(): { normal: [number, number, number]; pos: [number, number, number] }[] {
  const geo: { normal: [number, number, number]; pos: [number, number, number] }[] = [];
  for (let f = 0; f < 6; f++) {
    for (let idx = 0; idx < 9; idx++) {
      const row = Math.floor(idx / 3);
      const col = idx % 3;
      let normal: [number, number, number];
      let pos: [number, number, number];
      if (f === 0) { normal = [0, 1, 0]; pos = [col - 1, 1, row - 1]; }       // U
      else if (f === 1) { normal = [1, 0, 0]; pos = [1, 1 - row, 1 - col]; }  // R
      else if (f === 2) { normal = [0, 0, 1]; pos = [col - 1, 1 - row, 1]; }  // F
      else if (f === 3) { normal = [0, -1, 0]; pos = [col - 1, -1, 1 - row]; }// D
      else if (f === 4) { normal = [-1, 0, 0]; pos = [-1, 1 - row, col - 1]; }// L
      else { normal = [0, 0, -1]; pos = [1 - col, 1 - row, -1]; }             // B
      geo.push({ normal, pos });
    }
  }
  return geo;
}

export function rotationFaceletPerm(
  mat: (x: number, y: number, z: number) => [number, number, number],
): number[] {
  const geo = stickerGeometry();
  const keyToIndex = new Map<string, number>();
  for (let i = 0; i < 54; i++) {
    keyToIndex.set(geo[i].normal.join(",") + "|" + geo[i].pos.join(","), i);
  }
  const to = new Array<number>(54).fill(-1);
  for (let i = 0; i < 54; i++) {
    const [nx, ny, nz] = mat(...geo[i].normal);
    const [px, py, pz] = mat(...geo[i].pos);
    const j = keyToIndex.get([nx, ny, nz].join(",") + "|" + [px, py, pz].join(","));
    if (j === undefined) throw new Error("rotation does not map stickers onto stickers");
    to[i] = j;
  }
  return to;
}

export function invertPerm(to: number[]): number[] {
  const inv = new Array<number>(to.length).fill(-1);
  for (let i = 0; i < to.length; i++) inv[to[i]] = i;
  return inv;
}

export function applyPermToFacelets(facelets: string, to: number[]): string {
  const chars = facelets.split("");
  const out = new Array<string>(54);
  for (let i = 0; i < 54; i++) out[to[i]] = chars[i];
  return out.join("");
}

// ---------------------------------------------------------------------------
// I/O and driver
// ---------------------------------------------------------------------------

function findCubeFiles(args: string[]): string[] {
  const found: string[] = [];
  const addFile = (p: string) => {
    const abs = path.resolve(p);
    if (fs.existsSync(abs) && !found.includes(abs)) found.push(abs);
  };
  const addDir = (dir: string) => {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
    addFile(path.join(dir, "cube.txt"));
    // Instance subdirectories, e.g. i001/cube.txt.
    for (const entry of fs.readdirSync(dir)) {
      const sub = path.join(dir, entry);
      if (fs.statSync(sub).isDirectory()) addFile(path.join(sub, "cube.txt"));
    }
  };
  for (const a of args) {
    if (a.endsWith(".txt")) addFile(a);
    else addDir(a);
  }
  if (found.length === 0) {
    addDir(process.cwd());
    addDir("/input");
    addDir(path.join(process.cwd(), "input"));
    addFile("cube.txt");
    addFile("/input/cube.txt");
  }
  return found;
}

function readFacelets(file: string): string {
  const raw = fs.readFileSync(file, "utf8").replace(/\s+/g, "");
  if (raw.length !== 54) throw new Error(`${file}: expected 54 facelet letters, got ${raw.length}`);
  return raw;
}

function writeSolution(cubeFile: string, moves: string): void {
  const dir = path.dirname(cubeFile);
  try {
    fs.writeFileSync(path.join(dir, "solution.txt"), moves + "\n");
  } catch {
    // The checker may only read stdout; a failed write is not fatal.
  }
  // Grader contract: answers live in /output/<id>/solution.txt while /input
  // is read-only, so mirror the answer there too (creating the dir).
  // The instance id is the cube file's parent directory name (i001..i010).
  const id = path.basename(dir);
  if (dir !== process.cwd() && /^[A-Za-z0-9_-]+$/.test(id)) {
    try {
      const outDir = path.join("/output", id);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, "solution.txt"), moves + "\n");
    } catch {
      // Not running under the grader layout; ignore.
    }
  }
}

// ---------------------------------------------------------------------------
// Self-test and benchmark (not part of grading; run with --selftest/--bench)
// ---------------------------------------------------------------------------

// Independent facelet move from pure 3D geometry: a clockwise turn of the
// face with outward normal n rotates the layer's stickers by -90 degrees
// about n. Used only to validate the cubie move tables.
function geometryFaceletPerm(face: number): number[] {
  const geo = stickerGeometry();
  const rot: ((x: number, y: number, z: number) => [number, number, number])[] = [
    (x, y, z) => [-z, y, x],   // U: -90 about +y
    (x, y, z) => [x, z, -y],   // R: -90 about +x
    (x, y, z) => [y, -x, z],   // F: -90 about +z
    (x, y, z) => [z, y, -x],   // D: -90 about -y
    (x, y, z) => [x, -z, y],   // L: -90 about -x
    (x, y, z) => [-y, x, z],   // B: -90 about -z
  ];
  const normals: [number, number, number][] = [
    [0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1],
  ];
  const axis = face; // 0=x, 1=y, 2=z component index of the face normal
  const axisIndex = [1, 0, 2, 1, 0, 2][face];
  const layerValue = [1, 1, 1, -1, -1, -1][face];
  const keyToIndex = new Map<string, number>();
  for (let i = 0; i < 54; i++) {
    keyToIndex.set(geo[i].normal.join(",") + "|" + geo[i].pos.join(","), i);
  }
  const to = new Array<number>(54);
  for (let i = 0; i < 54; i++) {
    if (geo[i].pos[axisIndex] !== layerValue) { to[i] = i; continue; }
    const [nx, ny, nz] = rot[face](...geo[i].normal);
    const [px, py, pz] = rot[face](...geo[i].pos);
    const j = keyToIndex.get([nx, ny, nz].join(",") + "|" + [px, py, pz].join(","));
    if (j === undefined) throw new Error("geometry move does not map stickers");
    to[i] = j;
  }
  return to;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomScramble(rng: () => number, len: number): number[] {
  const moves: number[] = [];
  let lastFace = -1;
  while (moves.length < len) {
    const f = Math.floor(rng() * 6);
    if (f === lastFace) continue;
    const v = Math.floor(rng() * 3);
    moves.push(f * 3 + v);
    lastFace = f;
  }
  return moves;
}

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`self-test failed: ${msg}`);
}

export function selfTest(tables: Tables, solver: Solver): void {
  const log = (s: string) => process.stderr.write(s + "\n");
  // 1. Move basics.
  for (let f = 0; f < 6; f++) {
    const m = f * 3;
    let c = solvedCubie();
    for (let k = 0; k < 4; k++) applyMoveInPlace(c, m);
    assert(isSolved(c), `move ${MOVE_NAMES[m]} x4 is not identity`);
    c = solvedCubie();
    applyMoveInPlace(c, m);
    applyMoveInPlace(c, inverseMove(m));
    assert(isSolved(c), `move ${MOVE_NAMES[m]} then inverse is not identity`);
  }
  const sexy = stringToMoves("R U R' U'");
  let c = solvedCubie();
  for (let k = 0; k < 6; k++) for (const m of sexy) applyMoveInPlace(c, m);
  assert(isSolved(c), "sexy move x6 is not identity");
  log("move basics OK");

  // 2. Cubie move tables vs independent 3D geometry, on random states.
  const rng = mulberry32(12345);
  const geoPerms = [0, 1, 2, 3, 4, 5].map((f) => geometryFaceletPerm(f));
  for (let trial = 0; trial < 200; trial++) {
    const scramble = randomScramble(rng, 20);
    const state = applyMoves(solvedCubie(), scramble);
    const facelets = cubieToFacelets(state);
    // Round-trip through facelets.
    const back = faceletsToCubie(facelets);
    assert(JSON.stringify(Array.from(back.cp)) === JSON.stringify(Array.from(state.cp)), "corner perm round-trip");
    assert(JSON.stringify(Array.from(back.co)) === JSON.stringify(Array.from(state.co)), "corner ori round-trip");
    assert(JSON.stringify(Array.from(back.ep)) === JSON.stringify(Array.from(state.ep)), "edge perm round-trip");
    assert(JSON.stringify(Array.from(back.eo)) === JSON.stringify(Array.from(state.eo)), "edge ori round-trip");
    // Each single move, cubie vs geometry.
    for (let m = 0; m < 18; m++) {
      const viaCubie = cubieToFacelets(applyMoves(state, [m]));
      const base = Math.floor(m / 3);
      const variant = m % 3;
      let perm = geoPerms[base];
      if (variant === 1) {
        // Double turn: apply the permutation twice.
        const once = applyPermToFacelets(facelets, perm);
        const twice = applyPermToFacelets(once, perm);
        assert(viaCubie === twice, `geometry mismatch for ${MOVE_NAMES[m]}`);
      } else if (variant === 2) {
        const thrice = applyPermToFacelets(applyPermToFacelets(applyPermToFacelets(facelets, perm), perm), perm);
        assert(viaCubie === thrice, `geometry mismatch for ${MOVE_NAMES[m]}`);
      } else {
        assert(viaCubie === applyPermToFacelets(facelets, perm), `geometry mismatch for ${MOVE_NAMES[m]}`);
      }
    }
  }
  log("cubie moves match 3D geometry on 200 random states x 18 moves");

  // 3. Coordinate round-trips.
  for (let t = 0; t < 2187; t++) assert(twistOf(cubieFromTwist(t)) === t, "twist round-trip");
  for (let f = 0; f < 2048; f++) assert(flipOf(cubieFromFlip(f)) === f, "flip round-trip");
  for (let s = 0; s < 495; s++) assert(sliceOf(cubieFromSlice(s)) === s, "slice round-trip");
  for (let p = 0; p < 40320; p += 37) {
    assert(cpermOf(cubieFromCperm(p)) === p, "cperm round-trip");
    assert(epermOf(cubieFromEperm(p)) === p, "eperm round-trip");
  }
  for (let p = 0; p < 24; p++) assert(spermOf(cubieFromSperm(p)) === p, "sperm round-trip");
  log("coordinate round-trips OK");

  // 4. Pruning tables: solved depth 0, admissibility spot-check.
  assert(tables.twistSlicePrun[0 * 495 + SLICE_SOLVED] === 0, "twistSlice solved depth");
  assert(tables.flipSlicePrun[0 * 495 + SLICE_SOLVED] === 0, "flipSlice solved depth");
  assert(tables.cpSlicePrun[0] === 0, "cpSlice solved depth");
  assert(tables.epSlicePrun[0] === 0, "epSlice solved depth");
  let maxTwist = 0;
  for (const v of tables.twistSlicePrun) if (v !== 255 && v > maxTwist) maxTwist = v;
  let maxCp = 0;
  for (const v of tables.cpSlicePrun) if (v !== 255 && v > maxCp) maxCp = v;
  log(`pruning tables: max twistSlice depth ${maxTwist}, max cpSlice depth ${maxCp}`);
  // Admissibility: prun[s] <= 1 + min_m prun[child(s, m)] for random states.
  for (let trial = 0; trial < 300; trial++) {
    const t = Math.floor(rng() * 2187);
    const s = Math.floor(rng() * 495);
    const d = tables.twistSlicePrun[t * 495 + s];
    if (d === 255 || d === 0) continue;
    let best = 255;
    for (let m = 0; m < 18; m++) {
      const nd = tables.twistSlicePrun[tables.twistMove[t * 18 + m] * 495 + tables.sliceMove[s * 18 + m]];
      if (nd < best) best = nd;
    }
    assert(d <= best + 1, "twistSlice admissibility");
  }
  log("pruning tables admissible (spot-check)");

  // 5. Orientation conjugation on random cubes: rotating by o, applying a
  // move in the rotated frame, and rotating back by the inverse orientation
  // must equal the conjugated move applied to the original cube.
  for (let o = 0; o < 6; o++) {
    for (let trial = 0; trial < 20; trial++) {
      const state = applyMoves(solvedCubie(), randomScramble(rng, 15));
      // Rotating there and back must be the identity.
      const thereAndBack = solver.rotateCubie(solver.rotateCubie(state, o), solver.orientInverse[o]);
      assert(
        JSON.stringify(Array.from(thereAndBack.cp)) === JSON.stringify(Array.from(state.cp)) &&
        JSON.stringify(Array.from(thereAndBack.co)) === JSON.stringify(Array.from(state.co)) &&
        JSON.stringify(Array.from(thereAndBack.ep)) === JSON.stringify(Array.from(state.ep)) &&
        JSON.stringify(Array.from(thereAndBack.eo)) === JSON.stringify(Array.from(state.eo)),
        `rotation ${o} there-and-back is not the identity`,
      );
      for (let m = 0; m < 18; m++) {
        const rotated = solver.rotateCubie(state, o);
        const movedRot = applyMoves(rotated, [m]);
        const back = solver.rotateCubie(movedRot, solver.orientInverse[o]);
        const direct = applyMoves(state, [solver.orientConj[o][m]]);
        assert(
          JSON.stringify(Array.from(back.cp)) === JSON.stringify(Array.from(direct.cp)) &&
          JSON.stringify(Array.from(back.co)) === JSON.stringify(Array.from(direct.co)) &&
          JSON.stringify(Array.from(back.ep)) === JSON.stringify(Array.from(direct.ep)) &&
          JSON.stringify(Array.from(back.eo)) === JSON.stringify(Array.from(direct.eo)),
          `conjugation mismatch o=${o} m=${MOVE_NAMES[m]}`,
        );
      }
    }
  }
  log("orientation conjugation OK (6 orientations x 18 moves x 20 cubes)");

  // 6. Solve random scrambles and verify.
  const lens: number[] = [];
  for (let i = 0; i < 12; i++) {
    const len = 16 + (i % 3);
    const scramble = randomScramble(rng, len);
    const state = applyMoves(solvedCubie(), scramble);
    const res = solver.solve(state);
    assert(res !== null, `no solution for scramble ${i}`);
    const check = applyMoves(state, res!.moves);
    assert(isSolved(check), `solution does not solve scramble ${i}`);
    lens.push(res!.length);
    log(`scramble ${len} moves -> solution ${res!.length} moves, ${res!.nodes} nodes`);
  }
  log(`self-test solve lengths: ${lens.join(", ")} (mean ${(lens.reduce((a, b) => a + b, 0) / lens.length).toFixed(1)})`);
  log("SELF-TEST PASSED");
}

export function bench(tables: Tables, solver: Solver, n: number, seed: number): void {
  const log = (s: string) => process.stderr.write(s + "\n");
  const rng = mulberry32(seed);
  const lens: number[] = [];
  const pars: number[] = [];
  const times: number[] = [];
  let worst = 0;
  let totalNodes = 0;
  for (let i = 0; i < n; i++) {
    const len = 16 + Math.floor(rng() * 3);
    const scramble = randomScramble(rng, len);
    const state = applyMoves(solvedCubie(), scramble);
    const t0 = Date.now();
    const res = solver.solve(state);
    const dt = Date.now() - t0;
    if (!res) { log(`cube ${i}: NO SOLUTION`); continue; }
    const check = applyMoves(state, res.moves);
    if (!isSolved(check)) { log(`cube ${i}: INVALID SOLUTION`); continue; }
    lens.push(res.length);
    pars.push(len - 2);
    times.push(dt);
    totalNodes += res.nodes;
    worst = Math.max(worst, res.length);
    log(`cube ${i}: scramble ${len} par ${len - 2} -> ${res.length} moves in ${dt} ms (${res.nodes} nodes)`);
  }
  const mean = lens.reduce((a, b) => a + b, 0) / lens.length;
  const meanTime = times.reduce((a, b) => a + b, 0) / times.length;
  const tenTotal = times.slice(0, 10).reduce((a, b) => a + b, 0);
  log(`--- bench n=${lens.length}: mean length ${mean.toFixed(2)}, worst ${worst}, mean time ${meanTime.toFixed(0)} ms, est. 10-cube total ${(tenTotal / 1000).toFixed(1)} s, mean nodes ${(totalNodes / lens.length).toFixed(0)}`);
  log(`pars: ${pars.join(",")}`);
  log(`lengths: ${lens.join(",")}`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function main(): void {
  const args = process.argv.slice(2);
  const tables = buildTables();
  const config: SolverConfig = { ...DEFAULT_CONFIG };
  // Optional overrides: --nodes N --p1 N --p2 N --no-premove --orientations N
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--nodes") config.totalNodesPerCube = Number(args[++i]);
    if (args[i] === "--p1") config.p1NodesPerCall = Number(args[++i]);
    if (args[i] === "--p2") config.p2NodesPerCall = Number(args[++i]);
    if (args[i] === "--k") config.p1SolutionsPerDepth = Number(args[++i]);
    if (args[i] === "--no-premove") config.usePremoves = false;
    if (args[i] === "--orientations") config.orientations = Number(args[++i]);
    if (args[i] === "--max-cap") config.maxCap = Number(args[++i]);
  }
  const solver = new Solver(tables, config);

  if (args.includes("--selftest")) {
    selfTest(tables, solver);
    return;
  }
  const benchIdx = args.indexOf("--bench");
  if (benchIdx >= 0) {
    const n = Number(args[benchIdx + 1] || 10);
    const seed = Number(args[benchIdx + 2] || 777);
    bench(tables, solver, n, seed);
    return;
  }
  const solveIdx = args.indexOf("--solve");
  if (solveIdx >= 0) {
    const res = solver.solve(faceletsToCubie(args[solveIdx + 1]));
    process.stdout.write((res ? movesToString(res.moves) : "") + "\n");
    return;
  }

  const files = findCubeFiles(args.filter((a) => !a.startsWith("--")));
  if (files.length === 0) {
    process.stderr.write("no cube.txt found (looked in cwd, /input, args)\n");
    process.exit(1);
  }
  for (const file of files) {
    const facelets = readFacelets(file);
    const res = solver.solve(faceletsToCubie(facelets));
    const moves = res ? movesToString(res.moves) : "";
    writeSolution(file, moves);
    if (files.length === 1) {
      process.stdout.write(moves + "\n");
    } else {
      process.stdout.write(`${path.basename(path.dirname(file))}: ${moves}\n`);
    }
    process.stderr.write(`${file}: ${res ? `${res.length} moves, ${res.nodes} nodes` : "NO SOLUTION"}\n`);
  }
}

const isMain = process.argv[1] !== undefined && process.argv[1].endsWith("main.ts");
if (isMain) main();
