"""Assembles recorded frames into a README GIF with one shared palette.

    python3 make_gif.py <frames dir> <out.gif> [left,top,right,bottom crop]
"""
import json, sys
from PIL import Image

src, out = sys.argv[1], sys.argv[2]
crop = tuple(int(v) for v in sys.argv[3].split(",")) if len(sys.argv) > 3 else None
meta = json.load(open(f"{src}/meta.json"))
frames = [Image.open(f"{src}/{m['name']}").convert("RGB") for m in meta]
if crop:
    frames = [f.crop(crop) for f in frames]

# One palette for every frame, built from frames spread over the whole
# recording, so every highlight color is in it and nothing flickers.
picks = [frames[round(i * (len(frames) - 1) / 7)] for i in range(8)]
w, h = frames[0].size
strip = Image.new("RGB", (w, h * len(picks)))
for i, f in enumerate(picks):
    strip.paste(f, (0, h * i))
palette = strip.quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)

out_frames, durations = [], []
for i, f in enumerate(frames):
    q = f.quantize(palette=palette, dither=Image.Dither.NONE)
    ms = (meta[i + 1]["t"] - meta[i]["t"]) if i + 1 < len(meta) else 2500
    if out_frames and q.tobytes() == out_frames[-1].tobytes():
        durations[-1] += ms
    else:
        out_frames.append(q)
        durations.append(ms)
durations[-1] += 2000  # rest on the finished result before looping

out_frames[0].save(out, save_all=True, append_images=out_frames[1:], duration=durations, loop=0, optimize=True, disposal=1)
print({"frames": len(out_frames), "seconds": round(sum(durations) / 1000, 1)})
