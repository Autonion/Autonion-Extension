"""Build the unpacked Chromium extension archive and exercise its service worker."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from zipfile import ZipFile, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('tag', help='Intended release tag, for example v1.0.2')
    parser.add_argument('--output', type=Path, default=ROOT / 'dist')
    args = parser.parse_args()
    version = json.loads((ROOT / 'manifest.json').read_text(encoding='utf8'))['version']
    if not re.fullmatch(r'[0-9]+\.[0-9]+\.[0-9]+', version) or args.tag != 'v' + version:
        parser.error(f'Release tag {args.tag} does not match manifest version {version}')

    # Package runtime assets only. Keep the manifest at the root for Load unpacked.
    files = [ROOT / name for name in (
        'manifest.json', 'background.js', 'popup.html', 'popup.css', 'popup.js', 'LICENSE'
    )]
    for pattern in ('content_scripts/*.js', 'utils/*.js', 'icons/*.png'):
        files.extend(sorted(ROOT.glob(pattern)))

    args.output.mkdir(parents=True, exist_ok=True)
    filename = f'Autonion-Extension-{version}.zip'
    with tempfile.TemporaryDirectory(dir=args.output) as tmp:
        archive = Path(tmp) / filename
        with ZipFile(archive, 'w', compression=ZIP_DEFLATED) as package:
            for file in files:
                package.write(file, file.relative_to(ROOT).as_posix())

        extracted = Path(tmp) / 'unpacked'
        with ZipFile(archive) as package:
            package.extractall(extracted)
        subprocess.run(
            ['node', '--test', 'tests/release.test.cjs'], cwd=ROOT, check=True,
            env={**os.environ, 'AUTONION_PACKAGE_ROOT': str(extracted.resolve())},
        )
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        archive.replace(args.output / filename)
        (args.output / (filename + '.sha256')).write_text(
            f'{digest}  {filename}\n', encoding='ascii',
        )
    print(f'Verified {args.tag} at {args.output / filename}')


if __name__ == '__main__':
    main()
