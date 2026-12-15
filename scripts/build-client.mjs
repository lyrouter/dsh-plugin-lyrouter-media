import { writeNotices } from './notices.mjs'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const req = createRequire(join(rootDir, 'package.json'))
const vitePkgPath = req.resolve('vite/package.json')
const esbuild = createRequire(vitePkgPath)('esbuild')

const studioOutDir = join(rootDir, 'dist', 'studio')
const studioAssetsDir = join(studioOutDir, 'assets')
const clientOutDir = join(rootDir, 'dist', 'client')

await mkdir(studioAssetsDir, { recursive: true })
await mkdir(clientOutDir, { recursive: true })

// 1. Build Studio SPA (React + @xyflow/react + CSS)
const studio = await esbuild.build({
  absWorkingDir: rootDir,
  metafile: true,
  entryPoints: [join(rootDir, 'client', 'studio', 'main.tsx')],
  bundle: true,
  format: 'esm',
  target: ['es2022', 'chrome115', 'safari16'],
  jsx: 'automatic',
  minify: true,
  sourcemap: false,
  outfile: join(studioAssetsDir, 'studio.js'),
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  loader: {
    '.svg': 'dataurl',
    '.png': 'dataurl',
    '.woff2': 'dataurl',
  },
})

const buildRev = createHash('sha256')
  .update(await readFile(join(studioAssetsDir, 'studio.js')))
  .update(await readFile(join(studioAssetsDir, 'studio.css')))
  .digest('hex').slice(0, 12)
const studioHtml = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>LYRouter Studio · 多模态无限画布</title>
    <link rel="stylesheet" href="/api/lyrouter-media/studio/assets/studio.css?v=${buildRev}" />
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/api/lyrouter-media/studio/assets/studio.js?v=${buildRev}"></script>
  </body>
</html>
`
await writeFile(join(studioOutDir, 'index.html'), studioHtml, 'utf8')

// 2. Build DSH Right-Sidebar Client Entry wrapped in window.__ModuleLoader__.load(...)
const pkgName = 'dsh-plugin-lyrouter-media'
const sidebar = await esbuild.build({
  absWorkingDir: rootDir,
  metafile: true,
  entryPoints: [join(rootDir, 'client', 'dsh-entry.ts')],
  bundle: true,
  format: 'cjs',
  target: ['es2022'],
  outfile: join(clientOutDir, 'dsh-entry.js'),
  external: ['react', 'react-dom', '@deepseek-ai/*'],
  banner: {
    js: `window.__ModuleLoader__.load({id:${JSON.stringify(pkgName)},factory:require=>{var module={exports:{}};var exports=module.exports;`,
  },
  footer: {
    js: `return module.exports}});`,
  },
})

await writeNotices(rootDir, [studio, sidebar])
console.log('Built Studio SPA -> dist/studio/ and DSH client entry -> dist/client/dsh-entry.js')
