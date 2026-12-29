// The sandbox checks the bytes actually opened against the attachment receipt.
// Quantization only selects clusters. Each emitted RGB is a real source pixel.
export function sampleCommand(path, digest, count) {
  if (!/^(?:image|edit)\.png$/.test(path) || !/^[0-9a-f]{64}$/.test(digest) || ![3,4,5].includes(count))
    throw Error('Invalid sample source')
  return `python -I - <<'PY'
import hashlib, io
from PIL import Image
data = open("${path}", "rb").read()
if hashlib.sha256(data).hexdigest() != "${digest}":
    raise ValueError("Display has changed")
im = Image.open(io.BytesIO(data))
if im.width * im.height > 16000000:
    raise ValueError("Image too large")
im = im.convert("RGB")
im.thumbnail((256, 256), Image.Resampling.NEAREST)
count = ${count}
q = im.quantize(colors=48)
palette = q.getpalette()
nearest = {}
def pixels(img):
    return img.get_flattened_data() if hasattr(img, 'get_flattened_data') else img.getdata()
for k, rgb in zip(pixels(q), pixels(im)):
    distance = sum((a-b)**2 for a,b in zip(rgb, palette[k*3:k*3+3]))
    if k not in nearest or distance < nearest[k][0]:
        nearest[k] = (distance, rgb)
# Start with the most common color. Reward separation from the
# whole selection, with a modest bias toward larger clusters.
pool = [(n, nearest[k][1]) for n,k in q.getcolors()]
chosen = []
def score(entry):
    n, rgb = entry
    if not chosen:
        return n
    distance = min(sum((a-b)**2 for a,b in zip(rgb, other)) for other in chosen)
    return distance * n**0.35
while pool and len(chosen) < count:
    item = max(pool, key=score)
    pool.remove(item)
    chosen.append(item[1])
    print("#%02X%02X%02X" % item[1])
PY`
}
