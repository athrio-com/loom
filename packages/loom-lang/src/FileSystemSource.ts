import { Array, Config, Effect, Equal, Layer, Option, pipe, Ref, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { URI } from 'vscode-uri'
import {
  defaultCorpus,
  findWorkspace,
  LoomConfig,
  type ResolvedConfig,
} from '@athrio/loom-config/LoomConfig'
import { type WorkspaceManifest } from '@athrio/loom-config/WorkspaceManifest'
import { type Location } from '@athrio/loom-ast/LoomCorpusAst'
import { ReadError } from '#ast/LoomCorpusAstBuilder'
import { type KeptRelation, KeptRelationSchema } from '#ast/Relations'
import {
  type KeptFile,
  type PlaceOf,
  RelationsNotKept,
  RemoteEnvironment,
  storageOverHttp,
  type Workspace,
  WorkspaceSource,
  type WorkspaceSourceApi,
} from './WorkspaceSource'
import {
  holdsOf,
  loomsIn,
  projectIn,
  walkIn,
  type LoomProject,
  type Path,
  type Reading,
} from './LoomProject'
import { DiskCache } from './DiskCache'
import { FileSystemSettings } from './FileSystemSettings'

export const fromDisk = (path: Path): Effect.Effect<string, ReadError> =>
  Effect.try({
    try: () => readFileSync(path, 'utf8'),
    catch: (cause) => new ReadError({ path, cause }),
  })

const corpusFolderOf = (workspace: Location, manifest: WorkspaceManifest): Location =>
  join(workspace, manifest.corpus ?? defaultCorpus)

interface KeptReading<Answer> {
  readonly answer: Answer
  readonly times: ReadonlyArray<readonly [Path, Option.Option<number>]>
}

type KeptReadings<Answer> = Ref.Ref<ReadonlyMap<string, KeptReading<Answer>>>

const timeOf = (path: Path): Option.Option<number> =>
  pipe(
    Option.liftThrowable(() => statSync(path, { throwIfNoEntry: false }))(),
    Option.flatMap(Option.fromNullishOr),
    Option.map((stats) => stats.mtimeMs),
  )

const stands = <Answer,>(kept: KeptReading<Answer>): boolean =>
  kept.times.every(([path, time]) => Equal.equals(timeOf(path), time))

const tickOf = (time: number): number => (time % 1000 === 0 ? 2000 : 50)

const settled = (time: Option.Option<number>, taken: number): boolean =>
  Option.match(time, { onNone: () => true, onSome: (at) => at + tickOf(at) <= taken })

const keptOf = <Answer>(
  reading: Reading<Answer>,
  taken: number,
): Option.Option<KeptReading<Answer>> => {
  const times = reading.from.map((path) => [path, timeOf(path)] as const)
  return times.every(([, time]) => settled(time, taken))
    ? Option.some({ answer: reading.answer, times })
    : Option.none()
}

const answeredAfresh = <Answer>(
  kept: KeptReadings<Answer>,
  key: string,
  read: () => Reading<Answer>,
): Effect.Effect<Answer> =>
  Effect.sync(() => {
    const taken = Date.now()
    const reading = read()
    return { answer: reading.answer, fresh: keptOf(reading, taken) }
  }).pipe(
    Effect.tap(({ fresh }) =>
      Option.match(fresh, {
        onNone: () => Effect.void,
        onSome: (reading) => Ref.update(kept, (held) => new Map(held).set(key, reading)),
      }),
    ),
    Effect.map(({ answer }) => answer),
  )

const answered = <Answer>(
  kept: KeptReadings<Answer>,
  key: string,
  read: () => Reading<Answer>,
): Effect.Effect<Answer> =>
  Ref.get(kept).pipe(
    Effect.flatMap((held) =>
      Effect.sync(() => Option.filter(Option.fromNullishOr(held.get(key)), stands)),
    ),
    Effect.flatMap(
      Option.match({
        onSome: (reading) => Effect.succeed(reading.answer),
        onNone: () => answeredAfresh(kept, key, read),
      }),
    ),
  )

interface KeptAnswers {
  readonly walks: KeptReadings<ReadonlyArray<Location>>
  readonly holds: KeptReadings<(loom: Path) => boolean>
}

const keyOf = (path: Path, project: Option.Option<LoomProject>): string =>
  JSON.stringify([path, Option.getOrNull(project)])

const holderOf = (
  kept: KeptAnswers,
  resolved: ResolvedConfig,
  loom: Location,
): Effect.Effect<Option.Option<LoomProject>> =>
  Option.match(projectIn(resolved), {
    onNone: () => Effect.succeed(Option.none()),
    onSome: (project) =>
      answered(kept.holds, keyOf(project.root, Option.some(project)), () => holdsOf(project)).pipe(
        Effect.flatMap((holds) =>
          Effect.sync(() => (holds(loom) ? Option.some(project) : Option.none())),
        ),
      ),
  })

const corpusWalk = (
  kept: KeptAnswers,
  resolved: ResolvedConfig,
  loom: Location,
): Effect.Effect<ReadonlyArray<Location>> =>
  holderOf(kept, resolved, loom).pipe(
    Effect.flatMap((holder) => {
      const folder = Option.match(holder, {
        onNone: () => dirname(loom),
        onSome: () => Option.getOrElse(Option.fromNullishOr(resolved.corpusDir), () => dirname(loom)),
      })
      return answered(kept.walks, keyOf(folder, holder), () => walkIn(folder, holder))
    }),
  )

export const outputPath = (packageRoot: Option.Option<string>, entry: Path, sink: string): Path =>
  Option.match(packageRoot, {
    onNone: () => resolvePath(dirname(entry), sink),
    onSome: (root) => resolvePath(root, sink),
  })

const packageRoots = (
  config: LoomConfig['Service'],
  looms: ReadonlyArray<Location>,
): Effect.Effect<ReadonlyMap<string, Option.Option<string>>> =>
  Effect.forEach(
    Array.fromIterable(new Map(looms.map((loom) => [dirname(loom), loom] as const))),
    ([folder, loom]) =>
      config
        .resolve(loom)
        .pipe(Effect.map(({ packageRoot }) => [folder, Option.fromNullishOr(packageRoot)] as const)),
  ).pipe(Effect.map((roots) => new Map(roots)))

const folderOf = (location: Path): Path =>
  statSync(location, { throwIfNoEntry: false })?.isDirectory() === true
    ? location
    : dirname(location)

const locationOfUri = (uri: URI): Location => (uri.scheme === 'file' ? uri.fsPath : uri.toString())

const uriOfLocation = (loom: Location): URI => (isAbsolute(loom) ? URI.file(loom) : URI.parse(loom))

export const FileSystemSource = Layer.effect(
  WorkspaceSource,
  Effect.gen(function* () {
    const config = yield* LoomConfig
    const kept: KeptAnswers = {
      walks: yield* Ref.make<ReadonlyMap<string, KeptReading<ReadonlyArray<Location>>>>(new Map()),
      holds: yield* Ref.make<ReadonlyMap<string, KeptReading<(loom: Path) => boolean>>>(new Map()),
    }
    const loomsOf = (
      workspace: Location,
      manifest: Option.Option<WorkspaceManifest>,
    ): Effect.Effect<ReadonlyMap<Location, string>> =>
      Option.match(manifest, {
        onNone: () => Effect.succeed(new Map<Location, string>()),
        onSome: (found) =>
          config.resolve(workspace).pipe(
            Effect.flatMap((resolved) =>
              Effect.sync(() => loomsIn(corpusFolderOf(workspace, found), projectIn(resolved))),
            ),
            Effect.flatMap((paths) =>
              Effect.forEach(paths, (loom) =>
                Effect.option(fromDisk(loom).pipe(Effect.map((text) => [loom, text] as const))),
              ),
            ),
            Effect.map((read) => new Map(Array.getSomes(read))),
          ),
      })
    const open = (workspace: Location): Effect.Effect<Workspace, ReadError> =>
      Effect.gen(function* () {
        const manifest = Option.fromNullishOr(yield* config.manifest(workspace))
        return {
          location: workspace,
          manifest,
          looms: yield* loomsOf(workspace, manifest),
          relations: yield* relationsIn(workspace),
        }
      })
    const workspaceOf = (location: Location): Location =>
      isAbsolute(location)
        ? Option.getOrElse(Option.fromNullishOr(findWorkspace(folderOf(location))), () =>
            folderOf(location),
          )
        : location
    const source: WorkspaceSourceApi = {
      open,
      read: fromDisk,
      corpusOf: (loom) =>
        config.resolve(loom).pipe(Effect.flatMap((resolved) => corpusWalk(kept, resolved, loom))),
      workspaceOf,
      placesOf: (looms) =>
        packageRoots(config, looms).pipe(
          Effect.map(
            (roots): PlaceOf =>
              (loom, sink) =>
                outputPath(
                  Option.flatten(Option.fromNullishOr(roots.get(dirname(loom)))),
                  loom,
                  sink,
                ),
          ),
        ),
      locationOf: locationOfUri,
      uriOf: uriOfLocation,
      relist: () => Effect.void,
      close: () => Effect.void,
      keptRelationsOf: (loom) => relationsIn(workspaceOf(loom)),
      keepRelations: (loom, relations) => keepIn(workspaceOf(loom), relations),
      relationsFileOf: (loom, relations) => Option.some(keptFile(workspaceOf(loom), relations)),
    }
    return source
  }),
).pipe(Layer.provide(LoomConfig.layer))

const RelationsFile = Schema.Struct({
  version: Schema.Number,
  relations: Schema.Array(KeptRelationSchema),
})

const relationsPath = (workspace: Location): Path => join(workspace, '.loom', 'relations.lock')

const relationsIn = (workspace: Location): Effect.Effect<ReadonlyArray<KeptRelation>> =>
  fromDisk(relationsPath(workspace)).pipe(
    Effect.flatMap((text) =>
      Effect.try({ try: () => JSON.parse(text) as unknown, catch: (cause) => cause }),
    ),
    Effect.flatMap(Schema.decodeUnknownEffect(RelationsFile)),
    Effect.map((file) =>
      file.relations.map((relation) => ({
        ...relation,
        loom: join(workspace, relation.loom),
      })),
    ),
    Effect.orElseSucceed((): ReadonlyArray<KeptRelation> => []),
  )

const relationsText = (workspace: Location, relations: ReadonlyArray<KeptRelation>): string => {
  const rows = relations.map(
    (relation) =>
      `    ${JSON.stringify({ ...relation, loom: relative(workspace, relation.loom) })}`,
  )
  return `{\n  "version": 1,\n  "relations": [\n${rows.join(',\n')}\n  ]\n}\n`
}

const keptFile = (workspace: Location, relations: ReadonlyArray<KeptRelation>): KeptFile => ({
  file: relationsPath(workspace),
  text: relationsText(workspace, relations),
})

const keepIn = (
  workspace: Location,
  relations: ReadonlyArray<KeptRelation>,
): Effect.Effect<void, RelationsNotKept> =>
  Effect.try({
    try: () => {
      const kept = keptFile(workspace, relations)
      mkdirSync(join(workspace, '.loom'), { recursive: true })
      writeFileSync(kept.file, kept.text)
    },
    catch: (cause) => new RelationsNotKept({ workspace, cause }),
  })

export const FileSystemEnvironment = Layer.mergeAll(
  FileSystemSource,
  FileSystemSettings,
  DiskCache,
)

export const Environment = Layer.unwrap(
  Config.option(Config.String('LOOM_STORAGE_URL')).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(FileSystemEnvironment),
        onSome: (url) =>
          Config.Redacted('LOOM_STORAGE_KEY').pipe(
            Effect.map((key) =>
              RemoteEnvironment(url).pipe(
                Layer.provide(storageOverHttp(key)),
                Layer.provide(FetchHttpClient.layer),
              ),
            ),
          ),
      }),
    ),
  ),
)
