import { Effect, Layer, Option } from 'effect'
import { createRequire } from 'node:module'
import { LanguagePackages, type PackageLoader, packagesWith } from './LanguagePackages'

const loadedFromStore: PackageLoader = (workspace, languages) =>
  Effect.promise(() =>
    Promise.all([
      import('@athrio/loom-lang-services/Runtime'),
      import('@athrio/loom-lang-services/LanguageLoader'),
    ]),
  ).pipe(
    Effect.flatMap(([{ installHostRuntime }, { loadActive }]) =>
      Effect.sync(() => {
        ;(globalThis as { require?: unknown }).require ??= createRequire(import.meta.url)
        installHostRuntime()
      }).pipe(Effect.andThen(loadActive(languages, workspace))),
    ),
  )

export const LanguagePackagesFromStore = Layer.effect(
  LanguagePackages,
  packagesWith(Option.some(loadedFromStore)),
)
