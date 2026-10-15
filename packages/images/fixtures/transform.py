"""Regression fixture transformations only; no production matching logic."""
import io
import sys
from PIL import Image, ImageDraw, ImageEnhance, ImageOps

operation = sys.argv[1]
raw = sys.stdin.buffer.read(20 * 1024 * 1024 + 1)
if len(raw) > 20 * 1024 * 1024:
    raise ValueError("Fixture input exceeds 20 MiB")
image = Image.open(io.BytesIO(raw)).convert("RGB")
width, height = image.size
quality = 84
options = {}
if operation == "jpeg":
    quality = 28
elif operation == "mirror":
    image = ImageOps.mirror(image)
elif operation == "crop":
    image = image.crop((round(width * 0.18), round(height * 0.16), round(width * 0.84), round(height * 0.88)))
elif operation in ("colour", "combined"):
    if operation == "combined":
        image = ImageOps.mirror(image.crop((round(width * 0.18), round(height * 0.16), round(width * 0.84), round(height * 0.88))))
        image.thumbnail((610, 1000), Image.Resampling.LANCZOS)
        quality = 34
    image = ImageEnhance.Color(image).enhance(0.35)
    image = ImageEnhance.Brightness(image).enhance(1.12)
    image = ImageEnhance.Contrast(image).enhance(1.08)
elif operation == "resize":
    image.thumbnail((510, 760), Image.Resampling.LANCZOS)
elif operation == "upscale":
    image = image.resize((width * 2, height * 2), Image.Resampling.LANCZOS)
elif operation == "edited":
    ImageDraw.Draw(image).rectangle((width * 0.2, height * 0.35, width * 0.8, height * 0.75), fill=(40, 50, 80))
elif operation == "exif":
    image = image.crop((0, 0, 320, 512))
    exif = Image.Exif()
    exif[274] = 6
    exif[270] = "Private fixture metadata must not reach model thumbnails"
    options["exif"] = exif
elif operation == "alpha":
    image = Image.new("RGBA", (128, 64), 0)
    ImageDraw.Draw(image).rectangle((64, 0, 127, 63), fill=(20, 180, 80, 255))
elif operation == "oversized":
    image = Image.new("RGB", (16001, 1), 0)
elif operation == "portrait":
    image = ImageOps.fit(image, (853, 1280), Image.Resampling.LANCZOS, centering=(0.18, 0.5))
elif operation == "inspect":
    import json
    image = Image.open(io.BytesIO(raw))
    print(json.dumps({"width": image.width, "height": image.height, "format": image.format, "exifCount": len(image.getexif()), "pixel": image.convert("RGB").getpixel((0, 0))}))
    sys.exit(0)
else:
    raise ValueError("Unknown fixture transformation")

output = io.BytesIO()
if operation in ("alpha", "oversized"):
    image.save(output, format="PNG")
else:
    image.save(output, format="JPEG", quality=quality, subsampling=2, optimize=False, progressive=False, **options)
sys.stdout.buffer.write(output.getvalue())
