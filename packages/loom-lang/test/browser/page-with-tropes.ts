import { Effect, Option } from 'effect'
import { defaultAnchorDelims } from '@athrio/loom-ast/LoomTokens'
import { LoomCorpusAstBuilder, type LoomModule } from '@athrio/loom-lang/browser'
import { tropesDeclared } from '@athrio/loom-lang/TropesInPage'

export const moduleWithTropes = (
  path: string,
  text: string,
  tropes: Readonly<Record<string, string>>,
): Promise<LoomModule> =>
  Effect.runPromise(
    Effect.all([LoomCorpusAstBuilder, tropesDeclared(new Map(Object.entries(tropes)))]).pipe(
      Effect.flatMap(([builder, declared]) =>
        builder.build(
          { read: () => Effect.succeed(text), list: Option.none() },
          path,
          defaultAnchorDelims,
          undefined,
          {},
          declared,
        ),
      ),
      Effect.provide(LoomCorpusAstBuilder.layer),
    ),
  )
