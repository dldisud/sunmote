# Sunmote

Dust and smoke on the GPU, in two parts that also work alone:

- **a solver** that blows dust around, like Blender's gas simulation (`dust/`)
- **a path tracer** that lights and draws it, like Cycles volumes (`cli.mjs`, `index.html`)

Both run in Chrome through WebGPU, without vendor specific code. Modelling and everything else stays in Blender or wherever you do it.

![A blast of dust, simulated and rendered with Sunmote](docs/blast.gif)

This clip has 96 frames. The solver took 3.9 s for all of them.

## Speed

Radeon RX 9060 XT, Ryzen 5 9600, Windows 11, Blender 5.3.1.

### Simulation

`examples/blast.json`, 96 frames, 128 x 96 x 64 cells with noise at twice that:

| | time with saving |
|---|---|
| Blender, on the CPU | 136.1 s |
| Sunmote, on the GPU | 3.9 s |

Other programs were running during the Blender bake, so expect it to be somewhat faster on an idle machine. The flow is turbulent, so the two never match cell by cell. Up to frame 60 the total amount of dust stays within 4 %, and its mean height within 10 %. Later the dust fades faster in Blender (14 % less at frame 90).

![Sunmote above, Blender below, frames 17, 30 and 50, both drawn with Sunmote](docs/compare_dust.png)

### Rendering

1920 x 1080, Cycles with HIP and unbiased volumes, the built in 160 x 160 x 120 dust plume, 4 bounces, no denoising, no adaptive sampling. The sample counts were chosen so that both pictures have the same error against a converged picture.

| | samples | error (RMSE) | rendering | with loading and saving |
|---|---|---|---|---|
| Cycles | 64 | 0.0143 | about 14.9 s | 15.1 s |
| Sunmote | 20 | 0.0139 | about 0.11 s | about 0.4 s |

- "Rendering" for Cycles is worked out from the difference between its 16 and 64 sample runs. For this renderer it is the light grid plus the tracing.
- Both save one EXR. The first Cycles render, which loads the kernels, is not counted.
- Timings move between runs. An earlier run gave 19.1 s for Cycles and 0.6 s for Sunmote, which also saved a PNG.
- With biased volumes Cycles took 35.4 s for 64 samples, with an error of 0.0116.
- This is a small renderer that does one thing. Cycles handles meshes, materials, lights and any shader network, and that generality costs time. Expect other numbers for other scenes and GPUs. Only this one card has been tested.

![Sunmote on the left, Cycles on the right, 16 samples each](docs/compare_16spp.png)

Brightness against Cycles, same scenes: within 0.1 % over the whole picture for the dust, within 0.5 % inside a very dense cloud (up to about 1 optical depth per cell, 10 bounces). `tools/compare_blender.py` repeats the comparison.

## Why the rendering is fast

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
node dust/simulate.mjs examples/blast.json --out=out/dust_%04d
node cli.mjs --volume=out/dust_%04d.json --frames=1:96 --scene=examples/blast_view.json --spp=20 --out=out/frame_%04d
```

`--help` lists the options of both. `--cpu` renders without a GPU, slowly.

The EXR holds linear colour with the sky and ground included, alpha, and albedo guides for a denoiser. No denoiser is included.

## Dust scenes

Metres, z up, the ground at z = 0 and the box centred on x = y = 0. Times are frame numbers.

```json
{
  "size": [16, 12, 8], "resolution": 128, "fps": 24, "frames": 96,
  "weight": 0.22, "vorticity": 0.28, "fade": 48,
  "noise": { "strength": 1, "scale": 1.8 },
  "wind": { "velocity": [2, 0, 0], "drag": 0.22 },
  "emitters": [
    { "position": [0, 0, 0.6], "radius": 0.4, "velocity": [0, 0, 11], "outward": 0, "frames": [[14, 17]], "density": 1 },
    { "radius": 0.4, "velocity": [1, 0, 1.4], "frames": [[1, 44]], "density": 0.45, "path": [[1, -6.5, 2.2, 0.5], [45, 4, 1, 0.5]] }
  ]
}
```

- `resolution` counts cells along the longest side. The dust is stored at twice that.
- `weight` pulls the dust down, a negative value lets it rise. `fade` is the number of frames in which it dissolves, 0 keeps it.
- Emitters are spheres that blow from their skin. `frames` lists when they are on. A `path` moves them.
- Blender users: `weight` is the density buoyancy with the sign turned, `vorticity`, `noise` and `fade` are the domain settings. `dust/compare_blender.py` bakes the same file in Blender.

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

- The solver has a solid floor and open sides. No obstacles, heat, fire or liquids.
- Big scenes need disk space: the example writes 12.6 MB per frame.
- The renderer draws one volume. No meshes, no fire, no coloured density.
- The sun is a point in the sky, so shadows have no penumbra.
- Only a Radeon RX 9060 XT on Windows and Chrome's software adapter have been tested.

## License

The renderer and the tools are MIT, see [LICENSE](LICENSE).

The solver in `dust/` is GPL-3.0-or-later, see [dust/LICENSE](dust/LICENSE). Its shaders were written from scratch, but the order of the steps, the units and several constants follow Blender's gas solver, which is GPL. The two parts are separate programs that only share files on disk and the small launcher in `tools/browser.mjs`.

## Credits

- Gas solver that the dust part follows: Mantaflow by Tobias Pfaff and Nils Thuerey, and its integration in Blender by the Blender authors.
- Fine detail: Theodore Kim et al., "Wavelet Turbulence for Fluid Simulation" (SIGGRAPH 2008).
- Owen scrambled Sobol points: Brent Burley, "Practical Hash-based Owen Scrambling" (JCGT 2020), with the hash constants published by Nathan Vegdahl.
- Pixel hash: PCG, from Mark Jarzynski and Marc Olano, "Hash Functions for GPU Rendering" (JCGT 2020).
- Tone curve of the PNG and the viewer: Krzysztof Narkowicz's ACES fit.
