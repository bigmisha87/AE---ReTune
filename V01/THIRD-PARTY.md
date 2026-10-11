# Third-party components

ReTune's own code — the After Effects panel (`panel/client`, `panel/host`),
the duration search, and the Classic edit mode — is original work.

The audio intelligence is not. It comes from the projects below, and this
file exists to credit them and to record the terms that travel with them.

## The engine

**[reamix.me](https://github.com/b451c/reamix.me)** by b451c — MIT License,
Copyright (c) 2026 reamix.me Authors.

ReTune drives this engine's headless tools (`warm_cache`,
`calibration_harness`) and ships one modification to them, kept as a patch in
[`patches/calibration_harness-sliders.patch`](patches/calibration_harness-sliders.patch)
rather than as a source fork. The patch exposes four tuning parameters that
already existed inside the engine but were not readable from its command-line
interface.

The project accepts donations. If ReTune is ever useful to you, consider
supporting the engine's author first — that is where the hard part lives.

## What the engine is built from

| Component | License | Used for |
|---|---|---|
| [JUCE](https://github.com/juce-framework/JUCE) | AGPLv3 (free track) | Audio file I/O, threading, utilities |
| [ONNX Runtime](https://github.com/microsoft/onnxruntime) | MIT | Neural network inference |
| [beat-this](https://github.com/CPJKU/beat_this) (CPJKU, ISMIR 2024) | CC-BY-4.0 | Beat + downbeat detection model |
| [Eigen](https://eigen.tuxfamily.org/) | MPL 2.0 | Linear algebra |
| [PocketFFT](https://gitlab.mpcdf.mpg.de/mtr/pocketfft) | BSD-3-Clause | FFT |
| [WDL](https://www.cockos.com/wdl/) | zlib | Platform layer |

The beat-detection model is downloaded at runtime by the engine and is not
stored in this repository.

## Why no compiled binaries are committed here

The engine binaries link JUCE. On JUCE's free track that means a distributed
binary carries **AGPLv3** obligations for the combined work: anyone who
receives it must also be able to receive the complete corresponding source
under AGPL-compatible terms.

Building and using the binaries privately raises no such obligation, so this
repository ships the instructions instead of the artifacts — see
[README.md](README.md) for Windows and [MAC-BUILD.md](MAC-BUILD.md) for macOS.
Anyone who wants a working copy can reproduce it in about half an hour.

If ReTune is ever distributed as a finished product, that decision needs
settling first: either a commercial JUCE licence, or replacing JUCE inside
the two command-line tools (they use no GUI), or releasing the whole thing
under AGPLv3.

## Adobe CEP

`panel/client/js/libs/CSInterface.js` is Adobe's, redistributed as part of a
CEP extension in the ordinary way.
