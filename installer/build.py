#!/usr/bin/env python3
"""Builds dist/supernova-install.sh: extension files + the Rust binary in ONE bash file.
Run `cargo build --release` in brain/ first."""
import base64, gzip
from pathlib import Path
here = Path(__file__).resolve().parent
root = here.parent
ext = root / 'extension'
out = (here / 'head.sh').read_text()
files = ['metadata.json', 'extension.js', 'hands.js', 'commands.js', 'prefs.js', 'stylesheet.css',
         'schemas/org.gnome.shell.extensions.supernova.gschema.xml', 'icons/supernova.svg', 'icons/supernova-symbolic.svg']
for i, f in enumerate(files):
    src = (ext / f).read_text()
    if not src.endswith('\n'):
        src += '\n'
    tag = f'SN_FILE_{i}'
    assert tag not in src
    out += f"cat > \"$EXT/{f}\" <<'{tag}'\n{src}{tag}\n"
out += (here / 'tail.sh').read_text()
dist = root / 'dist'
dist.mkdir(exist_ok=True)
binary = root / 'brain' / 'target' / 'release' / 'supernova-brain'
payload = base64.encodebytes(gzip.compress(binary.read_bytes(), 9)).decode()
(dist / 'supernova-install.sh').write_text(out.rstrip('\n') + '\n' + payload)
print('built', dist / 'supernova-install.sh')
