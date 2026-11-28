[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/xxstealz/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/xxstealz/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze

A lossless PNG re-encoder that squeezes 1280×720 screenshots into the smallest valid
PNGs it can. Pure Node 22 standard library, no dependencies, fully deterministic.

Per image it decodes the stored input PNG, analyses the pixels (opaque / grey / at
most 256 colours), tries each colour form (palette by count, palette by luminance,
grey / RGB / grey+alpha / RGBA, with a tRNS key when one exists) and each filter
choice (fixed 0/1/2/4, per-row minimum signed sum, per-row fewest distinct
neighbouring pairs, per-row brute force weighed by a zlib-4 stream after the previous
32 KiB), ranks the candidates with zlib level 6, then re-encodes the winner with an
optimal-parsing DEFLATE — hash-chain match finding, a shortest-path parse with one
cost-refinement step, length-limited dynamic Huffman codes in fixed 256 KiB blocks —
and keeps whichever of that or zlib level 9 is smaller (both validated by
re-inflating). The output PNG holds exactly the chunks the scorer allows: IHDR, PLTE
(palette only), tRNS, one IDAT, IEND.

Run it with `node main.ts`. It reads `/input/<id>/image.png` and writes
`/output/<id>/image.png` for `i001`–`i008`, honouring `MAKEFUN_INPUT_DIR` /
`MAKEFUN_OUTPUT_DIR` (falling back to `PNG_INPUT_DIR` / `PNG_OUTPUT_DIR`).
