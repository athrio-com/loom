import { Context, Data, Effect, Layer, Option, Result } from 'effect'
import type { Connection, LanguageServer } from '@volar/language-server'
import { createServerBase } from '@volar/language-server/lib/server'
import type { TypescriptSdkApi } from '@athrio/loom-lang-services/LanguageService'
import { LoomLanguage } from '@athrio/loom-lang-services/LoomLanguage'
import { ProseLanguage } from '@athrio/loom-lang-services/ProseLanguage'
import { type Location } from '@athrio/loom-ast/LoomCorpusAst'
import { inWords } from '#ast/LoomFailure'
import type { ServicesOf } from './LoomLanguagePlugin'
import type { LoomDiskCache } from './LoomDiskCache'
import type { TropeShelf } from './TropePackages'
import type { WorkspaceSettings } from './WorkspaceSettings'
import type { WorkspaceSource } from './WorkspaceSource'

export type Hosted =
  | WorkspaceSource
  | WorkspaceSettings
  | TropeShelf
  | LoomDiskCache
  | TypeScriptCompilers
  | LanguageServices
  | ServerFiles

export type RunPromise = (effect: Effect.Effect<void, Error>) => Promise<void>

export interface TypeScriptCompilersApi {
  readonly sdkFor: (options: unknown, run: RunPromise) => Effect.Effect<TypescriptSdkApi>
}

export class TypeScriptNotProvided extends Data.TaggedError('TypeScriptNotProvided')<{}> {}

const noCompilers: TypescriptSdkApi = {
  classic: () => Result.fail(inWords(new TypeScriptNotProvided())),
  fetched: {
    version: '',
    executable: '',
    fetch: () => Promise.reject(inWords(new TypeScriptNotProvided())),
  },
}

export class TypeScriptCompilers extends Context.Service<TypeScriptCompilers>()(
  'TypeScriptCompilers',
  {
    make: Effect.die('TypeScriptCompilers must be provided by a host') as Effect.Effect<TypeScriptCompilersApi>,
  },
) {
  static readonly layer = Layer.effect(this, this.make)

  static readonly none = Layer.succeed(this, { sdkFor: () => Effect.succeed(noCompilers) })
}

export interface LanguageServicesApi {
  readonly servicesOf: ServicesOf
}

export class LanguageServices extends Context.Service<LanguageServices>()('LanguageServices', {
  make: Effect.die('LanguageServices must be provided by a host') as Effect.Effect<LanguageServicesApi>,
}) {
  static readonly layer = Layer.effect(this, this.make)

  static readonly builtIn = Layer.succeed(this, {
    servicesOf: () => Effect.succeed([LoomLanguage, ProseLanguage]),
  })
}

export interface ServerFilesApi {
  readonly serverOver: (connection: Connection) => LanguageServer
  readonly fallbackFolder: Option.Option<Location>
}

export class ServerFiles extends Context.Service<ServerFiles>()('ServerFiles', {
  make: Effect.die('ServerFiles must be provided by a host') as Effect.Effect<ServerFilesApi>,
}) {
  static readonly layer = Layer.effect(this, this.make)

  static readonly none = Layer.succeed(this, {
    serverOver: (connection) =>
      createServerBase(connection, {
        timer: { setImmediate: (callback, ...args) => void setTimeout(callback, 0, ...args) },
      }),
    fallbackFolder: Option.none(),
  })
}
