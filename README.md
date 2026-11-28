# Squeeze Screenshots into the Smallest PNG

An entry for the make.fun bounty [Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127).

![bounty](https://img.shields.io/badge/make.fun-bounty-blue)
![license](https://img.shields.io/badge/license-MIT-green)
![node](https://img.shields.io/badge/node-22-green)

## What it is

A lossless PNG re-encoder for 1280x720 RGBA screenshots. For every
`<id>/image.png` in the input directory it writes a smaller, pixel-identical
PNG to the output directory. On the kit's practice set it scores 700,915
against the house baseline fixed-paeth 1.0.0's 420,399, beating it on all
eight instances.

## How it works

The stored input rows are inflated once, then several lossless encodings are
tried and the smallest kept:

- palette (PLTE, plus tRNS when the image has transparency) for images with
  at most 256 colours,
- greyscale (type 0, or 4 with alpha) when R = G = B throughout,
- RGB (type 2) when every pixel is opaque,
- RGBA (type 6) as the always-available fallback.

Each candidate is filtered per row (the best of adaptive selection and the
five fixed filters) and deflated at zlib level 9 under both the default and
filtered strategies. Output uses only IHDR, PLTE, tRNS, IDAT and IEND chunks
with a single IDAT stream, and is a pure function of the input bytes.

## License

MIT — see `LICENSE`.
