import { Array, Data, Effect, Option } from 'effect'
import { createRequire } from 'node:module'
import { basename } from 'node:path'
import ts from 'typescript'

const moduleOf = (name: string): string =>
  Bun.fileURLToPath(new URL(`./${name}.ts`, import.meta.url))

export const pageEntry = moduleOf('HostPage')

export const machineEntry = moduleOf('Host')

export const posixPath: Bun.BunPlugin = {
  name: 'posix-path',
  setup: (build) => {
    build.onResolve({ filter: /^(node:)?path$/ }, () => ({
      path: Bun.resolveSync('pathe', import.meta.dir),
    }))
  },
}

export const oneUri: Bun.BunPlugin = {
  name: 'one-uri',
  setup: (build) => {
    build.onResolve({ filter: /^vscode-uri$/ }, () => ({
      path: createRequire(import.meta.url).resolve('vscode-uri'),
    }))
  },
}

export const pageFacts: Readonly<Record<string, string>> = {
  'process.platform': JSON.stringify('browser'),
  'process.version': JSON.stringify('v22.0.0'),
}

export const peers: ReadonlyArray<string> = ['effect', 'effect/*']

export class EntryNotBuilt extends Data.TaggedError('EntryNotBuilt')<{
  readonly entry: string
  readonly said: ReadonlyArray<string>
}> {}

const saidBy = (cause: unknown): ReadonlyArray<string> =>
  cause instanceof AggregateError ? cause.errors.map(String) : [String(cause)]

const built = (entry: string, config: Bun.BuildConfig): Effect.Effect<Bun.BuildOutput, EntryNotBuilt> =>
  Effect.tryPromise({
    try: () => Bun.build(config),
    catch: (cause) => new EntryNotBuilt({ entry, said: saidBy(cause) }),
  })

export const bundledForPage = (
  entries: ReadonlyArray<string>,
  minify: boolean,
  outside: ReadonlyArray<string>,
): Effect.Effect<Bun.BuildOutput, EntryNotBuilt> =>
  built(entries.join(' '), {
    entrypoints: [...entries],
    target: 'browser',
    format: 'esm',
    minify,
    metafile: true,
    external: [...outside],
    plugins: [posixPath, oneUri],
    define: { ...pageFacts },
  })

export const pageEntryBuilt = (minify: boolean): Effect.Effect<Bun.BuildOutput, EntryNotBuilt> =>
  bundledForPage([pageEntry], minify, peers)

export const machineEntryBuilt = (minify: boolean): Effect.Effect<Bun.BuildOutput, EntryNotBuilt> =>
  built(machineEntry, {
    entrypoints: [machineEntry],
    target: 'node',
    format: 'esm',
    minify,
    metafile: true,
    external: [...peers],
    plugins: [oneUri],
  })

export interface ShippedFile {
  readonly name: string
  readonly contents: Blob | string
}

const shippedNames: ReadonlyArray<readonly [module: string, file: string]> = [
  ['HostContract', 'host-contract'],
  ['Host', 'host'],
  ['HostPage', 'host-page'],
]

export const shippedName = (module: string): string =>
  Option.getOrElse(
    Option.map(
      Array.findFirst(shippedNames, ([named]) => named === module),
      ([, file]) => file,
    ),
    () => module,
  )

const shippedSpecifiers = (text: string): string =>
  shippedNames.reduce(
    (written, [module, file]) =>
      written.replaceAll(`'./${module}'`, `'./${file}'`).replaceAll(`"./${module}"`, `"./${file}"`),
    text,
  )

export const declarationsOf = (module: string): Effect.Effect<string, EntryNotBuilt> =>
  Effect.tryPromise({
    try: () => Bun.file(moduleOf(module)).text(),
    catch: (cause) => new EntryNotBuilt({ entry: module, said: saidBy(cause) }),
  }).pipe(
    Effect.map((text) =>
      ts.transpileDeclaration(text, {
        fileName: `${module}.ts`,
        reportDiagnostics: true,
        compilerOptions: {
          module: ts.ModuleKind.Preserve,
          target: ts.ScriptTarget.ES2021,
          strict: true,
        },
      }),
    ),
    Effect.flatMap((output) =>
      Array.match(output.diagnostics ?? [], {
        onEmpty: () => Effect.succeed(shippedSpecifiers(output.outputText)),
        onNonEmpty: (faults) =>
          Effect.fail(
            new EntryNotBuilt({
              entry: module,
              said: faults.map((fault) => ts.flattenDiagnosticMessageText(fault.messageText, ' ')),
            }),
          ),
      }),
    ),
  )

const bundleShipped = (output: Bun.BuildOutput, file: string): ReadonlyArray<ShippedFile> =>
  output.outputs.map(
    (artifact): ShippedFile => ({
      name: artifact.kind === 'entry-point' ? `${file}.js` : basename(artifact.path),
      contents: artifact,
    }),
  )

export const entriesShipped: Effect.Effect<ReadonlyArray<ShippedFile>, EntryNotBuilt> = Effect.all([
  machineEntryBuilt(false).pipe(Effect.map((output) => bundleShipped(output, shippedName('Host')))),
  pageEntryBuilt(false).pipe(Effect.map((output) => bundleShipped(output, shippedName('HostPage')))),
  Effect.forEach(shippedNames, ([module, file]) =>
    declarationsOf(module).pipe(Effect.map((text): ShippedFile => ({ name: `${file}.d.ts`, contents: text }))),
  ),
]).pipe(Effect.map((groups) => groups.flat()))
