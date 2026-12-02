import { Array, Effect, Option } from 'effect'
import { type Location } from '@athrio/loom-ast/LoomCorpusAst'
import { LoomCorpusAstBuilder, type Source } from '#ast/LoomCorpusAstBuilder'
import { declaredIn, declaredKindsOf } from '#ast/DeclaredKinds'
import { type Declared } from '#ast/LoomDocumentBuilder'

const heldTexts = (looms: ReadonlyMap<Location, string>): Source => ({
  read: (asked) =>
    Effect.succeed(Option.getOrElse(Option.fromNullishOr(looms.get(asked)), () => '')),
  list: Option.none(),
})

export const tropesDeclared = (
  looms: ReadonlyMap<Location, string>,
): Effect.Effect<Declared, never, LoomCorpusAstBuilder> =>
  LoomCorpusAstBuilder.pipe(
    Effect.flatMap((builder) =>
      Effect.forEach(Array.fromIterable(looms.keys()), (path) =>
        builder
          .build(heldTexts(looms), path)
          .pipe(Effect.map((module) => [path, module] as const)),
      ),
    ),
    Effect.map((built) => declaredIn(declaredKindsOf(new Map(built)))),
  )
