"""Contact sheet of a GIF: n evenly spaced frames, half size, two columns.

    python3 sheet.py <in.gif> <out.png> [n]
"""
import sys
from PIL import Image, ImageSequence
g = Image.open(sys.argv[1]); n = int(sys.argv[3]) if len(sys.argv) > 3 else 8
frames = [f.convert("RGB") for f in ImageSequence.Iterator(g)]
picks = [frames[round(i * (len(frames) - 1) / (n - 1))] for i in range(n)]
w, h = picks[0].size; sw, sh = w // 2, h // 2
sheet = Image.new("RGB", (sw * 2, sh * ((n + 1) // 2)), "white")
for k, f in enumerate(picks):
    sheet.paste(f.resize((sw, sh)), ((k % 2) * sw, (k // 2) * sh))
sheet.save(sys.argv[2])
