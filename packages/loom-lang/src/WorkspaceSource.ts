import {
  Array,
  Context,
  Data,
  Deferred,
  Effect,
  Layer,
  Option,
  Redacted,
  Ref,
  Schema,
} from 'effect'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { URI } from 'vscode-uri'
import {
  type WorkspaceManifest,
  WorkspaceManifestSchema,
} from '@athrio/loom-config/WorkspaceManifest'
import { type Location } from '@athrio/loom-ast/LoomCorpusAst'
import { ReadError } from '#ast/LoomCorpusAstBuilder'
import { type KeptRelation, KeptRelationSchema } from '#ast/Relations'
import { LoomDiskCache } from './LoomDiskCache'
import {
  settingsOfManifest,
  WorkspaceSettings,
  type WorkspaceSettingsApi,
} from './WorkspaceSettings'

export interface Workspace {
  readonly location: Location
  readonly manifest: Option.Option<WorkspaceManifest>
  readonly looms: ReadonlyMap<Location, string>
  readonly relations: ReadonlyArray<KeptRelation>
}

export class RelationsNotKept extends Data.TaggedError('RelationsNotKept')<{
  readonly workspace: Location
  readonly cause: unknown
}> {}

export class StorageTakesNoWrite extends Data.TaggedError('StorageTakesNoWrite')<{
  readonly workspace: Location
}> {}

export interface KeptFile {
  readonly file: Location
  readonly text: string
}

export type PlaceOf = (loom: Location, sink: string) => Location

export interface WorkspaceSourceApi {
  readonly open: (workspace: Location) => Effect.Effect<Workspace, ReadError>
  readonly read: (loom: Location) => Effect.Effect<string, ReadError>
  readonly corpusOf: (loom: Location) => Effect.Effect<ReadonlyArray<Location>>
  readonly workspaceOf: (loom: Location) => Location
  readonly placesOf: (looms: ReadonlyArray<Location>) => Effect.Effect<PlaceOf>
  readonly locationOf: (uri: URI) => Location
  readonly uriOf: (loom: Location) => URI
  readonly relist: (loom: Location, held: boolean) => Effect.Effect<void>
  readonly close: (workspace: Location) => Effect.Effect<void>
  readonly keptRelationsOf: (loom: Location) => Effect.Effect<ReadonlyArray<KeptRelation>>
  readonly keepRelations: (
    loom: Location,
    relations: ReadonlyArray<KeptRelation>,
  ) => Effect.Effect<void, RelationsNotKept | StorageTakesNoWrite>
  readonly relationsFileOf: (
    loom: Location,
    relations: ReadonlyArray<KeptRelation>,
  ) => Option.Option<KeptFile>
}

export class WorkspaceSource extends Context.Service<WorkspaceSource>()('WorkspaceSource', {
  make: Effect.die('WorkspaceSource must be provided by an environment') as Effect.Effect<WorkspaceSourceApi>,
}) {
  static readonly layer = Layer.effect(this, this.make)
}

export const WorkspaceJson = Schema.Struct({
  contract: Schema.Number,
  manifest: Schema.optional(WorkspaceManifestSchema),
  looms: Schema.Record(Schema.String, Schema.String),
  relations: Schema.optional(Schema.Array(KeptRelationSchema)),
})

const fetchText = (
  client: HttpClient.HttpClient,
  key: Redacted.Redacted<string>,
  url: string,
): Effect.Effect<string, ReadError> =>
  HttpClient.filterStatusOk(client)
    .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.bearerToken(key)))
    .pipe(
      Effect.flatMap((response) => response.text),
      Effect.mapError((cause) => new ReadError({ path: url, cause })),
    )

const workspaceFrom = (url: string, text: string): Effect.Effect<Workspace, ReadError> =>
  Effect.try({
    try: () => JSON.parse(text) as unknown,
    catch: (cause) => new ReadError({ path: url, cause }),
  }).pipe(
    Effect.flatMap((json) =>
      Schema.decodeUnknownEffect(WorkspaceJson)(json).pipe(
        Effect.mapError((cause) => new ReadError({ path: url, cause })),
      ),
    ),
    Effect.map((decoded) => ({
      location: url,
      manifest: Option.fromNullishOr(decoded.manifest),
      looms: new Map(Object.entries(decoded.looms)),
      relations: decoded.relations ?? [],
    })),
  )

export interface StorageReaderApi {
  readonly read: (address: string) => Effect.Effect<string, ReadError>
}

export class StorageReader extends Context.Service<StorageReader>()('StorageReader', {
  make: Effect.die('StorageReader must be provided by an environment') as Effect.Effect<StorageReaderApi>,
}) {
  static readonly layer = Layer.effect(this, this.make)
}

