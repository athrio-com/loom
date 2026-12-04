import { Array, Context, Data, Effect, Layer, Option, Record, Ref, Schema } from 'effect'
import { URI } from 'vscode-uri'
import {
  type WorkspaceManifest,
  WorkspaceManifestSchema,
} from '@athrio/loom-config/WorkspaceManifest'
import { type Location } from '@athrio/loom-ast/LoomCorpusAst'
import { ReadError } from '#ast/LoomCorpusAstBuilder'
import { type KeptRelation, KeptRelationSchema } from '#ast/Relations'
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
  readonly workspaceOf: (loom: Location) => Option.Option<Location>
  readonly savedAt: Option.Option<(loom: Location) => Option.Option<number>>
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
  readonly rereadRelations: (workspace: Location) => Effect.Effect<void, ReadError>
}

export class WorkspaceSource extends Context.Service<WorkspaceSource>()('WorkspaceSource', {
  make: Effect.die('WorkspaceSource must be provided by a host') as Effect.Effect<WorkspaceSourceApi>,
}) {
  static readonly layer = Layer.effect(this, this.make)
}

export interface WorkspaceData {
  readonly manifest?: unknown
  readonly looms: Readonly<Record<Location, string>>
  readonly relations?: ReadonlyArray<unknown>
}

const WorkspaceDataSchema = Schema.Struct({
  manifest: Schema.optional(WorkspaceManifestSchema),
  looms: Schema.Record(Schema.String, Schema.String),
  relations: Schema.optional(Schema.Array(KeptRelationSchema)),
})

export interface HostStorage {
  readonly open: (workspace: Location) => Effect.Effect<WorkspaceData, ReadError>
  readonly read: (loom: Location) => Effect.Effect<string, ReadError>
}

export interface LocationRule {
  readonly workspaceOf: (location: Location) => Option.Option<Location>
  readonly locationOf: (address: string) => Location
  readonly addressOf: (loom: Location) => string
}

const firstStepBeneath = (storage: string, location: Location): Option.Option<string> =>
  location.startsWith(`${storage}/`)
    ? Option.filter(
        Array.head(location.slice(storage.length + 1).split('/')),
        (step) => step !== '',
      )
    : Option.none()

const canonical = (address: string): Location => URI.parse(address).toString()

export const beneath = (address: string): LocationRule => {
  const storage = canonical(address).replace(/\/+$/, '')
  return {
    workspaceOf: (location) =>
      Option.map(firstStepBeneath(storage, location), (step) => `${storage}/${step}`),
    locationOf: canonical,
    addressOf: (loom) => loom,
  }
}

export interface OpenedWorkspace {
  readonly looms: ReadonlyArray<Location>
  readonly relations: ReadonlyArray<KeptRelation>
  readonly manifest: Option.Option<WorkspaceManifest>
}

