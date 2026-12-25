from pathlib import Path
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parents[1]
image = Image.new('RGBA', (256, 256), (0, 0, 0, 0))
draw = ImageDraw.Draw(image)
draw.rounded_rectangle((0, 0, 255, 255), radius=64, fill='#234f42')
draw.rounded_rectangle((46, 76, 210, 170), radius=18, fill='#d9e8ab')
draw.polygon(((118, 161), (118, 195), (151, 164)), fill='#d9e8ab')
for x, top, bottom in [(79, 115, 135), (103, 98, 150), (128, 108, 140), (153, 92, 152), (177, 115, 135)]:
    draw.rounded_rectangle((x - 5, top, x + 5, bottom), radius=5, fill='#234f42')
(root / 'build').mkdir(exist_ok=True)
image.save(root / 'build' / 'icon.ico', sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
image.save(root / 'src' / 'ui' / 'icon.png')
