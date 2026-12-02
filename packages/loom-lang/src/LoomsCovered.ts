import { Effect } from 'effect'
import { statSync } from 'node:fs'
import { LoomConfig } from '@athrio/loom-config/LoomConfig'
import { ReadError } from '#ast/LoomCorpusAstBuilder'
import { loomsIn, projectIn, type Path } from './LoomProject'

export const loomsCoveredBy = (
  path: Path,
): Effect.Effect<ReadonlyArray<Path>, ReadError, LoomConfig> =>
  Effect.try({
    try: () => statSync(path),
    catch: (cause) => new ReadError({ path, cause }),
  }).pipe(
    Effect.flatMap((stats) =>
      stats.isDirectory()
        ? LoomConfig.use((config) =>
            Effect.map(config.resolve(path), (resolved) => loomsIn(path, projectIn(resolved))),
          )
        : Effect.succeed<ReadonlyArray<Path>>([path]),
    ),
  )
