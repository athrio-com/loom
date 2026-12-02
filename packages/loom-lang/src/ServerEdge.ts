import type { Effect, Layer, Option } from 'effect'
import type { Connection, LanguageServer } from '@volar/language-server'
import type { URI } from 'vscode-uri'
import type { TypescriptSdkApi } from '@athrio/loom-lang-services/LanguageService'
import type { ServicesOf } from './LoomLanguagePlugin'
import type { LanguagePackages } from './LanguagePackages'
import type { TropePackages } from './TropePackages'
import type { WorkspaceSource } from './WorkspaceSource'
import type { WorkspaceSettings } from './WorkspaceSettings'
import type { LoomDiskCache } from './LoomDiskCache'

export type RunPromise = (effect: Effect.Effect<void, Error>) => Promise<void>

export type Platform =
  | LanguagePackages
  | TropePackages
  | WorkspaceSource
  | WorkspaceSettings
  | LoomDiskCache

export interface ServerEdge {
  readonly platform: Layer.Layer<Platform>
  readonly connection: () => Connection
  readonly serverOver: (connection: Connection) => LanguageServer
  readonly typescriptFor: (options: unknown, run: RunPromise) => Effect.Effect<TypescriptSdkApi>
  readonly servicesOf: ServicesOf
  readonly workspaceOfFile: (uri: URI) => Option.Option<string>
  readonly modifiedAt: (uri: URI) => Option.Option<number>
  readonly fallbackFolder: () => string
}
