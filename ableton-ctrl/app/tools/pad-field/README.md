# Pad field → Grasshopper

The Sound Laboratory's **SEND TO GH** button turns the selected slot's figure into a
distance field and writes it to disk, so a Grasshopper definition can surface a pad
from exactly the lines the generator draws. No image, no tracing in Rhino: both sides
use the same field code (`src/chladni-editor/fieldExport.ts`).

## Run

```sh
cd ableton-ctrl/app
PAD_FIELD_DIR="$HOME/Documents/01_ACCD/Term 6/Thesis/pad-fields" npm run dev
```

Without `PAD_FIELD_DIR` the files go to `ableton-ctrl/app/pad-fields/` (git-ignored).
Each send writes `<kit>-<nn>-<voice>.field.{bin,json}` and the same pair as
`latest.field.{bin,json}`.

## What is in the files

- `.json`: `res`, `span`, channel names, the shape parameters, and the line segments
  (`x0, y0, x1, y1, weight`, stride 5) in figure units (body radius × size, y down).
- `.bin`: float32 little-endian, four `res × res` channels one after another, row 0 at
  `y = -span`:
  `dLine` (distance to the nearest main line), `wLine` (its weight),
  `dFaint`, `wFaint` (the same for the faint TEXTURE lines).
  Where a channel has no lines, distance is `noLine` (1000).

The field holds lines only: sand, noise, afterglow and the centre fill are left out.
TWIST and SPREAD are applied to the lines the way the sand is moved.

## Grasshopper

1. `File Path` → `Read File` (right-click: *Monitor file*) on `latest.field.json`.
2. A Python 3 script component with `gh_read_field.py` pasted in; inputs `path` (str),
   `scale` (float, mm per figure unit), `trigger` (the Read File output).
3. Outputs: `pts`, `count`, `dLine`, `wLine`, `dFaint`, `wFaint` (mm / 0..1),
   `lines`, `faint`. From here the surfacing is yours: profile `h(d)`, calm centre,
   edge falloff, add to the dish, `Surface From Points` with `count`.
