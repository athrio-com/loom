import { Array, Context, Data, Effect, Layer, Option, Ref } from 'effect'
import { type Location, type LoomModule } from '@athrio/loom-ast/LoomCorpusAst'
import { LoomCorpusAstBuilder, ReadError, type Source } from '#ast/LoomCorpusAstBuilder'
import {
  type Declarations,
  declarationsOf,
  declaredKindsOf,
  noDeclarations,
} from '#ast/DeclaredKinds'
import { WorkspaceSource } from './WorkspaceSource'
import { WorkspaceSettings } from './WorkspaceSettings'

export interface TropePackagesApi {
  readonly kindsFor: (loom: Location) => Effect.Effect<Declarations>
}

export interface InstalledTropes {
  readonly key: string
  readonly looms: Effect.Effect<ReadonlyMap<Location, string>>
}

export type TropeShelf = (workspace: Location, tropes: ReadonlyArray<string>) => InstalledTropes

export const noShelf: TropeShelf = () => ({ key: '', looms: Effect.succeed(new Map()) })

const heldIn = (looms: ReadonlyMap<Location, string>): Source => ({
  read: (path) =>
    Option.match(Option.fromNullishOr(looms.get(path)), {
      onSome: Effect.succeed,
      onNone: () => Effect.fail(new ReadError({ path, cause: 'no such trope loom' })),
    }),
  list: Option.none(),
})

export class TropeRefused extends Data.TaggedError('TropeRefused')<{
  readonly module: Location
  readonly reason: string
}> {}

export const tropesWith = (
  shelf: TropeShelf,
): Effect.Effect<
  TropePackagesApi,
  never,
  WorkspaceSource | WorkspaceSettings | LoomCorpusAstBuilder
> =>
  Effect.gen(function* () {
    const source = yield* WorkspaceSource
    const settings = yield* WorkspaceSettings
    const builder = yield* LoomCorpusAstBuilder
    const kept = yield* Ref.make<ReadonlyMap<string, Declarations>>(new Map())

    const installedKinds = (installed: InstalledTropes): Effect.Effect<Declarations> =>
      installed.looms.pipe(
        Effect.flatMap((looms) =>
          Effect.forEach(Array.fromIterable(looms.keys()), (path) =>
            Effect.option(
              builder
                .build(heldIn(looms), path)
                .pipe(Effect.map((module) => [path, module] as const)),
            ),
          ),
        ),
        Effect.map((pairs): ReadonlyMap<Location, LoomModule> => new Map(Array.getSomes(pairs))),
        Effect.map((modules) => declaredKindsOf(modules)),
        Effect.tap((kinds) =>
          Effect.forEach(
            kinds.refusals,
            (refusal) =>
              Effect.logWarning(
                new TropeRefused({ module: refusal.module, reason: refusal.reason }),
              ),
            { discard: true },
          ),
        ),
        Effect.map(declarationsOf),
      )

    const kindsOf = (
      workspace: Location,
      tropes: ReadonlyArray<string>,
    ): Effect.Effect<Declarations> => {
      const installed = shelf(workspace, tropes)
      const key = JSON.stringify([workspace, installed.key])
      return Ref.get(kept).pipe(
        Effect.flatMap((known) =>
          Option.match(Option.fromNullishOr(known.get(key)), {
            onSome: (kinds) => Effect.succeed(kinds),
            onNone: () =>
              installedKinds(installed).pipe(
                Effect.tap((kinds) => Ref.update(kept, (was) => new Map(was).set(key, kinds))),
              ),
          }),
        ),
      )
    }

    const kindsFor = (loom: Location): Effect.Effect<Declarations> =>
      settings.resolve(loom).pipe(
        Effect.flatMap(({ tropes }) =>
          Option.match(Option.filter(Option.fromNullishOr(tropes), Array.isReadonlyArrayNonEmpty), {
            onNone: () => Effect.succeed(noDeclarations),
            onSome: (installed) => kindsOf(source.workspaceOf(loom), installed),
          }),
        ),
      )

    const packages: TropePackagesApi = { kindsFor }
    return packages
  })

export class TropePackages extends Context.Service<TropePackages>()('TropePackages', {
  make: tropesWith(noShelf),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(LoomCorpusAstBuilder.layer),
  )
}
