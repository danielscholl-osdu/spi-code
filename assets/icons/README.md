# SPI Code application icons

Option C is the selected Azure Git Fork artwork. The three SVG files are the
optical production masters and are checked in byte-for-byte:

| File | SHA-256 |
|---|---|
| `spi-code-icon-c-128.svg` | `ad2a63d30491024f05846ffbdb64fb4ba267064bdd0c6e353920fdaff1a147e6` |
| `spi-code-icon-c-32.svg` | `cda73339d8750f0ce2529175f9ed86e948401e8958bd39a1ee57925ad6592dff` |
| `spi-code-icon-c-16.svg` | `7d0856243c91bdcd61305e45b7c994dbb43e23c23685246b8d0c5c9d677ea804` |

The 128 px master supplies large frames, while the dedicated 32 px and 16 px
masters preserve the optical corrections in the small frames without
resampling their grids. The macOS 1024 px frame has a 1024 px transparent
canvas and a 824 px tile, with the smaller large frames inset proportionally.
The Windows 16, 32 and 256 px frames use the corresponding dedicated artwork or
the 128 px production master.

On macOS arm64, install `rsvg-convert` and ImageMagick, then run:

```sh
node scripts/export-icons.mjs
```

The command verifies all three master hashes and regenerates `spi-code.icns`,
`spi-code.ico` and `spi-code-512.png`. Packaging consumes the committed ICNS
and ICO and does not regenerate them. `spi-code-512.png` is the ICNS's 512 px
frame; a source run on macOS shows it in the Dock, because Electron reads PNG
and not ICNS.
