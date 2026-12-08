"""
Read a pad field exported by the Sound Laboratory's SEND TO GH
(src/chladni-editor/fieldExport.ts) into Grasshopper.

Paste into a Rhino 8 Python 3 script component (also runs as GhPython 2).
Standard library only.

Inputs (set on the component, type hints in brackets):
  path    [str]   the .field.json (e.g. .../pad-fields/latest.field.json)
  scale   [float] mm per figure unit; e.g. 9.0 makes a unit-radius body
                  18 mm across. Default 10.
  trigger [any]   optional: a Read File component watching the same .json,
                  so the script re-runs whenever the generator sends.

Outputs:
  pts     grid points on XY (z = 0), row by row, mm, centred on the origin,
          y up (flipped from the generator's y down)
  count   samples per side (res), for Surface From Points' U/V count
  dLine   distance to the nearest main line, mm   (noLine where none)
  wLine   that line's weight, 0..1
  dFaint  distance to the nearest faint (TEXTURE) line, mm
  wFaint  its weight
  psi     the main vibration, signed, peak 1 inside the body (newer exports)
  dZero   distance to psi = 0, mm: continuous lines, no loose ends
  gZero   that zero line's strength, 0..1
  lines   the main lines as Rhino lines, mm, for preview or engraving
  faint   the faint lines
  info    a short summary string
"""

import json
import os
from array import array

import Rhino.Geometry as rg

try:
    scale
except NameError:
    scale = None
s = float(scale) if scale else 10.0

pts = dLine = wLine = dFaint = wFaint = psi = dZero = gZero = lines = faint = None
count = 0
info = ""

if not path or not os.path.isfile(path):
    info = "no field at: %s" % path
else:
    with open(path, "r") as f:
        meta = json.load(f)
    bin_path = path[: -len(".json")] + ".bin"
    data = array("f")
    with open(bin_path, "rb") as f:
        data.frombytes(f.read()) if hasattr(data, "frombytes") else data.fromstring(f.read())

    res = int(meta["res"])
    span = float(meta["span"])
    no_line = float(meta.get("noLine", 1000))
    plane = res * res
    if len(data) != plane * len(meta["channels"]):
        info = "size mismatch: %d floats for res %d" % (len(data), res)
    else:
        h = 2.0 * span / res
        # Generator rows run top (y = -span) to bottom; Rhino's y is up, so
        # the generator's row j sits at y = +span - (j + 0.5) h. Rows are
        # emitted bottom to top so the grid reads like a normal XY grid.
        order = [j * res + i for j in reversed(range(res)) for i in range(res)]
        pts = [
            rg.Point3d((-span + (i + 0.5) * h) * s, (span - (j + 0.5) * h) * s, 0)
            for j in reversed(range(res))
            for i in range(res)
        ]

        def channel(k, mm):
            base = k * plane
            if mm:
                return [data[base + c] * s if data[base + c] < no_line else no_line for c in order]
            return [data[base + c] for c in order]

        names = list(meta["channels"])
        def named(n, mm):
            return channel(names.index(n), mm) if n in names else None
        dLine = named("dLine", True)
        wLine = named("wLine", False)
        dFaint = named("dFaint", True)
        wFaint = named("wFaint", False)
        psi = named("psi", False)
        dZero = named("dZero", True)
        gZero = named("gZero", False)
        count = res

        def as_lines(flat, stride):
            out = []
            for k in range(0, len(flat), stride):
                a = rg.Point3d(flat[k] * s, -flat[k + 1] * s, 0)
                b = rg.Point3d(flat[k + 2] * s, -flat[k + 3] * s, 0)
                out.append(rg.Line(a, b))
            return out

        segs = meta.get("segments", {})
        stride = int(segs.get("stride", 5))
        lines = as_lines(segs.get("line", []), stride)
        faint = as_lines(segs.get("faint", []), stride)
        info = "%s  res %d  span %.2f  %.1f mm/unit  %d main / %d faint segments" % (
            meta.get("name", "?"), res, span, s, len(lines), len(faint))
