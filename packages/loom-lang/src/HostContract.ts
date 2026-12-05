import type { Effect, Layer, Option, Ref } from 'effect'
import type { YieldableError } from 'effect/Cause'
import * as Reading from '#ast/LoomCorpusAstBuilder'
import * as Source from './WorkspaceSource'
import * as Tropes from './TropePackages'
import * as Cache from './LoomDiskCache'
import * as Services from './HostServices'
import { presented } from './ContractNames'

export type Location = string

export interface WorkspaceSource {
  readonly key: 'WorkspaceSource'
}

export interface WorkspaceSettings {
  readonly key: 'WorkspaceSettings'
}

export interface TropeShelf {
  readonly key: 'TropeShelf'
}

export interface LoomDiskCache {
  readonly key: 'LoomDiskCache'
}

export interface TypeScriptCompilers {
  readonly key: 'TypeScriptCompilers'
}

export interface LanguageServices {
  readonly key: 'LanguageServices'
}

export interface ServerFiles {
  readonly key: 'ServerFiles'
}

export type Hosted =
  | WorkspaceSource
  | WorkspaceSettings
  | TropeShelf
  | LoomDiskCache
  | TypeScriptCompilers
  | LanguageServices
  | ServerFiles

export interface ReadError extends YieldableError {
  readonly _tag: 'ReadError'
  readonly path: Location
  readonly cause: unknown
}

export const ReadError: new (args: {
  readonly path: Location
  readonly cause: unknown
}) => ReadError = Reading.ReadError

export interface WorkspaceData {
  readonly manifest?: unknown
  readonly looms: Readonly<Record<Location, string>>
  readonly relations?: ReadonlyArray<unknown>
}

export interface HostStorage {
  readonly open: (workspace: Location) => Effect.Effect<WorkspaceData, ReadError>
  readonly read: (loom: Location) => Effect.Effect<string, ReadError>
}

export interface LocationRule {
  readonly workspaceOf: (location: Location) => Option.Option<Location>
  readonly locationOf: (address: string) => Location
  readonly addressOf: (loom: Location) => string
}

export type CarriedTropes = Readonly<Record<string, Readonly<Record<string, string>>>>

export const HostSource = (
  storage: HostStorage,
  rule: LocationRule,
): Layer.Layer<WorkspaceSource | WorkspaceSettings> => presented(Source.HostSource(storage, rule))

export const beneath: (address: string) => LocationRule = Source.beneath

export const storageInMemory: (
  held: Ref.Ref<ReadonlyMap<Location, WorkspaceData>>,
) => HostStorage = Source.storageInMemory

export const InMemorySource = (
  address: string,
  held: Ref.Ref<ReadonlyMap<Location, WorkspaceData>>,
): Layer.Layer<WorkspaceSource | WorkspaceSettings> =>
  presented(Source.InMemorySource(address, held))

export const TropeShelf: {
  readonly carried: (tropes: CarriedTropes) => Layer.Layer<TropeShelf>
  readonly none: Layer.Layer<TropeShelf>
} = {
  carried: (tropes) => presented(Tropes.TropeShelf.carried(tropes)),
  none: presented(Tropes.TropeShelf.none),
}

export const LoomDiskCache: { readonly none: Layer.Layer<LoomDiskCache> } = {
  none: presented(Cache.LoomDiskCache.none),
}

export const TypeScriptCompilers: { readonly none: Layer.Layer<TypeScriptCompilers> } = {
  none: presented(Services.TypeScriptCompilers.none),
}

export const LanguageServices: { readonly builtIn: Layer.Layer<LanguageServices> } = {
  builtIn: presented(Services.LanguageServices.builtIn),
}

export const ServerFiles: { readonly none: Layer.Layer<ServerFiles> } = {
  none: presented(Services.ServerFiles.none),
}
