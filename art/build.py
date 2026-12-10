"""Packs rendered frames into card art.
   python3 art/build.py <framesDir> <outDir>
For each mode: <mode>.webp (animated, 512px loop) and <mode>.png (static, used as the
uploaded-asset fallback), plus preview.gif (all modes in a grid) for the README."""
import sys, os, glob
from PIL import Image

frames_dir, out = sys.argv[1], sys.argv[2]
os.makedirs(out, exist_ok=True)
MS = 50  # 20 fps
modes = sorted(d for d in os.listdir(frames_dir) if os.path.isdir(os.path.join(frames_dir, d)))
tiles = {}
for mode in modes:
    files = sorted(glob.glob(os.path.join(frames_dir, mode, "*.png")))
    imgs = [Image.open(f).convert("RGBA") for f in files]
    imgs[0].save(os.path.join(out, f"{mode}.webp"), save_all=True, append_images=imgs[1:],
                 duration=MS, loop=0, quality=80, method=6, lossless=False)
    imgs[len(imgs) // 4].save(os.path.join(out, f"{mode}.png"), optimize=True)
    tiles[mode] = imgs
    print(f"{mode}: {os.path.getsize(os.path.join(out, f'{mode}.webp')) // 1024} KB webp")

order = [m for m in ["coding", "terminal", "searching", "reading", "thinking",
                     "idle", "starting", "agents", "claude", "badge"] if m in tiles]
T, G, cols = 160, 12, 5
rows = (len(order) + cols - 1) // cols
n = len(next(iter(tiles.values())))
frames = []
for i in range(0, n, 2):
    sheet = Image.new("RGB", (cols * (T + G) + G, rows * (T + G) + G), (17, 18, 20))
    for k, mode in enumerate(order):
        im = tiles[mode][i].resize((T, T), Image.LANCZOS)
        sheet.paste(im, (G + (k % cols) * (T + G), G + (k // cols) * (T + G)), im)
    frames.append(sheet)
frames[0].save(os.path.join(out, "preview.gif"), save_all=True, append_images=frames[1:],
               duration=MS * 2, loop=0, optimize=True)
print("preview.gif", os.path.getsize(os.path.join(out, "preview.gif")) // 1024, "KB")
