# make_images.py (P08): the tiny image fixtures for tests/web/formats (committed). Regenerate:
#   .venv/bin/python tests/web/formats/fixtures/make_images.py tests/web/formats/fixtures
import struct, zlib, sys, io
from PIL import Image
out = sys.argv[1]
# 64x48 TIFF: left half red, right half blue
im = Image.new('RGB', (64, 48), (255, 0, 0))
im.paste((0, 0, 255), (32, 0, 64, 48))
im.save(out + '/tiny.tif', compression='tiff_lzw')
# 80x40 JPEG stored landscape (left red, right blue), EXIF Orientation 6 (rotate 90 CW) -> displayed 40x80, red on top
im = Image.new('RGB', (80, 40), (255, 0, 0))
im.paste((0, 0, 255), (40, 0, 80, 40))
ex = Image.Exif(); ex[274] = 6; ex[271] = 'Canon'; ex[272] = 'Canon EOS R5'; ex[306] = '2023:07:14 18:30:00'
ex.get_ifd(0x8769)[36867] = '2023:07:14 18:30:00'
ex.get_ifd(0x8769)[0x9011] = '+02:00'
gps = ex.get_ifd(0x8825); gps[1] = 'N'; gps[2] = (38.0, 42.0, 0.0); gps[3] = 'W'; gps[4] = (9.0, 8.0, 0.0)
im.save(out + '/rot6.jpg', quality=95, exif=ex.tobytes())
# PNG header claiming 12000 x 12000 (144 MP), body truncated: header-only size works, decode is refused
def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
png = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 12000, 12000, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(b'\x00' * 1000))
open(out + '/huge.png', 'wb').write(png)