export const storageOverHttp = (
  key: Redacted.Redacted<string>,
): Layer.Layer<StorageReader, never, HttpClient.HttpClient> =>
  Layer.effect(
    StorageReader,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      const reader: StorageReaderApi = { read: (address) => fetchText(client, key, address) }
      return reader
    }),
  )

const firstStepBeneath = (storage: string, location: Location): Option.Option<string> =>
  location.startsWith(`${storage}/`)
    ? Option.filter(
        Array.head(location.slice(storage.length + 1).split('/')),
        (step) => step !== '',
      )
    : Option.none()

const workspaceBeneath = (storage: string, location: Location): Location =>
  Option.match(firstStepBeneath(storage, location), {
    onNone: () => location,
    onSome: (step) => `${storage}/${step}`,
  })

export interface OpenedWorkspace {
  readonly looms: ReadonlyArray<Location>
  readonly relations: ReadonlyArray<KeptRelation>
  readonly manifest: Option.Option<WorkspaceManifest>
}

export class RemoteWorkspaces extends Context.Service<RemoteWorkspaces>()('RemoteWorkspaces', {
  make: Effect.gen(function* () {
    const opened = yield* Ref.make<ReadonlyMap<Location, OpenedWorkspace>>(new Map())
    return {
      keptOf: (workspace: Location): Effect.Effect<Option.Option<OpenedWorkspace>> =>
        Ref.get(opened).pipe(Effect.map((all) => Option.fromNullishOr(all.get(workspace)))),
      keep: (workspace: Location, kept: OpenedWorkspace): Effect.Effect<void> =>
        Ref.update(opened, (all) => new Map(all).set(workspace, kept)),
      update: (
        workspace: Location,
        change: (kept: OpenedWorkspace) => OpenedWorkspace,
      ): Effect.Effect<void> =>
        Ref.update(opened, (all) =>
          Option.match(Option.fromNullishOr(all.get(workspace)), {
            onNone: () => all,
            onSome: (kept) => new Map(all).set(workspace, change(kept)),
          }),
        ),
      forget: (workspace: Location): Effect.Effect<void> =>
        Ref.update(opened, (all) => new Map([...all].filter(([key]) => key !== workspace))),
    }
  }),
}) {
  static readonly layer = Layer.effect(this, this.make)
}

const relisted = (
  looms: ReadonlyArray<Location>,
  loom: Location,
  held: boolean,
): ReadonlyArray<Location> =>
  held ? Array.dedupe([...looms, loom]) : looms.filter((listed) => listed !== loom)

export const RemoteSource = (
  url: string,
): Layer.Layer<WorkspaceSource, never, RemoteWorkspaces | StorageReader> =>
  Layer.effect(
    WorkspaceSource,
    Effect.gen(function* () {
      const reader = yield* StorageReader
      const workspaces = yield* RemoteWorkspaces
      const storage = url.replace(/\/+$/, '')
      const workspaceOf = (location: Location): Location => workspaceBeneath(storage, location)
      const keptOf = (loom: Location): Effect.Effect<Option.Option<OpenedWorkspace>> =>
        workspaces.keptOf(workspaceOf(loom))
      const read = (loom: Location): Effect.Effect<string, ReadError> => reader.read(loom)
      const source: WorkspaceSourceApi = {
        open: (workspace) =>
          read(workspace).pipe(
            Effect.flatMap((text) => workspaceFrom(workspace, text)),
            Effect.tap((opened) =>
              workspaces.keep(workspaceOf(workspace), {
                looms: Array.fromIterable(opened.looms.keys()),
                relations: opened.relations,
                manifest: opened.manifest,
              }),
            ),
          ),
        read,
        corpusOf: (loom) =>
          keptOf(loom).pipe(
            Effect.map(
              Option.match({
                onNone: (): ReadonlyArray<Location> => [],
                onSome: (kept) => kept.looms,
              }),
            ),
          ),
        workspaceOf,
        placesOf: () => Effect.succeed((_loom, sink) => sink),
        locationOf: (uri) => uri.toString(),
        uriOf: (loom) => URI.parse(loom),
        relist: (loom, held) =>
          workspaces.update(workspaceOf(loom), (kept) => ({
            ...kept,
            looms: relisted(kept.looms, loom, held),
          })),
        close: (workspace) => workspaces.forget(workspaceOf(workspace)),
        keptRelationsOf: (loom) =>
          keptOf(loom).pipe(
            Effect.map(
              Option.match({
                onNone: (): ReadonlyArray<KeptRelation> => [],
                onSome: (kept) => kept.relations,
              }),
            ),
          ),
        keepRelations: (loom) =>
          Effect.fail(new StorageTakesNoWrite({ workspace: workspaceOf(loom) })),
        relationsFileOf: () => Option.none(),
      }
      return source
    }),
  )

