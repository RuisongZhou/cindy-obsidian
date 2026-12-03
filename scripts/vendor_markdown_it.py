#!/usr/bin/env python3
"""Inline the markdown-it browser bundle into the workbench page.

The page cannot load scripts from elsewhere, so the library is pasted into ui/page.html between the
`vendor-markdown-it` script tags. Usage (see obsidian-vault/THIRD_PARTY_NOTICES.md):

    python3 -I scripts/vendor_markdown_it.py <markdown-it.umd.min.js> <expected sha256> <version>
"""
import hashlib
import pathlib
import re
import subprocess
import sys

bundle, expected, version = sys.argv[1:4]
text = pathlib.Path(bundle).read_text(encoding='utf-8')
digest = hashlib.sha256(text.encode('utf-8')).hexdigest()
if digest != expected:
    sys.exit(f'bundle hash {digest} does not match the expected {expected}')
text = re.sub(r'\n?//# sourceMappingURL=\S+\s*$', '', text)
if re.search(r'</script|<script', text, re.I):
    sys.exit('the bundle contains a script tag and cannot be inlined')
# Keep "<!--" out of the inline script so the HTML parser never treats it as a comment opener.
text = text.replace('<!--', '\\x3C!--')
banner = (f'/*! markdown-it {version} | MIT License | Copyright (c) 2014 Vitaly Puzrin, Alex Kocharin | '
          'https://github.com/markdown-it/markdown-it | bundle sha256 ' + expected + ' | see THIRD_PARTY_NOTICES.md */')
block = f'<script id="vendor-markdown-it">\n{banner}\n{text}\n</script>\n'
page = pathlib.Path(__file__).resolve().parent.parent / 'obsidian-vault' / 'ui' / 'page.html'
html = page.read_text(encoding='utf-8')
pattern = re.compile(r'<script id="vendor-markdown-it">.*?</script>\n', re.S)
if pattern.search(html):
    html = pattern.sub(lambda _: block, html, count=1)
else:
    marker = '<script type="module">\n'
    if html.count(marker) != 1:
        sys.exit('could not find the module script')
    html = html.replace(marker, block + marker, 1)
page.write_text(html, encoding='utf-8')
subprocess.run(['node', str(pathlib.Path(__file__).with_name('build-local-workbench.mjs'))], check=True)
print('inlined markdown-it', version, len(text), 'bytes')