export class OpenedWorkspaces extends Context.Service<OpenedWorkspaces>()('OpenedWorkspaces', {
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

const recordOf = (rule: LocationRule, location: Location): Location =>
  Option.getOrElse(rule.workspaceOf(location), () => location)

const workspaceOfData = (location: Location, data: WorkspaceData): Effect.Effect<Workspace, ReadError> =>
  Schema.decodeUnknownEffect(WorkspaceDataSchema)(data).pipe(
    Effect.mapError((cause) => new ReadError({ path: location, cause })),
    Effect.map(
      (decoded): Workspace => ({
        location,
        manifest: Option.fromNullishOr(decoded.manifest),
        looms: new Map(Object.entries(decoded.looms)),
        relations: decoded.relations ?? [],
      }),
    ),
  )

const locationThrough = (rule: LocationRule, uri: URI): Location => rule.locationOf(uri.toString())

const uriThrough = (rule: LocationRule, loom: Location): URI => URI.parse(rule.addressOf(loom))

const misnamedIn = (rule: LocationRule, opened: Workspace): ReadonlyArray<Location> =>
  Array.dedupe([...opened.looms.keys(), ...opened.relations.map((relation) => relation.loom)]).filter(
    (loom) => locationThrough(rule, uriThrough(rule, loom)) !== loom,
  )

const namedWhole = (rule: LocationRule, opened: Workspace): Effect.Effect<Workspace, ReadError> =>
  Array.match(misnamedIn(rule, opened), {
    onEmpty: () => Effect.succeed(opened),
    onNonEmpty: (misnamed) =>
      Effect.fail(
        new ReadError({
          path: opened.location,
          cause: `Key each loom by the location an editor's address for it gives: ${misnamed
            .map((loom) => `key \`${loom}\` as \`${locationThrough(rule, uriThrough(rule, loom))}\``)
            .join(', ')}.`,
        }),
      ),
  })

const openedSource = (
  storage: HostStorage,
  rule: LocationRule,
): Layer.Layer<WorkspaceSource, never, OpenedWorkspaces> =>
  Layer.effect(
    WorkspaceSource,
    Effect.gen(function* () {
      const workspaces = yield* OpenedWorkspaces
      const keptOf = (loom: Location): Effect.Effect<Option.Option<OpenedWorkspace>> =>
        workspaces.keptOf(recordOf(rule, loom))
      const fetched = (workspace: Location): Effect.Effect<Workspace, ReadError> =>
        storage.open(workspace).pipe(
          Effect.flatMap((data) => workspaceOfData(workspace, data)),
          Effect.flatMap((opened) => namedWhole(rule, opened)),
        )
      const source: WorkspaceSourceApi = {
        open: (workspace) =>
          fetched(workspace).pipe(
            Effect.tap((opened) =>
              workspaces.keep(recordOf(rule, workspace), {
                looms: Array.fromIterable(opened.looms.keys()),
                relations: opened.relations,
                manifest: opened.manifest,
              }),
            ),
          ),
        read: storage.read,
        corpusOf: (loom) =>
          keptOf(loom).pipe(
            Effect.map(
              Option.match({
                onNone: (): ReadonlyArray<Location> => [],
                onSome: (kept) => kept.looms,
              }),
            ),
          ),
        workspaceOf: rule.workspaceOf,
        savedAt: Option.none(),
        placesOf: () => Effect.succeed((_loom, sink) => sink),
        locationOf: (uri) => locationThrough(rule, uri),
        uriOf: (loom) => uriThrough(rule, loom),
        relist: (loom, held) =>
          workspaces.update(recordOf(rule, loom), (kept) => ({
            ...kept,
            looms: relisted(kept.looms, loom, held),
          })),
        close: (workspace) => workspaces.forget(recordOf(rule, workspace)),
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
          Effect.fail(new StorageTakesNoWrite({ workspace: recordOf(rule, loom) })),
        relationsFileOf: () => Option.none(),
        rereadRelations: (workspace) =>
          keptOf(workspace).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => Effect.void,
                onSome: () =>
                  fetched(recordOf(rule, workspace)).pipe(
                    Effect.flatMap((opened) =>
                      workspaces.update(recordOf(rule, workspace), (kept) => ({
                        ...kept,
                        relations: opened.relations,
                      })),
                    ),
                  ),
              }),
            ),
          ),
      }
      return source
    }),
  )

const OpenedSettings: Layer.Layer<WorkspaceSettings, never, WorkspaceSource | OpenedWorkspaces> =
  Layer.effect(
    WorkspaceSettings,
    Effect.gen(function* () {
      const source = yield* WorkspaceSource
      const workspaces = yield* OpenedWorkspaces
      const settings: WorkspaceSettingsApi = {
        resolve: (loom) =>
          Option.match(source.workspaceOf(loom), {
            onNone: () => Effect.succeed(settingsOfManifest(Option.none())),
            onSome: (workspace) =>
              workspaces
                .keptOf(workspace)
                .pipe(
                  Effect.map((kept) =>
                    settingsOfManifest(Option.flatMap(kept, (opened) => opened.manifest)),
                  ),
                ),
          }),
        manifest: (workspace) =>
          workspaces
            .keptOf(Option.getOrElse(source.workspaceOf(workspace), () => workspace))
            .pipe(
              Effect.flatMap(
                Option.match({
                  onSome: (kept) => Effect.succeed(kept.manifest),
                  onNone: () =>
                    source.open(workspace).pipe(Effect.map((opened) => opened.manifest)),
                }),
              ),
            ),
      }
      return settings
    }),
  )

export const HostSource = (
  storage: HostStorage,
  rule: LocationRule,
): Layer.Layer<WorkspaceSource | WorkspaceSettings> =>
  OpenedSettings.pipe(
    Layer.provideMerge(openedSource(storage, rule)),
    Layer.provide(OpenedWorkspaces.layer),
  )

const missingCause = (
  all: ReadonlyMap<Location, WorkspaceData>,
  workspace: Location,
): string =>
  Option.match(
    Array.findFirst(Array.fromIterable(all.keys()), (key) => canonical(key) === workspace),
    {
      onNone: () => 'no such workspace',
      onSome: (key) =>
        `Key each workspace by the location an editor's address for it gives: key \`${key}\` as \`${workspace}\`.`,
    },
  )

export const storageInMemory = (
  held: Ref.Ref<ReadonlyMap<Location, WorkspaceData>>,
): HostStorage => ({
  open: (workspace) =>
    Ref.get(held).pipe(
      Effect.flatMap((all) =>
        Option.match(Option.fromNullishOr(all.get(workspace)), {
          onNone: () =>
            Effect.fail(new ReadError({ path: workspace, cause: missingCause(all, workspace) })),
          onSome: Effect.succeed,
        }),
      ),
    ),
  read: (loom) =>
    Ref.get(held).pipe(
      Effect.flatMap((all) =>
        Option.match(
          Array.findFirst(Array.fromIterable(all.values()), (data) => Record.get(data.looms, loom)),
          {
            onNone: () => Effect.fail(new ReadError({ path: loom, cause: 'no such loom' })),
            onSome: Effect.succeed,
          },
        ),
      ),
    ),
})

export const InMemorySource = (
  address: string,
  held: Ref.Ref<ReadonlyMap<Location, WorkspaceData>>,
): Layer.Layer<WorkspaceSource | WorkspaceSettings> =>
  HostSource(storageInMemory(held), beneath(address))
