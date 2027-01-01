// GitHub connector snapshot pushes are UTF-8 text only, so the brand
// PNGs are also backed up as assets/brand/*.png.b64 text. This build step
// decodes them back to the exact PNG bytes and verifies SHA-256, so
// a fresh clone without the binary files still builds the same site.
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const assets = {
  'logo.png': '860e6e543ca411c1a2b8a197ba15e5d0c88ac84bfa59741ccf626df0ba1eb7c1',
  'favicon.png': '5fff41f0417ac1bb7408b1563153644b64c8f30fc1d6a4ea0bfa62f1ae59b92c',
  'apple-touch-icon.png': '08a6eb3c69e700d121e2ca0ab4e50e1c76044aa625033e9fed867de75aa2421f',
  'og-image.png': 'c6219cdab9eb2430b0b45fb8af1e116435e7b5dd1c1662fb06aab23508a84c56',
}

for (const [name, expected] of Object.entries(assets)) {
  const encoded = readFileSync(join(root, 'assets', 'brand', `${name}.b64`), 'utf8')
  const bytes = Buffer.from(encoded.replace(/\s+/g, ''), 'base64')
  const actual = createHash('sha256').update(bytes).digest('hex')
  if (actual !== expected) {
    throw new Error(`${name}.b64 decoded SHA-256 mismatch: ${actual} != ${expected}`)
  }
  writeFileSync(join(root, 'public', name), bytes)
  console.log(`decoded public/${name} (${bytes.length} bytes, sha256 verified)`)
}