export const RemoteSettings: Layer.Layer<
  WorkspaceSettings,
  never,
  WorkspaceSource | RemoteWorkspaces
> = Layer.effect(
  WorkspaceSettings,
  Effect.gen(function* () {
    const source = yield* WorkspaceSource
    const workspaces = yield* RemoteWorkspaces
    const settings: WorkspaceSettingsApi = {
      resolve: (loom) =>
        workspaces
          .keptOf(source.workspaceOf(loom))
          .pipe(
            Effect.map((kept) =>
              settingsOfManifest(Option.flatMap(kept, (opened) => opened.manifest)),
            ),
          ),
      manifest: (workspace) =>
        workspaces.keptOf(source.workspaceOf(workspace)).pipe(
          Effect.flatMap(
            Option.match({
              onSome: (kept) => Effect.succeed(kept.manifest),
              onNone: () => source.open(workspace).pipe(Effect.map((opened) => opened.manifest)),
            }),
          ),
        ),
    }
    return settings
  }),
)

export const RemoteEnvironment = (
  url: string,
): Layer.Layer<WorkspaceSource | WorkspaceSettings | LoomDiskCache, never, StorageReader> =>
  Layer.mergeAll(
    RemoteSettings.pipe(Layer.provideMerge(RemoteSource(url))),
    LoomDiskCache.none,
  ).pipe(Layer.provide(RemoteWorkspaces.layer))

export const PortRequest = Schema.Struct({ id: Schema.Number, address: Schema.String })
export type PortRequest = typeof PortRequest.Type

export const PortReply = Schema.Struct({
  id: Schema.Number,
  status: Schema.Number,
  text: Schema.String,
})
export type PortReply = typeof PortReply.Type

const portReplyWithin = '30 seconds'

const isSuccess = (status: number): boolean => status >= 200 && status < 300

const replyArrived =
  (waiting: Ref.Ref<ReadonlyMap<number, Deferred.Deferred<PortReply>>>) =>
  (reply: PortReply): Effect.Effect<void> =>
    Ref.get(waiting).pipe(
      Effect.flatMap((all) =>
        Option.match(Option.fromNullishOr(all.get(reply.id)), {
          onNone: () => Effect.void,
          onSome: (deferred) => Effect.asVoid(Deferred.succeed(deferred, reply)),
        }),
      ),
    )

const replyText =
  (address: string) =>
  (reply: PortReply): Effect.Effect<string, ReadError> =>
    isSuccess(reply.status)
      ? Effect.succeed(reply.text)
      : Effect.fail(
          new ReadError({ path: address, cause: `the page answered with status ${reply.status}` }),
        )

export const storageOverPort = (port: MessagePort): Layer.Layer<StorageReader> =>
  Layer.effect(
    StorageReader,
    Effect.gen(function* () {
      const waiting = yield* Ref.make<ReadonlyMap<number, Deferred.Deferred<PortReply>>>(new Map())
      const asked = yield* Ref.make(0)
      const arrived = replyArrived(waiting)
      yield* Effect.sync(() => {
        port.onmessage = (event) =>
          void Effect.runFork(
            Schema.decodeUnknownEffect(PortReply)(event.data).pipe(
              Effect.flatMap(arrived),
              Effect.ignore,
            ),
          )
      })
      const answered = (id: number, address: string): Effect.Effect<PortReply, ReadError> =>
        Deferred.make<PortReply>().pipe(
          Effect.tap((awaited) => Ref.update(waiting, (all) => new Map(all).set(id, awaited))),
          Effect.tap(() =>
            Effect.sync(() => port.postMessage({ id, address } satisfies PortRequest)),
          ),
          Effect.flatMap(Deferred.await),
          Effect.timeoutOrElse({
            duration: portReplyWithin,
            orElse: () =>
              Effect.fail(
                new ReadError({
                  path: address,
                  cause: `the page gave no answer within ${portReplyWithin}`,
                }),
              ),
          }),
          Effect.ensuring(
            Ref.update(waiting, (all) => new Map([...all].filter(([held]) => held !== id))),
          ),
        )
      const reader: StorageReaderApi = {
        read: (address) =>
          Ref.getAndUpdate(asked, (count) => count + 1).pipe(
            Effect.flatMap((id) => answered(id, address)),
            Effect.flatMap(replyText(address)),
          ),
      }
      return reader
    }),
  )
