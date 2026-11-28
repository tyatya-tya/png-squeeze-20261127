# Squeeze Screenshots into the Smallest PNG

A make.fun bounty entry: losslessly re-encode 1280×720 RGBA screenshots into
the smallest valid PNG, without changing a single pixel.

[![bounty](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![license](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![node](https://img.shields.io/badge/node-22-brightgreen)](https://nodejs.org)

Bounty: <https://make.fun/bounty/png-squeeze-01-run-20261127>

## Contract

`main.ts` runs directly under Node 22 with no dependencies (only `node:fs`,
`node:path` and `node:zlib`).

- Input directory: `MAKEFUN_INPUT_DIR` (default `/input`). For every
  subdirectory `<id>` it reads `<id>/image.png`.
- Output directory: `MAKEFUN_OUTPUT_DIR` (default `/output`). It writes the
  re-encoded PNG to `<id>/image.png`, creating the subdirectory as needed.
- Inputs are 1280×720 PNGs, colour type 6 (RGBA), bit depth 8,
  non-interlaced, a single IDAT, zlib stored (level 0), every row's filter
  byte 0.
- Outputs use only the chunks `IHDR`, `PLTE`, `tRNS`, `IDAT`, `IEND`, with a
  single `IDAT`, bit depth 8, non-interlaced — and are pixel-identical to the
  inputs. The output is a pure function of the input bytes, so repeated runs
  are byte-for-byte identical.

## Method

The input's IDAT is inflated once (its rows are unfiltered), and the pixels
are analysed: the set of distinct colours, whether the image is greyscale
(R = G = B everywhere), and whether any pixel is not fully opaque. From that
analysis a list of candidate lossless encodings is built, and the smallest
result wins:

- **Palette (colour type 3)** when the image has at most 256 distinct
  colours, plus a `tRNS` chunk when any pixel has alpha < 255.
- **Greyscale (type 0)** when R = G = B and the image is fully opaque.
- **Greyscale + alpha (type 4)** when R = G = B.
- **RGB (type 2)** when the image is fully opaque.
- **RGBA (type 6)** always, as the fallback.

Each candidate's rows are filtered in several ways: every row filtered with
the per-row best filter (types 0–4, chosen by the minimum sum of absolute
values of the filtered bytes read as signed bytes), and each single fixed
filter type applied to all rows. Every filtered variant is deflated with
zlib at level 9 under both the default strategy and the filtered strategy.
The encoding + filter + strategy combination that produces the smallest
complete PNG is the one written out.

## License

MIT — see [LICENSE](LICENSE).
