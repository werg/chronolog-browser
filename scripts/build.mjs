// Compiles the companion (dist/src), bundles the embeddable view into dist/client/viewer.js,
// and bundles the self-contained companion module into dist/companion/companion.mjs (for `tendril share`).
import { spawn } from 'node:child_process'
import { build } from 'esbuild'
import { copyFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')

/** The reducer is text to the room's log. The view runs it too, as code: that needs no `eval` in the app. */
const reducerPlugin = {
  name: 'cb-reducer',
  setup(b) {
    b.onResolve({ filter: /^cb:reducer$/ }, () => ({ path: 'reducer', namespace: 'cb-reducer' }))
    b.onLoad({ filter: /.*/, namespace: 'cb-reducer' }, async () => {
      const { outputFiles } = await build({ entryPoints: [join(root, 'src/reducer.ts')], format: 'esm', write: false })
      const { BROWSER_REDUCER_SOURCE } = await import(`data:text/javascript,${encodeURIComponent(outputFiles[0].text)}`)
      return { contents: BROWSER_REDUCER_SOURCE, loader: 'js' }
    })
  },
}

/** The page runtime is text to the view, which writes it into the sandboxed frame. */
const runtimePlugin = {
  name: 'cb-runtime',
  setup(b) {
    b.onResolve({ filter: /^cb:runtime$/ }, () => ({ path: 'runtime', namespace: 'cb-runtime' }))
    b.onLoad({ filter: /.*/, namespace: 'cb-runtime' }, async () => {
      const entry = join(root, 'src/page/runtime.ts')
      const { outputFiles } = await build({
        entryPoints: [entry], bundle: true, format: 'iife', platform: 'browser', target: 'es2022', minify: true, write: false, charset: 'ascii',
        tsconfig: join(root, 'tsconfig.browser.json'), logLevel: 'warning',
      })
      return { contents: outputFiles[0].text, loader: 'text', watchFiles: [entry] }
    })
  },
}

const tsc = config => new Promise((ok, no) => {
  spawn(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', config], { cwd: root, stdio: 'inherit' })
    .on('exit', code => (code ? no(new Error(`${config} does not compile`)) : ok()))
})

/** Bundles the rewrite worker as a single CJS script string so `new Worker(code, { eval: true })` works inside `tendril` and SEA binaries. */
async function buildWorkerCode() {
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: ['src/rewriter/rewrite-worker.ts'],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    minify: true,
    write: false,
    external: ['./unminify.js', '@vitamin-browser/js-ast'],
    logLevel: 'warning',
  })
  return outputFiles[0].text
}

await rm(join(root, 'dist'), { recursive: true, force: true })
const workerCode = await buildWorkerCode()
await Promise.all([
  tsc('tsconfig.json'),
  tsc('tsconfig.browser.json'),
  build({
    absWorkingDir: root, entryPoints: { viewer: 'src/client/embed.ts' }, outdir: 'dist/client', bundle: true, format: 'esm', platform: 'browser',
    target: 'es2022', loader: { '.css': 'text' }, minify: true, plugins: [runtimePlugin, reducerPlugin], tsconfig: 'tsconfig.browser.json', logLevel: 'warning',
  }),
  build({
    absWorkingDir: root,
    entryPoints: { companion: 'src/companion/share.ts' },
    outdir: 'dist/companion',
    outExtension: { '.js': '.mjs' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    minify: false,
    external: ['playwright', '@playwright/test', 'bufferutil', 'utf-8-validate', '@vitamin-browser/js-ast', '../rewriter/unminify.js'],
    define: { __CB_WORKER_CODE__: JSON.stringify(workerCode) },
    banner: { js: "import { createRequire as __cbRequire } from 'node:module'; const require = __cbRequire(import.meta.url);" },
    logLevel: 'warning',
  }),
])
await copyFile(join(root, 'src/client/viewer.d.ts'), join(root, 'dist/client/viewer.d.ts'))
