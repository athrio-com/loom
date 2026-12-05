import type { Effect, Layer, Scope } from 'effect'
import type {
  Hosted,
  LanguageServices,
  LoomDiskCache,
  ServerFiles,
  TypeScriptCompilers,
} from './HostContract'
import { presented, presentedEffect } from './ContractNames'
import * as Kit from './PageKit'
import { serve } from './LoomServer'

export * from './HostContract'

export const PageKit: Layer.Layer<
  LanguageServices | TypeScriptCompilers | ServerFiles | LoomDiskCache
> = presented(Kit.PageKit)

export const serveOverPort = (port: MessagePort): Effect.Effect<void, never, Hosted | Scope.Scope> =>
  presentedEffect(serve(Kit.connectionOverPort(port)))
