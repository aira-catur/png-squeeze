# png-squeeze

A lossless PNG re-encoder for screenshots, built for the make.fun bounty
[png-squeeze-01-run-20261127](https://make.fun/bounty/png-squeeze-01-run-20261127).

![make.fun bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)
![rank](https://make.fun/badge/png-squeeze-01-run-20261127/aira-catur/png-squeeze/rank.svg)
![reward](https://make.fun/badge/png-squeeze-01-run-20261127/aira-catur/png-squeeze/reward.svg)

`main.ts` (Node 22, built-in modules only) answers every instance of a set:
it decodes each stored 1280x720 RGBA screenshot and writes the same pixels
again as a much smaller PNG — every channel of every pixel exact, a fully
transparent pixel's colour included.

How it squeezes: the image's exact candidate forms are built — a palette
(type 3, transparent entries first so tRNS stays short, ordered by count or
by luminance) when it holds at most 256 colours; grey (0), grey+alpha (4),
RGB (2) or RGBA (6) otherwise, including the tRNS-key form that drops the
alpha channel when every non-opaque pixel is one fully transparent colour
no opaque pixel uses. Every (form, filter choice) pair — fixed filters,
per-row minimum-sum, per-row fewest distinct byte pairs, and a brute-force
per-row choice weighed by deflating each trial row against the previous
32 KiB — is screened with a real zlib run at level 6; the best two streams
are re-deflated at level 9 (default and Z_FILTERED strategies) and the
smallest file wins. All choices are functions of the pixels alone, so the
output is deterministic, and the work is bounded by the image size.

On the kit's practice set it scores 703,048 against the house baseline
fixed-paeth 1.0.0's 420,399.

## Run it

```sh
MAKEFUN_INPUT_DIR=/input MAKEFUN_OUTPUT_DIR=/output node main.ts
```
