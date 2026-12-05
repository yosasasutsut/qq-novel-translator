"""Build ref.woff2: Noto Sans SC subset to the GB2312 hanzi set.

The extension renders each encrypted glyph from the page and matches it
against this reference font (Noto Sans SC = Source Han Sans, the design the
site's anti-piracy fonts are derived from).

Usage: python tools/build_ref.py path/to/NotoSansSC-Regular.otf
Source font: https://github.com/notofonts/noto-cjk (Sans/SubsetOTF/SC)
"""
import os
import sys
from fontTools import subset

def gb2312_hanzi():
    out = []
    for hi in range(0xB0, 0xF8):
        for lo in range(0xA1, 0xFF):
            try:
                out.append(bytes([hi, lo]).decode('gb2312'))
            except UnicodeDecodeError:
                pass
    return out

def main():
    src = sys.argv[1]
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    chars = gb2312_hanzi()
    with open(os.path.join(root, 'charset.txt'), 'w', encoding='utf-8') as f:
        f.write(''.join(chars))
    opts = subset.Options()
    opts.flavor = 'woff2'
    opts.layout_features = []
    opts.hinting = False
    opts.desubroutinize = True
    opts.name_IDs = ['*']
    font = subset.load_font(src, opts)
    s = subset.Subsetter(opts)
    s.populate(text=''.join(chars))
    s.subset(font)
    subset.save_font(font, os.path.join(root, 'ref.woff2'), opts)
    print(len(chars), 'chars ->', os.path.getsize(os.path.join(root, 'ref.woff2')), 'bytes')

if __name__ == '__main__':
    main()
