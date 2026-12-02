import { Context, Effect, Layer, Option } from 'effect'
import { type Location, type LoomModule } from '@athrio/loom-ast/LoomCorpusAst'
import { type Source } from '#ast/LoomCorpusAstBuilder'
import { type BuildSettings } from './WorkspaceSettings'
import { type Declared } from '#ast/LoomDocumentBuilder'

export const declaredKey = (declared: Declared): string => JSON.stringify(declared)

export interface Built {
  readonly module: LoomModule
  readonly builtAs: string
}

export interface LoomDiskCacheApi {
  readonly recalled: (
    source: Source,
    path: Location,
    settings: BuildSettings,
  ) => Effect.Effect<Option.Option<Built>>
  readonly keep: (saved: Source, settings: BuildSettings, built: Built) => Effect.Effect<void>
}

export class LoomDiskCache extends Context.Service<LoomDiskCache>()('LoomDiskCache', {
  make: Effect.die('LoomDiskCache must be provided by an environment') as Effect.Effect<LoomDiskCacheApi>,
}) {
  static readonly layer = Layer.effect(this, this.make)

  static readonly none = Layer.succeed(this, {
    recalled: () => Effect.succeed(Option.none<Built>()),
    keep: () => Effect.void,
  })
}
