# Sunmote

A small WebGPU path tracer for volumes. It renders dust, smoke and clouds in Chrome, without vendor specific code. One density grid, a sun, a gradient sky and a flat ground, with multiple scattering. It has an interactive viewer and a command line tool that writes EXR and PNG sequences.

![This renderer on the left, Blender Cycles on the right, 16 samples each](docs/compare_16spp.png)

## Speed

Radeon RX 9060 XT, Windows 11, Blender 5.3.1 Cycles (HIP, unbiased volumes), 1920 x 1080, the built in 160 x 160 x 120 dust plume, 4 bounces, no denoising, no adaptive sampling. The sample counts were chosen so that both pictures have the same error against a converged picture.

| | samples | error (RMSE) | rendering | with loading and saving |
|---|---|---|---|---|
| Cycles | 64 | 0.0143 | about 14.9 s | 15.1 s |
| Sunmote | 20 | 0.0139 | about 0.11 s | about 0.4 s |

- "Rendering" for Cycles is worked out from the difference between its 16 and 64 sample runs. For this renderer it is the light grid plus the tracing.
- Both save one EXR. The first Cycles render, which loads the kernels, is not counted.
- Timings move between runs. An earlier run gave 19.1 s for Cycles and 0.6 s for Sunmote, which also saved a PNG.
- With biased volumes Cycles took 35.4 s for 64 samples, with an error of 0.0116.
- This is a small renderer that does one thing. Cycles handles meshes, materials, lights and any shader network, and that generality costs time. Expect other numbers for other scenes and GPUs. Only this one card has been tested.

Brightness against Cycles, same scenes: within 0.1 % over the whole picture for the dust, within 0.5 % inside a very dense cloud (up to about 1 optical depth per cell, 10 bounces). `tools/compare_blender.py` repeats the comparison.

## Why it is fast

None of these ideas is new. Together they fit this case well.

1. **Sunlight grid.** Once per frame, every cell stores how much sunlight reaches it. A scattering point then needs one texture read instead of another walk through the volume. The ground uses the same grid for its shadow.
2. **One walk per ray.** The same walk finds the scattering point and the exact transparency.
3. **Empty bricks are skipped.** The grid is split into blocks of about 8 cells, and empty blocks are crossed in one jump.
4. **Longer steps after the first bounce,** shorter ones where the medium is thick.
5. **Even random numbers.** Owen scrambled Sobol points. With the noise free sun lookup, about 20 samples do the work of 64.

The price is a small bias. The sunlight grid is as sharp as the volume, so shadows inside it are slightly soft.

## Try it

The viewer needs a local server and Chrome or Edge:

```
node tools/serve.mjs
```

Open http://127.0.0.1:8137, drag to turn, scroll to zoom.

Files, with Node 20.11 or newer and Chrome:

```
npm install
node cli.mjs --scene=examples/dust.json --out=out/dust
node cli.mjs --volume=sim/dust_%04d.json --frames=1:120 --scene=examples/dust.json --spp=20 --out=out/dust_%04d
```

`node cli.mjs --help` lists the options. `--cpu` renders without a GPU, slowly.

The EXR holds linear colour with the sky and ground included, alpha, and albedo guides for a denoiser. No denoiser is included.

## Volume files

A small JSON next to raw half floats, x fastest, z up, metres:

```json
{ "file": "dust_0001.f16", "dims": [160, 160, 120], "min": [-4, -4, 0], "max": [4, 4, 6] }
```

OpenVDB files can be converted with Blender's Python:

```
blender -b -P tools/vdb2volume.py -- dust_0001.vdb dust_0001 density
```

`density` in the scene file multiplies the grid and gives extinction per metre.

## Limits

- One volume. No meshes, no fire, no coloured density.
- The sun is a point in the sky, so shadows have no penumbra.
- Only a Radeon RX 9060 XT on Windows and Chrome's software adapter have been tested.

## License

MIT, see [LICENSE](LICENSE).

## Credits

- Owen scrambled Sobol points: Brent Burley, "Practical Hash-based Owen Scrambling" (JCGT 2020), with the hash constants published by Nathan Vegdahl.
- Pixel hash: PCG, from Mark Jarzynski and Marc Olano, "Hash Functions for GPU Rendering" (JCGT 2020).
- Tone curve of the PNG and the viewer: Krzysztof Narkowicz's ACES fit.
