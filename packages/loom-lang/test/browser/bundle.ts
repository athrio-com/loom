import { Effect } from 'effect'
import { isBuiltin } from 'node:module'
import { relative, resolve } from 'node:path'
import vm from 'node:vm'

export type Reached = { readonly module: string; readonly from: string }

export const builtIn = (name: string): boolean =>
  name.startsWith('node:') || name.startsWith('bun:') || isBuiltin(name)

export const reachedIn = (account: Bun.BuildMetafile, root: string): ReadonlyArray<Reached> =>
  Object.entries(account.inputs)
    .filter(([file]) => !builtIn(file))
    .flatMap(([file, input]) =>
      input.imports
        .filter((found) => builtIn(found.path))
        .map((found): Reached => ({ module: found.path, from: relative(root, resolve(file)) })),
    )

const noImport = (name: string): Promise<never> =>
  Promise.reject(new Error(`the bundle asks to import ${name}, and a bundle holds all it needs`))

export const loadedInPage = (
  code: string,
  globals: Readonly<Record<string, unknown>> = {},
): Effect.Effect<object> =>
  Effect.gen(function* () {
    const module = new vm.SourceTextModule(code, {
      context: vm.createContext({ TextEncoder, TextDecoder, ...globals }),
    })
    yield* Effect.promise(() => module.link(noImport))
    yield* Effect.promise(() => module.evaluate())
    return module.namespace
  })
