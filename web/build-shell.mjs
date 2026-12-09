import { cp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { brotliCompress, constants } from 'node:zlib'

// Start prerenders the SPA shell at build time. Cargo embeds web-dist/ as it stands:
// the shell at /web, its hashed client assets at /web/assets/.
await rm('web-dist', { recursive: true, force: true })
await cp('.start/client', 'web-dist', { recursive: true })

// The shell links the stylesheets the page gets; CSS imported from a component lands in
// a stylesheet nothing links, which only `vite dev` hides. Import CSS from styles.css.
const shell = await readFile('web-dist/index.html', 'utf8')
const unlinked = (await readdir('web-dist/assets')).filter(name => name.endsWith('.css') && !shell.includes(`/assets/${name}`))
if (unlinked.length) throw new Error(`the shell does not link ${unlinked.join(', ')}; import that CSS from web/src/styles.css`)

// Every script, stylesheet, and the HTML shell also ship compressed, beside themselves as
// `<name>.br`. The work is done once here, at the highest quality, so serving one costs no
// CPU. The server hands a browser that takes brotli the `.br` file under the plain name.
const compress = promisify(brotliCompress)
const assetNames = (await readdir('web-dist/assets')).filter(name => /\.(js|css)$/.test(name))
const targets = ['web-dist/index.html', ...assetNames.map(name => `web-dist/assets/${name}`)]
await Promise.all(targets.map(async file => {
  const plain = await readFile(file)
  await writeFile(`${file}.br`, await compress(plain, { params: { [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY, [constants.BROTLI_PARAM_SIZE_HINT]: plain.length } }))
}))
