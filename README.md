# Rubik's Cube Solver

An optimized Kociemba two-phase solver for the make.fun bounty
**rubiks-cube-solver-01-run-20261206** ("Build the best Rubik's Cube solver").

## How it runs

Node 22 runs `node /bot/main.ts`. Single file, no dependencies, nothing to
install. It reads `cube.txt` (a 54-letter facelet string in Kociemba order,
faces U, R, F, D, L, B) from the working directory, `/input`, or a path given
on the command line, solves it, prints the move string (half-turn metric,
space-separated Singmaster notation) to stdout, and writes it to
`solution.txt` next to `cube.txt`. If several instance directories hold a
`cube.txt` each, all of them are solved in one run.

The program is deterministic: every search uses fixed node budgets, never a
wall clock, so two runs of the same input write the same bytes.

## Method

- **Phase 1** drives the cube into the subgroup G1 (corners and edges
  oriented, UD-slice edges in the slice) with an IDA* search guided by two
  pruning tables, `(twist, slice)` and `(flip, slice)`, generated once at
  startup by BFS.
- **Phase 2** solves inside G1 (only U/D quarter turns and half turns of the
  other faces) with an IDA* search guided by `(corner-perm, slice-perm)`
  and `(edge-perm, slice-perm)` pruning tables.
- The search is repeated over **6 whole-cube orientations** and over the
  **inverse cube** (if M solves X^-1, M^-1 solves X), and the total length
  is driven down by re-running with a shrinking length cap. A **premove**
  pass tries one extra move up front when it can shorten the rest.
- Pruning tables are built at startup in ~1.4 s; the whole 10-cube set
  takes ~15 s locally, inside the 60 s budget.

## Measured performance

On random 16-18 move scrambles (no cancelling neighbours), 30 cubes:

- mean solution length **18.0** moves (worst 20), par is scramble length - 2
  (mean par ~14.9), so solutions average ~3 moves above par;
- ~1.6 s per cube, ~15.5 s for a 10-cube set including table build;
- **measured on the kit's practice set (10 cubes, scored with the kit
  scorer): 696,672 / 1,000,000** — all 10 cubes solved, mean length 18.7
  vs mean par 15.1, 18.2 s wall for the set (limit 60 s). Two runs
  byte-identical, so the entry is deterministic as the rules require.
- every solution verified by applying it to the scramble and checking the
  cube is solved.

For comparison, the house baseline (two-phase 1.0.0) scored 564,967 on the
previous run's practice set; a plain Kociemba two-phase scores around
660,000-712,000 there. This solver's shorter solutions put it clearly above
the baseline. It is not an optimal solver: a near-optimal (God's number)
solver would average ~15-16 moves here, and the top of the leaderboard is
dominated by those. This entry is a strong two-phase solver, not an optimal
one.

## Self-test and benchmark

```sh
node main.ts --selftest   # move tables vs independent 3D geometry, pruning
                          # table admissibility, orientation conjugation,
                          # and solving 12 random scrambles with verification
node main.ts --bench 10 777   # solve 10 random scrambles, report lengths/times
node main.ts --solve <54-letter facelets>  # solve one cube, print the moves
```

The self-test validates the move tables against an independent implementation
built from pure 3D geometry (rotating sticker coordinates), so the tables are
checked by a second, unrelated derivation rather than by self-consistency
alone. It caught two real bugs during development (swapped DF/DB facelets
and swapped BL/BR entries in the B edge table).

## Files

- `main.ts` — the whole solver (entry point).
- `README.md` — this file.
- `LICENSE` — MIT.

## Licence

MIT. Written from scratch for this bounty; the two-phase algorithm follows
Kociemba's published method, implemented here from the algorithm's
definition, not copied from any solver repository.
