# Sunmote

The slow parts of a Blender shot, moved to the GPU. Modelling, animation and everything else stays in Blender. Three programs that also work alone:

| | does the work of | example | Blender | Sunmote |
|---|---|---|---|---|
| `dust/` | gas simulation (Mantaflow) | 96 frames of a blast | 136.1 s | **3.9 s** |
| `cloth/` | cloth simulation | 120 frames of a cloak | 40.1 s | **3.3 s** |
| `cli.mjs`, `index.html` | Cycles, for volumes only | one 1080p frame at equal noise | 15.1 s | **0.4 s** |

They run in Chrome through WebGPU, without vendor specific code. Measured on a Radeon RX 9060 XT and a Ryzen 5 9600, see [Speed](#speed) for the conditions.

![A blast of dust, simulated and rendered with Sunmote](docs/blast.gif)
![A cloak in the wind, solved with Sunmote and drawn in Blender](docs/cloak.gif)

## Speed

Radeon RX 9060 XT, Ryzen 5 9600, Windows 11, Blender 5.3.1. The machine was in normal use and not idle, which costs the CPU solvers of Blender some time.

### Dust

`examples/blast.json`, 96 frames, 128 x 96 x 64 cells with noise at twice that:

| | time with saving |
|---|---|
| Blender, on the CPU | 136.1 s |
| Sunmote, on the GPU | 3.9 s |

The flow is turbulent, so the two never match cell by cell. Up to frame 60 the total amount of dust stays within 4 %, and its mean height within 10 %. Later the dust fades faster in Blender (14 % less at frame 90).

![Sunmote above, Blender below, frames 17, 30 and 50, both drawn with Sunmote](docs/compare_dust.png)

### Cloth

`examples/cloak.py`, 9,900 points, 120 frames, 8 steps per frame, self collision, seven body pieces:

| | time |
|---|---|
| Blender, on the CPU | 40.1 s |
| Sunmote, on the GPU, with saving | 3.3 s |

- Starting Chrome takes 1 to 2 s more, taking the cloth out of the file and putting it back a few seconds.
- Small cloths gain less: a sheet of 3,721 points without self collision, 60 frames, took 2.6 s in Blender and 0.9 s here.
- The points are 2.1 cm apart in the median (4.0 cm on average) for a cloak of 1.1 m. Stretch, jitter and folds measure the same within a few percent, and neither cloth enters the body.
- Small differences grow where a cloth is out of balance. A sheet dropped on a ball slides off in both, but about 20 frames earlier here.

![Sunmote above, Blender below, frames 28, 44, 62, 82 and 95](docs/compare_cloth.png)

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

Cloth from your own Blender file:

```
blender -b shot.blend -P cloth/from_blender.py -- Cloak out/cloak
node cloth/simulate.mjs out/cloak
blender -b shot.blend -P cloth/to_blender.py -- Cloak out/cloak.pc2 shot_cloth.blend
```

`Cloak` is the name of the object with the cloth modifier. The last step switches that modifier off, puts a Mesh Cache in its place and saves a new file, yours is not changed. To try it without a file of your own, make the example first:

```
blender -b --factory-startup -P examples/cloak.py -- out/shot.blend
```

`--help` lists the options of every program. `--cpu` renders without a GPU, slowly.

The EXR holds linear colour with the sky and ground included, alpha, and albedo guides for a denoiser. No denoiser is included.

## What the cloth solver can do

It reads the settings of the cloth modifier: quality steps, mass, stiffness and damping, pin group, collision and self collision. It works with

- a mesh of quads where no point has more than eight springs, so a grid or something close to it
- pinned points that follow the movement of the object
- bodies that move as solids. Every separate piece is treated as convex, so split a character into limbs
- wind objects, without falloff

It stops with a message when the cloth or a body is bent by a modifier such as an armature, and when the cloth has triangles. Pressure, sewing, internal springs and shrinking are ignored. `cloth/compare_blender.py` solves the same cloth in Blender.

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

- The dust solver has a solid floor and open sides. No obstacles, heat, fire or liquids.
- Big scenes need disk space: the example writes 12.6 MB per frame.
- The renderer draws one volume. No meshes, so cloth is drawn in Blender, no fire, no coloured density.
- The sun is a point in the sky, so shadows have no penumbra.
- Only a Radeon RX 9060 XT on Windows and Chrome's software adapter have been tested.

## License

The renderer and the tools are MIT, see [LICENSE](LICENSE).

The solvers in `dust/` and `cloth/` are GPL-3.0-or-later, see [dust/LICENSE](dust/LICENSE) and [cloth/LICENSE](cloth/LICENSE). Their shaders were written from scratch, but the order of the steps, the units and several constants follow Blender's own solvers, which are GPL. The parts are separate programs that only share files on disk and the small launcher in `tools/browser.mjs`.

## Credits

- Gas solver that the dust part follows: Mantaflow by Tobias Pfaff and Nils Thuerey, and its integration in Blender by the Blender authors.
- Cloth solver that the cloth part follows: Blender by the Blender authors, after Baraff and Witkin, "Large Steps in Cloth Simulation" (SIGGRAPH 1998), and Choi and Ko, "Stable but Responsive Cloth" (SIGGRAPH 2002).
- Fine detail of the dust: Theodore Kim et al., "Wavelet Turbulence for Fluid Simulation" (SIGGRAPH 2008).
- Owen scrambled Sobol points: Brent Burley, "Practical Hash-based Owen Scrambling" (JCGT 2020), with the hash constants published by Nathan Vegdahl.
- Pixel hash: PCG, from Mark Jarzynski and Marc Olano, "Hash Functions for GPU Rendering" (JCGT 2020).
- Tone curve of the PNG and the viewer: Krzysztof Narkowicz's ACES fit.
