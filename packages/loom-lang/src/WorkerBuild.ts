import { Data, Effect } from 'effect'
import { createRequire } from 'node:module'

export const workerEntry = Bun.fileURLToPath(new URL('./worker.ts', import.meta.url))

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

export class WorkerNotBuilt extends Data.TaggedError('WorkerNotBuilt')<{
  readonly said: ReadonlyArray<string>
}> {}

const saidBy = (cause: unknown): ReadonlyArray<string> =>
  cause instanceof AggregateError ? cause.errors.map(String) : [String(cause)]

export const bundledForPage = (
  entries: ReadonlyArray<string>,
  minify: boolean,
): Effect.Effect<Bun.BuildOutput, WorkerNotBuilt> =>
  Effect.tryPromise({
    try: () =>
      Bun.build({
        entrypoints: [...entries],
        target: 'browser',
        format: 'esm',
        minify,
        metafile: true,
        plugins: [posixPath, oneUri],
        define: { ...pageFacts },
      }),
    catch: (cause) => new WorkerNotBuilt({ said: saidBy(cause) }),
  })

export const workerBuilt = (minify: boolean): Effect.Effect<Bun.BuildOutput, WorkerNotBuilt> =>
  bundledForPage([workerEntry], minify)
