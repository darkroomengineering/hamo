// Library build: ESM bundles (.mjs + sourcemaps) and bundled-per-entry .d.ts into dist/.
// Usage: bun scripts/build.ts [--watch]
import { watch } from 'node:fs'
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve } from 'node:path'

const root = resolve(import.meta.dir, '..')
const srcDir = join(root, 'packages/react')
const outDir = join(root, 'dist')

// Output name -> source entry. Bun derives an entry's output name from its file
// name, so entries whose file name differs from the wanted name (hamo, scroll-trigger)
// are built from a generated copy placed next to the source at <name>.ts.
const entries = {
  hamo: 'index.ts',
  'scroll-trigger': 'scroll-trigger/index.ts',
  'scroll-trigger/debugger': 'scroll-trigger/debugger.ts',
} as const

const entryFiles = Object.entries(entries).map(([name, file]) => {
  const generated = name !== file.replace(/\.ts$/, '')
  return {
    path: join(srcDir, `${name}.ts`),
    source: join(srcDir, file),
    generated,
  }
})
const generatedPaths = new Set(
  entryFiles.filter((e) => e.generated).map((e) => e.path)
)

const createGeneratedEntries = () =>
  Promise.all(
    entryFiles
      .filter((e) => e.generated)
      .map(async (e) => {
        // Re-point relative specifiers so the copy behaves like the original entry.
        const code = (await readFile(e.source, 'utf8')).replace(
          /(from\s+['"])(\.\.?\/[^'"]*)(['"])/g,
          (_, pre: string, spec: string, post: string) => {
            const rel = relative(
              dirname(e.path),
              resolve(dirname(e.source), spec)
            )
            return `${pre}${rel.startsWith('.') ? rel : `./${rel}`}${post}`
          }
        )
        await writeFile(e.path, code)
      })
  )

const shared = {
  entrypoints: entryFiles.map((e) => e.path),
  root: srcDir,
  target: 'browser',
  packages: 'external', // react, lenis, nanoevents stay bare imports
  splitting: true, // scroll-trigger code shared by both entries lives in one chunk
  sourcemap: 'linked',
  keepNames: true,
} satisfies Partial<Bun.BuildConfig>

const fail = (what: string, logs: unknown[]): never => {
  for (const log of logs) console.error(String(log))
  throw new Error(`${what} failed`)
}

async function build() {
  const started = performance.now()
  await rm(outDir, { recursive: true, force: true })
  await createGeneratedEntries()
  const dtsDir = join(outDir, '.dts')
  try {
    const js = await Bun.build({
      ...shared,
      outdir: outDir,
      banner: '"use client";',
      naming: { entry: '[dir]/[name].mjs', chunk: '[name]-[hash].mjs' },
    })
    if (!js.success) fail('JS build', js.logs)

    // --dts type-checks the entries first and writes the declarations next to the JS it
    // builds; keep only the declarations (default naming gives .d.ts, not .d.mts).
    const dts = await Bun.build({ ...shared, outdir: dtsDir, dts: true })
    if (!dts.success) fail('declaration build', dts.logs)
    for (const out of dts.outputs) {
      if (out.kind !== 'declaration') continue
      const target = join(outDir, relative(dtsDir, out.path))
      await mkdir(dirname(target), { recursive: true })
      await cp(out.path, target)
    }
  } finally {
    await rm(dtsDir, { recursive: true, force: true })
    await Promise.all([...generatedPaths].map((p) => rm(p, { force: true })))
  }
  const files = (await readdir(outDir, { recursive: true })).length
  console.log(
    `built ${files} files in ${Math.round(performance.now() - started)}ms`
  )
}

if (process.argv.includes('--watch')) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = false
  let again = false
  const run = async () => {
    if (running) {
      again = true
      return
    }
    running = true
    try {
      await build()
    } catch (error) {
      console.error(error)
    }
    running = false
    if (again) {
      again = false
      void run()
    }
  }
  watch(srcDir, { recursive: true }, (_, file) => {
    // The build creates and removes the generated entries; reacting to them would loop.
    if (!file || generatedPaths.has(join(srcDir, file))) return
    clearTimeout(timer)
    timer = setTimeout(run, 50)
  })
  console.log(`watching ${relative(root, srcDir)}`)
  await run()
} else {
  await build()
}
