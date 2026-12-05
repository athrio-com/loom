import {
  Array,
  Cache,
  Cause,
  Data,
  Duration,
  Effect,
  Exit,
  FiberSet,
  Formatter,
  Layer,
  Logger,
  type LogLevel,
  Match,
  Option,
  Schema,
  Ref,
  Result,
  Scheduler,
  type Scope,
  Semaphore,
  pipe,
} from 'effect'
import type {
  Connection,
  ConnectionOptions,
  CreateFile,
  FileEvent,
  InitializeParams,
  InitializeResult,
  Language,
  LanguageServer,
  LanguageServerProject,
  LanguageServicePlugin,
  TextDocumentEdit,
  WorkspaceEdit,
} from '@volar/language-server'
import {
  FileChangeType,
  LogMessageNotification,
  LSPErrorCodes,
  MessageType,
  ResponseError,
} from '@volar/language-server/protocol'
import { createLanguageServiceEnvironment } from '@volar/language-server/lib/project/simpleProject'
import {
  createLanguage,
  createLanguageService,
  createUriMap,
  type IScriptSnapshot,
  type LanguageService,
} from '@volar/language-service'
import { URI } from 'vscode-uri'
import {
  type EditAnswer,
  LoomCompiler,
  DocumentSource,
  stringSnapshot,
  type SummaryEdit,
  within,
} from './LoomCompiler'
import {
  type Concepts,
  coreTypes,
  type NoSuchLoom,
  type Outline,
  type Types,
} from './OutlineBuilder'
import { type EditBreaksLoom, type EditRefusal, LoomIntentSchema } from './EditBuilder'
import { type ReadError, type Source } from '#ast/LoomCorpusAstBuilder'
import {
  broke,
  describe,
  failureIn,
  failureWording,
  inWords,
  lineOf,
  type LoomFailure,
  type Work,
} from '#ast/LoomFailure'
import { LoomFormatter } from './LoomFormatter'
import { loomLanguagePlugin, loomServicePlugins, type ServerRun } from './LoomLanguagePlugin'
import { LanguagePackages } from './LanguagePackages'
import { TropePackages } from './TropePackages'
import { type TableOfContents } from './weave/TableOfContentsBuilder'
import { type Workspace, WorkspaceSource } from './WorkspaceSource'
import {
  type Hosted,
  LanguageServices,
  ServerFiles,
  TypeScriptCompilers,
} from './HostServices'

const lineFor = (failure: LoomFailure): string => lineOf(describe(failure))

const failureIgnored = (asking: () => unknown): void =>
  Result.match(Result.try(asking), {
    onFailure: () => undefined,
    onSuccess: (asked) => void Promise.resolve(asked).catch(() => undefined),
  })

const told =
  (work: Work, subject: string) =>
  <E extends LoomFailure>(cause: Cause.Cause<E>): Effect.Effect<void> =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.void
      : Effect.logError(
          lineFor(
            Option.getOrElse(Cause.findErrorOption(cause), (): LoomFailure =>
              broke(work, subject, cause),
            ),
          ),
          cause,
        )

export const editorLog =
  (connection: Connection) =>
  (type: MessageType) =>
  (line: string): void =>
    failureIgnored(() =>
      connection.sendNotification(LogMessageNotification.type, { type, message: line }),
    )

const logTypes: Readonly<Record<LogLevel.LogLevel, MessageType>> = {
  All: MessageType.Log,
  Fatal: MessageType.Error,
  Error: MessageType.Error,
  Warn: MessageType.Warning,
  Info: MessageType.Info,
  Debug: MessageType.Log,
  Trace: MessageType.Log,
  None: MessageType.Log,
}

const messageWords = (message: unknown): ReadonlyArray<string> =>
  Option.match(failureIn(failureWording)(message), {
    onNone: () =>
      Array.ensure(message).map((part) => (typeof part === 'string' ? part : Formatter.format(part))),
    onSome: (failure) => [lineFor(failure)],
  })

const causeWords = (cause: Cause.Cause<unknown>): ReadonlyArray<string> =>
  cause.reasons.length > 0 ? [Cause.pretty(cause)] : []

const lineOfLog = (logged: Logger.Options<unknown>): string =>
  [...messageWords(logged.message), ...causeWords(logged.cause)].join(' ')

const loggerOver = (connection: Connection): Logger.Logger<unknown, void> =>
  Logger.make((logged: Logger.Options<unknown>) =>
    editorLog(connection)(logTypes[logged.logLevel])(lineOfLog(logged)),
  )

const workspaceFor = (source: WorkspaceSource['Service'], home: string, uri: URI): string =>
  Option.getOrElse(source.workspaceOf(source.locationOf(uri)), () => home)

const workspaceAt = (source: WorkspaceSource['Service'], location: string): string =>
  Option.getOrElse(source.workspaceOf(location), () => location)

type Projecting = LoomCompiler | DocumentSource | WorkspaceSource

const languageServiceOver = (
  run: ServerRun<Projecting>,
  server: LanguageServer,
  plugins: ReadonlyArray<LanguageServicePlugin>,
  savedLoom: (uri: URI) => Option.Option<IScriptSnapshot>,
): LanguageService => {
  const language: Language<URI> = createLanguage<URI>(
    [{ getLanguageId: (uri) => server.documents.get(uri)?.languageId }, loomLanguagePlugin(run)],
    createUriMap(false),
    (uri, includeFsFiles) =>
      Option.match(
        Option.orElse(
          Option.map(Option.fromNullishOr(server.documents.get(uri)), (document) =>
            document.getSnapshot(),
          ),
          () => (includeFsFiles ? savedLoom(uri) : Option.none()),
        ),
        {
          onSome: (snapshot) => void language.scripts.set(uri, snapshot),
          onNone: () => language.scripts.delete(uri),
        },
      ),
  )
  return createLanguageService(
    language,
    [...plugins],
    createLanguageServiceEnvironment(server, server.workspaceFolders.all),
    {},
  )
}

export const projectOver = (
  run: ServerRun<Projecting>,
  server: LanguageServer,
  plugins: ReadonlyArray<LanguageServicePlugin>,
): LanguageServerProject => {
  const savedLoom = savedLooms(run)
  const state = { service: languageServiceOver(run, server, plugins, savedLoom) }
  return {
    setup: () => undefined,
    getLanguageService: () => state.service,
    getExistingLanguageServices: () => [state.service],
    reload: () => {
      state.service.dispose()
      state.service = languageServiceOver(run, server, plugins, savedLoom)
    },
  }
}

interface SavedLoom {
  readonly modified: number
  readonly snapshot: IScriptSnapshot
}

const fetchSaved = (
  path: string,
): Effect.Effect<Option.Option<string>, never, WorkspaceSource | DocumentSource> =>
  Effect.gen(function* () {
    const source = yield* WorkspaceSource
    const documents = yield* DocumentSource
    const saved = yield* Effect.option(source.read(path))
    yield* Option.match(saved, {
      onNone: () => documents.forget(path),
      onSome: (text) => documents.hold(new Map([[path, text]])),
    })
    return saved
  })

interface ShownLoom {
  readonly text: string
  readonly snapshot: IScriptSnapshot
}

const heldText = (uri: URI): Effect.Effect<Option.Option<string>, never, WorkspaceSource | DocumentSource> =>
  Effect.all([WorkspaceSource, DocumentSource]).pipe(
    Effect.flatMap(([source, documents]) => Effect.option(documents.read(source.locationOf(uri)))),
  )

interface Asked {
  readonly uri: URI
  readonly loom: boolean
  readonly saved: boolean
}

const askedOf = (uri: URI): Effect.Effect<Asked, never, WorkspaceSource> =>
  WorkspaceSource.pipe(
    Effect.map((source) => ({ uri, loom: isLoom(uri), saved: Option.isSome(source.savedAt) })),
  )

const snapshotBy = Match.fn(
  (
    _within: {
      readonly onDisk: (uri: URI) => Option.Option<IScriptSnapshot>
      readonly inMemory: (uri: URI) => Option.Option<IScriptSnapshot>
    },
    asked: Asked,
  ) => asked,
).pipe(
  Match.withReturnType<Option.Option<IScriptSnapshot>>(),
  Match.when({ loom: false }, () => Option.none<IScriptSnapshot>()),
  Match.when({ saved: true }, ({ uri }, { onDisk }) => onDisk(uri)),
  Match.orElse(({ uri }, { inMemory }) => inMemory(uri)),
)

const savedTime = (
  uri: URI,
): Effect.Effect<Option.Option<readonly [string, number]>, never, WorkspaceSource> =>
  WorkspaceSource.pipe(
    Effect.map((source) => {
      const loom = source.locationOf(uri)
      return Option.map(
        Option.flatMap(source.savedAt, (savedAt) => savedAt(loom)),
        (modified) => [loom, modified] as const,
      )
    }),
  )

const savedLooms = (run: ServerRun<Projecting>): ((uri: URI) => Option.Option<IScriptSnapshot>) => {
  const read = new Map<string, SavedLoom>()
  const shown = new Map<string, ShownLoom>()
  const readAgain = (path: string, modified: number): Option.Option<IScriptSnapshot> =>
    Option.map(run.runSync(fetchSaved(path)), (text) => {
      const snapshot = stringSnapshot(text)
      read.set(path, { modified, snapshot })
      return snapshot
    })
  const onDisk = (uri: URI): Option.Option<IScriptSnapshot> =>
    pipe(
      run.runSync(savedTime(uri)),
      Option.flatMap(([loom, modified]) =>
        pipe(
          Option.fromNullishOr(read.get(loom)),
          Option.filter((held) => held.modified === modified),
          Option.map((held) => held.snapshot),
          Option.orElse(() => readAgain(loom, modified)),
        ),
      ),
    )
  const inMemory = (uri: URI): Option.Option<IScriptSnapshot> =>
    Option.map(
      Exit.match(run.runSyncExit(heldText(uri)), {
        onFailure: () => Option.none<string>(),
        onSuccess: (text) => text,
      }),
      (text) =>
        pipe(
          Option.fromNullishOr(shown.get(uri.toString())),
          Option.filter((kept) => kept.text === text),
          Option.map((kept) => kept.snapshot),
          Option.getOrElse(() => {
            const snapshot = stringSnapshot(text)
            shown.set(uri.toString(), { text, snapshot })
            return snapshot
          }),
        ),
    )
  return (uri) => snapshotBy({ onDisk, inMemory }, run.runSync(askedOf(uri)))
}

export const workspaceProject = (
  run: ServerRun<Projecting>,
  server: LanguageServer,
  home: string,
  services: Cache.Cache<string, ReadonlyArray<LanguageServicePlugin>>,
  projects: Cache.Cache<string, LanguageServerProject>,
  places: Places,
  reprojecting: Semaphore.Semaphore,
  edited: Ref.Ref<ReadonlySet<string>>,
): LanguageServerProject => ({
  setup: (server) => {
    watchConfigs(run, server, home, services, projects, places, reprojecting, edited)
    watchLooms(run, server, home, projects, places, reprojecting, edited)
    watchRelations(run, server, reprojecting)
  },
  getLanguageService: (uri) =>
    run.runPromise(
      reprojecting
        .withPermits(1)(
          settleEdits(server, home, projects, places, edited).pipe(
            Effect.andThen(WorkspaceSource),
            Effect.flatMap((source) => Cache.get(projects, workspaceFor(source, home, uri))),
          ),
        )
        .pipe(
          Effect.flatMap((project) => Effect.promise(async () => project.getLanguageService(uri))),
        ),
    ),
  getExistingLanguageServices: () =>
    run.runPromise(
      reprojecting.withPermits(1)(settleEdits(server, home, projects, places, edited)).pipe(
        Effect.andThen(Cache.values(projects)),
        Effect.flatMap((all) =>
          Effect.forEach(all, (project) =>
            Effect.promise(async () => (await project.getExistingLanguageServices()) ?? []),
          ),
        ),
        Effect.map(Array.flatten),
      ),
    ),
  reload: () =>
    run.runSync(
      Cache.values(projects).pipe(
        Effect.flatMap((all) =>
          Effect.forEach(all, (project) => Effect.sync(() => project.reload()), { discard: true }),
        ),
      ),
    ),
})

const workspacesAbove = (
  source: WorkspaceSource['Service'],
  ending: string,
  changes: ReadonlyArray<FileEvent>,
): ReadonlyArray<string> =>
  Array.dedupe(
    changes
      .filter((change) => change.uri.endsWith(ending))
      .map((change) => source.locationOf(URI.parse(change.uri.slice(0, -ending.length)))),
  )

const disposeProject = (project: LanguageServerProject): Effect.Effect<void> =>
  Effect.promise(async () => (await project.getExistingLanguageServices()) ?? []).pipe(
    Effect.flatMap((services) =>
      Effect.sync(() => services.forEach((service) => service.dispose())),
    ),
  )

const forgetWorkspace = (
  services: Cache.Cache<string, ReadonlyArray<LanguageServicePlugin>>,
  projects: Cache.Cache<string, LanguageServerProject>,
  workspace: string,
): Effect.Effect<void> =>
  Cache.getSuccess(projects, workspace).pipe(
    Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: disposeProject })),
    Effect.andThen(Cache.invalidate(projects, workspace)),
    Effect.andThen(Cache.invalidate(services, workspace)),
  )

export const rebuildUnder = (
  server: LanguageServer,
  edited: Ref.Ref<ReadonlySet<string>>,
  workspace: string,
): Effect.Effect<void, never, LoomCompiler | WorkspaceSource> =>
  Effect.all([LoomCompiler, WorkspaceSource]).pipe(
    Effect.flatMap(([compiler, source]) =>
      compiler.invalidateWithin(workspace).pipe(
        Effect.andThen(
          Effect.forEach(
            openLooms(server).filter((uri) => within(workspace, source.locationOf(uri))),
            (uri) => recordEdit(edited, uri),
            { discard: true },
          ),
        ),
      ),
    ),
  )

const closeWorkspace = (
  services: Cache.Cache<string, ReadonlyArray<LanguageServicePlugin>>,
  projects: Cache.Cache<string, LanguageServerProject>,
  places: Places,
  workspace: string,
): Effect.Effect<void, never, WorkspaceSource> =>
  WorkspaceSource.pipe(
    Effect.flatMap((source) => source.close(workspace)),
    Effect.andThen(Cache.invalidate(places, workspace)),
    Effect.andThen(forgetWorkspace(services, projects, workspace)),
  )

export const clearAndRefresh = (server: LanguageServer): void => {
  server.documents
    .all()
    .forEach((document) =>
      failureIgnored(() =>
        server.connection.sendDiagnostics({ uri: document.uri, diagnostics: [] }),
      ),
    )
  refreshEverything(server)
}

const reconfigure = (
  server: LanguageServer,
  services: Cache.Cache<string, ReadonlyArray<LanguageServicePlugin>>,
  projects: Cache.Cache<string, LanguageServerProject>,
  places: Places,
  edited: Ref.Ref<ReadonlySet<string>>,
  workspaces: ReadonlyArray<string>,
): Effect.Effect<void, never, LoomCompiler | WorkspaceSource> =>
  workspaces.length === 0
    ? Effect.void
    : Effect.forEach(
        workspaces,
        (workspace) =>
          rebuildUnder(server, edited, workspace).pipe(
            Effect.andThen(closeWorkspace(services, projects, places, workspace)),
          ),
        { discard: true },
      ).pipe(Effect.andThen(Effect.sync(() => clearAndRefresh(server))))

const isCompilerSetting = (uri: string): boolean =>
  /\/(tsconfig|jsconfig|package)\.json$/.test(uri) && !uri.includes('/node_modules/')

const retypedWorkspaces = (
  source: WorkspaceSource['Service'],
  home: string,
  changes: ReadonlyArray<FileEvent>,
): ReadonlyArray<string> =>
  Array.dedupe(
    changes
      .filter((change) => isCompilerSetting(change.uri))
      .map((change) => workspaceFor(source, home, URI.parse(change.uri))),
  )

const reloadProject = (
  projects: Cache.Cache<string, LanguageServerProject>,
  workspace: string,
): Effect.Effect<void> =>
  Cache.getSuccess(projects, workspace).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (project) => Effect.sync(() => project.reload()),
      }),
    ),
  )

const retype = (
  server: LanguageServer,
  projects: Cache.Cache<string, LanguageServerProject>,
  workspaces: ReadonlyArray<string>,
): Effect.Effect<void> =>
  workspaces.length === 0
    ? Effect.void
    : Effect.forEach(workspaces, (workspace) => reloadProject(projects, workspace), {
        discard: true,
      }).pipe(Effect.andThen(Effect.sync(() => clearAndRefresh(server))))

const watchConfigs = (
  run: ServerRun<Projecting>,
  server: LanguageServer,
  home: string,
  services: Cache.Cache<string, ReadonlyArray<LanguageServicePlugin>>,
  projects: Cache.Cache<string, LanguageServerProject>,
  places: Places,
  reprojecting: Semaphore.Semaphore,
  edited: Ref.Ref<ReadonlySet<string>>,
): void => {
  failureIgnored(() =>
    server.fileWatcher.watchFiles([
      '**/.loom/config.yaml',
      '**/tsconfig.json',
      '**/jsconfig.json',
      '**/package.json',
    ]),
  )
  server.fileWatcher.onDidChangeWatchedFiles(
    ({ changes }) =>
      void run.runFork(
        reprojecting.withPermits(1)(
          WorkspaceSource.pipe(
            Effect.flatMap((source) =>
              reconfigure(
                server,
                services,
                projects,
                places,
                edited,
                workspacesAbove(source, '/.loom/config.yaml', changes),
              ).pipe(
                Effect.andThen(retype(server, projects, retypedWorkspaces(source, home, changes))),
              ),
            ),
          ),
        ),
      ),
  )
}

const isLoom = (uri: URI): boolean => uri.path.endsWith('.loom')

const closedLoomChanges = (
  server: LanguageServer,
  changes: ReadonlyArray<FileEvent>,
): ReadonlyArray<FileEvent> =>
  changes.filter((change) => {
    const uri = URI.parse(change.uri)
    return isLoom(uri) && server.documents.get(uri) === undefined
  })

const rereadLoom = (
  compiler: LoomCompiler['Service'],
  source: WorkspaceSource['Service'],
  change: FileEvent,
): Effect.Effect<Option.Option<FileEvent>> =>
  compiler
    .invalidate(source.locationOf(URI.parse(change.uri)))
    .pipe(
      Effect.map((reprojected) =>
        change.type === FileChangeType.Changed && reprojected.length === 0
          ? Option.none()
          : Option.some(change),
      ),
    )

const fetchReportedLoom = (
  source: WorkspaceSource['Service'],
  change: FileEvent,
): Effect.Effect<void, never, WorkspaceSource | DocumentSource> => {
  const loom = source.locationOf(URI.parse(change.uri))
  return fetchSaved(loom).pipe(
    Effect.flatMap((saved) =>
      change.type === FileChangeType.Changed
        ? Effect.void
        : source.relist(loom, Option.isSome(saved)),
    ),
  )
}

const fetchReported = (
  changes: ReadonlyArray<FileEvent>,
): Effect.Effect<void, never, WorkspaceSource | DocumentSource> =>
  WorkspaceSource.pipe(
    Effect.flatMap((source) =>
      Effect.forEach(
        changes.filter((change) => isLoom(URI.parse(change.uri))),
        (change) => fetchReportedLoom(source, change),
        { discard: true },
      ),
    ),
  )

const rereadLooms = (
  changes: ReadonlyArray<FileEvent>,
): Effect.Effect<ReadonlyArray<FileEvent>, never, LoomCompiler | WorkspaceSource> =>
  Effect.all([LoomCompiler, WorkspaceSource]).pipe(
    Effect.flatMap(([compiler, source]) =>
      Effect.forEach(changes, (change) => rereadLoom(compiler, source, change)),
    ),
    Effect.map(Array.getSomes),
  )

const openLooms = (server: LanguageServer): ReadonlyArray<URI> =>
  server.documents
    .all()
    .map((document) => URI.parse(document.uri))
    .filter(isLoom)

const openLoomsIn = (
  server: LanguageServer,
  source: WorkspaceSource['Service'],
  home: string,
  workspace: string,
): ReadonlyArray<URI> =>
  openLooms(server).filter((uri) => workspaceFor(source, home, uri) === workspace)

const logged = (work: Work, uri: URI, effect: Effect.Effect<void>): Effect.Effect<void> =>
  effect.pipe(Effect.catchCause(told(work, uri.toString())))

const markStale = (project: LanguageServerProject, uri: URI): Effect.Effect<void> =>
  Effect.promise(async () => project.getLanguageService(uri)).pipe(
    Effect.map((languageService) => languageService.context.language.scripts.get(uri)),
    Effect.flatMap((script) =>
      Option.match(Option.fromNullishOr(script), {
        onNone: () => Effect.void,
        onSome: (stale) =>
          Effect.sync(() => {
            stale.isAssociationDirty = true
          }),
      }),
    ),
  )

const forgetScript = (language: Language<URI>, uri: URI): Effect.Effect<void> =>
  Effect.sync(() => language.scripts.delete(uri))

export const refreshProject = (
  server: LanguageServer,
  home: string,
  workspace: string,
  project: LanguageServerProject,
  forgotten: ReadonlyArray<URI>,
): Effect.Effect<void, never, WorkspaceSource> =>
  Effect.gen(function* () {
    const source = yield* WorkspaceSource
    const languageServices = yield* Effect.promise(
      async () => (await project.getExistingLanguageServices()) ?? [],
    )
    yield* Effect.forEach(
      Array.cartesian(languageServices, forgotten),
      ([languageService, uri]) =>
        logged('forgetting', uri, forgetScript(languageService.context.language, uri)),
      { discard: true },
    )
    yield* Effect.forEach(
      openLoomsIn(server, source, home, workspace),
      (uri) => logged('reprojecting', uri, markStale(project, uri)),
      { discard: true },
    )
  })

const reprojectWorkspace = (
  server: LanguageServer,
  home: string,
  projects: Cache.Cache<string, LanguageServerProject>,
  workspace: string,
  forgotten: ReadonlyArray<URI>,
): Effect.Effect<void, never, WorkspaceSource> =>
  Cache.getSuccess(projects, workspace).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (project) => refreshProject(server, home, workspace, project, forgotten),
      }),
    ),
  )

const refreshEverything = (server: LanguageServer): void =>
  failureIgnored(() => server.languageFeatures.requestRefresh(false))

export const refreshDecorations = (server: LanguageServer): void => {
  const supported = server.initializeParams.capabilities.workspace
  if (supported?.semanticTokens?.refreshSupport === true)
    failureIgnored(() => server.connection.languages.semanticTokens.refresh())
  if (supported?.inlayHint?.refreshSupport === true)
    failureIgnored(() => server.connection.languages.inlayHint.refresh())
}

const reproject = (
  server: LanguageServer,
  home: string,
  projects: Cache.Cache<string, LanguageServerProject>,
  changes: ReadonlyArray<FileEvent>,
  alsoForgotten: ReadonlyArray<URI>,
  refresh: (server: LanguageServer) => void,
): Effect.Effect<void, never, WorkspaceSource> => {
  const forgotten = [
    ...changes
      .filter((change) => change.type === FileChangeType.Deleted)
      .map((change) => URI.parse(change.uri)),
    ...alsoForgotten,
  ]
  return changes.length === 0
    ? Effect.void
    : WorkspaceSource.pipe(
        Effect.flatMap((source) =>
          Effect.forEach(
            Array.dedupe(
              changes.map((change) => workspaceFor(source, home, URI.parse(change.uri))),
            ),
            (workspace) => reprojectWorkspace(server, home, projects, workspace, forgotten),
            { discard: true },
          ),
        ),
        Effect.andThen(Effect.sync(() => refresh(server))),
      )
}

export const closeOf = (
  uri: URI,
  text: string,
): Effect.Effect<ReadonlyArray<FileEvent>, never, WorkspaceSource | DocumentSource> =>
  WorkspaceSource.pipe(
    Effect.flatMap((source) => fetchSaved(source.locationOf(uri))),
    Effect.map(
      Option.match({
        onNone: (): ReadonlyArray<FileEvent> => [
          { uri: uri.toString(), type: FileChangeType.Deleted },
        ],
        onSome: (saved) =>
          saved === text ? [] : [{ uri: uri.toString(), type: FileChangeType.Changed }],
      }),
    ),
  )

const rereadOnDisk = (
  run: ServerRun<Projecting>,
  server: LanguageServer,
  home: string,
  projects: Cache.Cache<string, LanguageServerProject>,
  reprojecting: Semaphore.Semaphore,
  fetched: Effect.Effect<ReadonlyArray<FileEvent>, never, WorkspaceSource | DocumentSource>,
  forgottenBy: (changes: ReadonlyArray<FileEvent>) => ReadonlyArray<URI>,
): void =>
  void run.runFork(
    reprojecting.withPermits(1)(
      fetched.pipe(
        Effect.flatMap((changes) =>
          rereadLooms(changes).pipe(
            Effect.flatMap((counted) =>
              reproject(server, home, projects, counted, forgottenBy(changes), refreshEverything),
            ),
          ),
        ),
        Effect.catchCause(told('rereading', '')),
      ),
    ),
  )

const watchLooms = (
  run: ServerRun<Projecting>,
  server: LanguageServer,
  home: string,
  projects: Cache.Cache<string, LanguageServerProject>,
  places: Places,
  reprojecting: Semaphore.Semaphore,
  edited: Ref.Ref<ReadonlySet<string>>,
): void => {
  failureIgnored(() => server.fileWatcher.watchFiles(['**/*.loom']))
  const seen = run.runSync(Ref.make<ReadonlyMap<string, string>>(new Map()))
  server.documents.onDidChangeContent(({ document }) => {
    run.runSync(recordEdit(edited, URI.parse(document.uri)))
    keepInStep(
      run,
      server,
      home,
      projects,
      places,
      reprojecting,
      edited,
      seen,
      URI.parse(document.uri),
      document.getText(),
    )
  })
  server.fileWatcher.onDidChangeWatchedFiles(({ changes }) =>
    rereadOnDisk(
      run,
      server,
      home,
      projects,
      reprojecting,
      fetchReported(changes).pipe(
        Effect.andThen(Effect.sync(() => closedLoomChanges(server, changes))),
      ),
      () => [],
    ),
  )
  server.documents.onDidClose(({ document }) => {
    const uri = URI.parse(document.uri)
    run.runSync(forgetSeen(seen, uri))
    rereadOnDisk(
      run,
      server,
      home,
      projects,
      reprojecting,
      isLoom(uri) ? closeOf(uri, document.getText()) : Effect.succeed([]),
      (changes) => (changes.length > 0 ? [uri] : []),
    )
  })
}

const rereadRelations = (
  server: LanguageServer,
  reprojecting: Semaphore.Semaphore,
  workspaces: ReadonlyArray<string>,
): Effect.Effect<void, never, WorkspaceSource> =>
  workspaces.length === 0
    ? Effect.void
    : reprojecting
        .withPermits(1)(
          WorkspaceSource.pipe(
            Effect.flatMap((source) =>
              Effect.forEach(
                workspaces,
                (workspace) =>
                  source
                    .rereadRelations(workspace)
                    .pipe(Effect.catchCause(told('opening', workspace))),
                { discard: true },
              ),
            ),
          ),
        )
        .pipe(Effect.andThen(Effect.sync(() => clearAndRefresh(server))))

const watchRelations = (
  run: ServerRun<Projecting>,
  server: LanguageServer,
  reprojecting: Semaphore.Semaphore,
): void => {
  failureIgnored(() => server.fileWatcher.watchFiles(['**/.loom/relations.lock']))
  server.fileWatcher.onDidChangeWatchedFiles(
    ({ changes }) =>
      void run.runFork(
        WorkspaceSource.pipe(
          Effect.flatMap((source) =>
            rereadRelations(
              server,
              reprojecting,
              workspacesAbove(source, '/.loom/relations.lock', changes),
            ),
          ),
        ),
      ),
  )
}

const openSource = (
  server: LanguageServer,
  documents: DocumentSource['Service'],
  source: WorkspaceSource['Service'],
): Source => ({
  read: (path) =>
    Option.match(Option.fromNullishOr(server.documents.get(source.uriOf(path))), {
      onSome: (document) => Effect.succeed(document.getText()),
      onNone: () => documents.read(path),
    }),
  list: Option.none(),
})

const recordEdit = (
  edited: Ref.Ref<ReadonlySet<string>>,
  uri: URI,
): Effect.Effect<void, never, WorkspaceSource> =>
  isLoom(uri)
    ? WorkspaceSource.pipe(
        Effect.flatMap((source) =>
          Ref.update(edited, (paths) => new Set([...paths, source.locationOf(uri)])),
        ),
      )
    : Effect.void

const rebuildEdited = (
  server: LanguageServer,
  edited: Ref.Ref<ReadonlySet<string>>,
): Effect.Effect<ReadonlyArray<FileEvent>, never, LoomCompiler | DocumentSource | WorkspaceSource> =>
  Effect.all([
    Ref.getAndSet(edited, new Set<string>()),
    LoomCompiler,
    DocumentSource,
    WorkspaceSource,
  ]).pipe(
    Effect.flatMap(([paths, compiler, documents, source]) =>
      Effect.forEach(paths, (path) =>
        compiler.rebuild(openSource(server, documents, source), path).pipe(
          Effect.catchCause((cause) => told('rebuilding', path)(cause).pipe(Effect.as(true))),
          Effect.map((changed) =>
            changed
              ? Option.some<FileEvent>({
                  uri: source.uriOf(path).toString(),
                  type: FileChangeType.Changed,
                })
              : Option.none(),
          ),
        ),
      ),
    ),
    Effect.map(Array.getSomes),
  )

const openEdited = (
  home: string,
  places: Places,
  edited: Ref.Ref<ReadonlySet<string>>,
): Effect.Effect<void, never, WorkspaceSource> =>
  Effect.all([Ref.get(edited), WorkspaceSource]).pipe(
    Effect.flatMap(([paths, source]) =>
      Effect.forEach(
        Array.dedupe([...paths].map((path) => workspaceFor(source, home, source.uriOf(path)))),
        (workspace) => placeOpened(places, workspace),
        { discard: true },
      ),
    ),
  )

const settleEdits = (
  server: LanguageServer,
  home: string,
  projects: Cache.Cache<string, LanguageServerProject>,
  places: Places,
  edited: Ref.Ref<ReadonlySet<string>>,
): Effect.Effect<void, never, LoomCompiler | DocumentSource | WorkspaceSource> =>
  openEdited(home, places, edited).pipe(
    Effect.andThen(
      rebuildEdited(server, edited).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true)),
    ),
    Effect.flatMap((changes) => reproject(server, home, projects, changes, [], refreshDecorations)),
  )

const applySummaryEdits = (
  server: LanguageServer,
  edits: ReadonlyArray<SummaryEdit>,
): Effect.Effect<void, never, WorkspaceSource> =>
  Array.isReadonlyArrayNonEmpty(edits)
    ? WorkspaceSource.pipe(
        Effect.flatMap((source) =>
          Effect.promise(() =>
            server.connection.workspace.applyEdit({
              label: 'Keep a box in step',
              edit: {
                documentChanges: Object.entries(Array.groupBy(edits, (edit) => edit.path)).map(
                  ([path, inLoom]) => ({
                    textDocument: {
                      uri: source.uriOf(path).toString(),
                      version: server.documents.get(source.uriOf(path))?.version ?? null,
                    },
                    edits: inLoom.map((edit) => ({ range: edit.range, newText: edit.text })),
                  }),
                ),
              },
            }),
          ),
        ),
        Effect.asVoid,
      )
    : Effect.void

const keepInStep = (
  run: ServerRun<Projecting>,
  server: LanguageServer,
  home: string,
  projects: Cache.Cache<string, LanguageServerProject>,
  places: Places,
  reprojecting: Semaphore.Semaphore,
  edited: Ref.Ref<ReadonlySet<string>>,
  seen: Ref.Ref<ReadonlyMap<string, string>>,
  uri: URI,
  after: string,
): void => {
  if (!isLoom(uri)) return
  void run.runFork(
    Ref.modify(
      seen,
      (texts) =>
        [
          Option.fromNullishOr(texts.get(uri.toString())),
          new Map(texts).set(uri.toString(), after),
        ] as const,
    ).pipe(
      Effect.flatMap((before) =>
        Option.match(
          Option.filter(before, (was) => was !== after),
          {
            onNone: () => Effect.void,
            onSome: (was) =>
              reprojecting
                .withPermits(1)(
                  settleEdits(server, home, projects, places, edited).pipe(
                    Effect.andThen(Effect.all([LoomCompiler, WorkspaceSource])),
                    Effect.flatMap(([compiler, source]) =>
                      compiler.summaryEdits(source.locationOf(uri), was, after),
                    ),
                  ),
                )
                .pipe(Effect.flatMap((edits) => applySummaryEdits(server, edits))),
          },
        ),
      ),
      Effect.catchCause(told('keeping', uri.toString())),
    ),
  )
}

const forgetSeen = (seen: Ref.Ref<ReadonlyMap<string, string>>, uri: URI): Effect.Effect<void> =>
  Ref.update(seen, (texts) => new Map([...texts].filter(([key]) => key !== uri.toString())))

export const contentsRequest = 'loom/contents'

const AddressSchema = Schema.Struct({ workspace: Schema.optional(Schema.String) })

type Places = Cache.Cache<string, Option.Option<string>, ReadError>

const noBooks: TableOfContents = { books: [] }

const workspaceAsked = (
  source: WorkspaceSource['Service'],
  home: string,
  params: unknown,
): string =>
  Option.match(
    Option.flatMap(Schema.decodeUnknownOption(AddressSchema)(params), ({ workspace }) =>
      Option.fromNullishOr(workspace),
    ),
    {
      onNone: () => home,
      onSome: (workspace) => workspaceAt(source, source.locationOf(URI.parse(workspace))),
    },
  )

const entryOf = (
  place: Option.Option<string>,
): Effect.Effect<Option.Option<string>, never, WorkspaceSource> =>
  Option.match(place, {
    onNone: () => Effect.succeed(Option.none<string>()),
    onSome: (loom) =>
      WorkspaceSource.pipe(
        Effect.flatMap((source) => source.corpusOf(loom)),
        Effect.map(Array.head),
      ),
  })

const contentsOf = (
  place: Option.Option<string>,
): Effect.Effect<TableOfContents, never, LoomCompiler | WorkspaceSource> =>
  entryOf(place).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(noBooks),
        onSome: (entry) =>
          LoomCompiler.pipe(
            Effect.flatMap((compiler) => compiler.contents(entry)),
            Effect.catchCause((cause) => told('listing', entry)(cause).pipe(Effect.as(noBooks))),
          ),
      }),
    ),
  )

const contentsFor = (
  places: Places,
  home: string,
  params: unknown,
): Effect.Effect<TableOfContents, ReadError, LoomCompiler | WorkspaceSource> =>
  WorkspaceSource.pipe(
    Effect.flatMap((source) => Cache.get(places, workspaceAsked(source, home, params))),
    Effect.flatMap(contentsOf),
  )

export const outlineRequest = 'loom/outline'

export const conceptsRequest = 'loom/concepts'

export const typesRequest = 'loom/types'

export const editRequest = 'loom/edit'

const OutlineParamsSchema = Schema.Struct({ uri: Schema.String })

const EditParamsSchema = Schema.Struct({
  workspace: Schema.optional(Schema.String),
  edit: LoomIntentSchema,
})

export class RequestUnread extends Data.TaggedError('RequestUnread')<{
  readonly request: string
  readonly cause: unknown
}> {}

const paramsOf =
  <A>(request: string, decode: (asked: unknown) => Effect.Effect<A, Schema.SchemaError>) =>
  (asked: unknown): Effect.Effect<A, RequestUnread> =>
    decode(asked).pipe(Effect.mapError((cause) => new RequestUnread({ request, cause })))

const outlineParams = paramsOf(outlineRequest, Schema.decodeUnknownEffect(OutlineParamsSchema))

const editParams = paramsOf(editRequest, Schema.decodeUnknownEffect(EditParamsSchema))

const noConcepts: Concepts = { concepts: [] }

const outlineFor = (
  places: Places,
  home: string,
  asked: unknown,
): Effect.Effect<Outline, RequestUnread | NoSuchLoom | ReadError, LoomCompiler | WorkspaceSource> =>
  Effect.all([outlineParams(asked), WorkspaceSource]).pipe(
    Effect.flatMap(([{ uri }, source]) => {
      const loom = URI.parse(uri)
      return Cache.get(places, workspaceFor(source, home, loom)).pipe(
        Effect.andThen(LoomCompiler),
        Effect.flatMap((compiler) => compiler.outline(source.locationOf(loom))),
      )
    }),
  )

const conceptsFor = (
  places: Places,
  home: string,
  asked: unknown,
): Effect.Effect<Concepts, ReadError, LoomCompiler | WorkspaceSource> =>
  WorkspaceSource.pipe(
    Effect.flatMap((source) => Cache.get(places, workspaceAsked(source, home, asked))),
    Effect.flatMap(entryOf),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(noConcepts),
        onSome: (entry) =>
          LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.concepts(entry))),
      }),
    ),
  )

const typesFor = (
  places: Places,
  home: string,
  asked: unknown,
): Effect.Effect<Types, ReadError, LoomCompiler | WorkspaceSource> =>
  WorkspaceSource.pipe(
    Effect.flatMap((source) => Cache.get(places, workspaceAsked(source, home, asked))),
    Effect.flatMap(entryOf),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(coreTypes),
        onSome: (entry) => LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.types(entry))),
      }),
    ),
  )

const editFor = (
  places: Places,
  home: string,
  asked: unknown,
): Effect.Effect<
  LoomWorkspaceEdit,
  RequestUnread | EditRefusal | EditBreaksLoom | ReadError,
  LoomCompiler | WorkspaceSource
> =>
  Effect.all([editParams(asked), WorkspaceSource]).pipe(
    Effect.flatMap(([{ edit }, source]) => {
      const workspace = workspaceAsked(source, home, asked)
      return Cache.get(places, workspace).pipe(
        Effect.flatMap(entryOf),
        Effect.flatMap((entry) =>
          LoomCompiler.pipe(
            Effect.flatMap((compiler) =>
              compiler.edit(workspace, entry, edit, (uri) => source.locationOf(URI.parse(uri))),
            ),
          ),
        ),
        Effect.map((answer) => workspaceEditOf(source, answer)),
      )
    }),
  )

type LoomWorkspaceEdit = WorkspaceEdit & {
  readonly removed: ReadonlyArray<string>
  readonly configuration?: string
}

const atStart = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }

const workspaceEditOf = (
  source: WorkspaceSource['Service'],
  answer: EditAnswer,
): LoomWorkspaceEdit => ({
  documentChanges: [
    ...answer.made.flatMap((made): ReadonlyArray<CreateFile | TextDocumentEdit> => {
      const uri = source.uriOf(made.path).toString()
      return [
        { kind: 'create', uri },
        { textDocument: { uri, version: null }, edits: [{ range: atStart, newText: made.text }] },
      ]
    }),
    ...Object.entries(Array.groupBy(answer.edits, (edit) => edit.path)).map(
      ([path, edits]): TextDocumentEdit => ({
        textDocument: { uri: source.uriOf(path).toString(), version: null },
        edits: edits.map((edit) => ({ range: edit.range, newText: edit.text })),
      }),
    ),
  ],
  removed: answer.removed.map((path) => source.uriOf(path).toString()),
  ...Option.match(answer.configuration, {
    onNone: () => ({}),
    onSome: (configuration) => ({ configuration }),
  }),
})

const refusalOf = (failure: LoomFailure): ResponseError<Record<string, unknown>> =>
  new ResponseError(
    LSPErrorCodes.RequestFailed,
    lineFor(failure),
    Object.fromEntries(Object.entries(failure).filter(([key]) => key !== 'cause')),
  )

const ServerServices = Layer.mergeAll(LoomCompiler.layer, LoomFormatter.layer).pipe(
  Layer.provideMerge(DocumentSource.layer),
  Layer.provideMerge(Layer.mergeAll(LanguagePackages.layer, TropePackages.layer)),
)

export type Served = Hosted | Layer.Success<typeof ServerServices> | Scope.Scope

const promiseOver =
  (runFork: ServerRun<Served>['runFork']): ServerRun<Served>['runPromise'] =>
  (effect) =>
    new Promise((resolve, reject) =>
      runFork(effect).addObserver(
        Exit.match({
          onSuccess: resolve,
          onFailure: (cause) =>
            Cause.hasInterruptsOnly(cause) ? undefined : reject(Cause.squash(cause)),
        }),
      ),
    )

const optionsWithin = (scope: Scope.Scope): ConnectionOptions => ({
  messageStrategy: {
    handleMessage: (message, handle) =>
      scope.state._tag === 'Closed' ? undefined : handle(message),
  },
})

type Held = Ref.Ref<Option.Option<Cache.Cache<string, LanguageServerProject>>>

const disposeProjects = (held: Held): Effect.Effect<void> =>
  Ref.get(held).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed<ReadonlyArray<LanguageServerProject>>([]),
        onSome: (projects) => Cache.values(projects),
      }),
    ),
    Effect.flatMap((all) => Effect.forEach(all, disposeProject, { discard: true })),
  )

export class NoWorkspaceNamed extends Data.TaggedError('NoWorkspaceNamed')<{}> {}

const openedFolders = (params: InitializeParams): ReadonlyArray<string> =>
  Option.getOrElse(
    Option.firstSomeOf([
      Option.map(
        Option.filter(Option.fromNullishOr(params.workspaceFolders), (folders) => folders.length > 0),
        (folders) => folders.map((folder) => folder.uri),
      ),
      Option.map(Option.fromNullishOr(params.rootUri), (uri) => [uri]),
      Option.map(Option.fromNullishOr(params.rootPath), (path) => [URI.file(path).toString()]),
    ]),
    (): ReadonlyArray<string> => [],
  )

const workspacesAt = (
  source: WorkspaceSource['Service'],
  folders: ReadonlyArray<string>,
): ReadonlyArray<string> =>
  Array.dedupe(folders.map((folder) => workspaceAt(source, source.locationOf(URI.parse(folder)))))

const servedWorkspaces = (
  params: InitializeParams,
): Effect.Effect<Array.NonEmptyReadonlyArray<string>, NoWorkspaceNamed, WorkspaceSource | ServerFiles> =>
  Effect.all([WorkspaceSource, ServerFiles]).pipe(
    Effect.flatMap(([source, files]) =>
      Array.match(workspacesAt(source, openedFolders(params)), {
        onEmpty: () =>
          Option.match(files.fallbackFolder, {
            onNone: () => Effect.fail(new NoWorkspaceNamed()),
            onSome: (folder) =>
              Effect.succeed<Array.NonEmptyReadonlyArray<string>>([workspaceAt(source, folder)]),
          }),
        onNonEmpty: (named) => Effect.succeed(named),
      }),
    ),
  )

const openWorkspace = (
  workspace: string,
): Effect.Effect<Option.Option<Workspace>, ReadError, WorkspaceSource | DocumentSource> =>
  WorkspaceSource.pipe(
    Effect.flatMap((source) => source.open(workspace)),
    Effect.flatMap((opened) =>
      Option.match(opened.manifest, {
        onNone: () => Effect.succeed(Option.none<Workspace>()),
        onSome: () =>
          DocumentSource.pipe(
            Effect.flatMap((documents) => documents.hold(opened.looms)),
            Effect.as(Option.some(opened)),
          ),
      }),
    ),
  )

const openedPlace = (
  workspace: string,
): Effect.Effect<Option.Option<string>, ReadError, WorkspaceSource | DocumentSource> =>
  openWorkspace(workspace).pipe(
    Effect.map(Option.flatMap((opened) => Array.head(Array.fromIterable(opened.looms.keys())))),
  )

const lifetimeOf = (opened: Exit.Exit<Option.Option<string>, ReadError>): Duration.Duration =>
  Exit.isSuccess(opened) ? Duration.infinity : Duration.zero

const placeOpened = (places: Places, workspace: string): Effect.Effect<Option.Option<string>> =>
  Cache.get(places, workspace).pipe(
    Effect.catchCause((cause) =>
      told('opening', workspace)(cause).pipe(Effect.as(Option.none<string>())),
    ),
  )

const warmCorpus = (
  place: Option.Option<string>,
): Effect.Effect<void, never, LoomCompiler | WorkspaceSource> =>
  entryOf(place).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (entry) =>
          LoomCompiler.pipe(
            Effect.flatMap((compiler) => Effect.asVoid(compiler.reach(entry))),
            Effect.catchCause(told('warming', entry)),
          ),
      }),
    ),
  )

const warmInTurn = (
  places: ReadonlyArray<Option.Option<string>>,
): Effect.Effect<void, never, LoomCompiler | WorkspaceSource> =>
  Effect.forEach(
    places,
    (place) =>
      Effect.sleep('10 millis').pipe(
        Effect.andThen(
          warmCorpus(place).pipe(Effect.provideService(Scheduler.PreventSchedulerYield, true)),
        ),
      ),
    { discard: true },
  )

const closeRemoved = (
  server: LanguageServer,
  services: Cache.Cache<string, ReadonlyArray<LanguageServicePlugin>>,
  projects: Cache.Cache<string, LanguageServerProject>,
  places: Places,
  removed: ReadonlyArray<string>,
): Effect.Effect<void, never, WorkspaceSource> =>
  WorkspaceSource.pipe(
    Effect.flatMap((source) => {
      const held = workspacesAt(
        source,
        server.workspaceFolders.all.map((folder) => folder.toString()),
      )
      return Effect.forEach(
        workspacesAt(source, removed).filter((workspace) => !Array.contains(held, workspace)),
        (workspace) => closeWorkspace(services, projects, places, workspace),
        { discard: true },
      )
    }),
  )

const openAdded = (
  places: Places,
  added: ReadonlyArray<string>,
): Effect.Effect<void, never, LoomCompiler | WorkspaceSource | Scope.Scope> =>
  WorkspaceSource.pipe(
    Effect.flatMap((source) =>
      Effect.forEach(workspacesAt(source, added), (workspace) => placeOpened(places, workspace)),
    ),
    Effect.flatMap((opened) => Effect.forkScoped(warmInTurn(opened))),
    Effect.asVoid,
  )

const urisOf = (folders: ReadonlyArray<{ readonly uri: string }>): ReadonlyArray<string> =>
  folders.map((folder) => folder.uri)

const watchFolders = (
  run: ServerRun<Served>,
  server: LanguageServer,
  services: Cache.Cache<string, ReadonlyArray<LanguageServicePlugin>>,
  projects: Cache.Cache<string, LanguageServerProject>,
  places: Places,
  reprojecting: Semaphore.Semaphore,
): void =>
  void server.workspaceFolders.onDidChange(
    ({ added, removed }) =>
      void run.runFork(
        reprojecting.withPermits(1)(
          closeRemoved(server, services, projects, places, urisOf(removed)).pipe(
            Effect.andThen(openAdded(places, urisOf(added))),
          ),
        ),
      ),
  )

const placeFirst = (places: Places, workspace: string, loom: string): Effect.Effect<void> =>
  Cache.getSuccess(places, workspace).pipe(
    Effect.flatMap((kept) =>
      Option.exists(kept, Option.isNone)
        ? Cache.set(places, workspace, Option.some(loom))
        : Effect.void,
    ),
  )

const watchPlaces = (run: ServerRun<Projecting>, server: LanguageServer, home: string, places: Places): void =>
  void server.fileWatcher.onDidChangeWatchedFiles(({ changes }) =>
    run.runSync(
      WorkspaceSource.pipe(
        Effect.flatMap((source) =>
          Effect.forEach(
            changes
              .filter((change) => change.type === FileChangeType.Created)
              .map((change) => URI.parse(change.uri))
              .filter(isLoom),
            (uri) => placeFirst(places, workspaceFor(source, home, uri), source.locationOf(uri)),
            { discard: true },
          ),
        ),
      ),
    ),
  )

const answerRequests = (
  run: ServerRun<Projecting>,
  server: LanguageServer,
  home: string,
  projects: Cache.Cache<string, LanguageServerProject>,
  places: Places,
  reprojecting: Semaphore.Semaphore,
  edited: Ref.Ref<ReadonlySet<string>>,
): void => {
  const answered = <A, E extends LoomFailure>(asking: Effect.Effect<A, E, Projecting>): Promise<A> =>
    run.runPromise(
      reprojecting
        .withPermits(1)(
          settleEdits(server, home, projects, places, edited).pipe(Effect.andThen(asking)),
        )
        .pipe(Effect.mapError(refusalOf)),
    )
  server.connection.onRequest(contentsRequest, (asked: unknown) =>
    run.runPromise(
      reprojecting.withPermits(1)(contentsFor(places, home, asked)).pipe(Effect.mapError(inWords)),
    ),
  )
  server.connection.onRequest(outlineRequest, (asked: unknown) =>
    answered(outlineFor(places, home, asked)),
  )
  server.connection.onRequest(conceptsRequest, (asked: unknown) =>
    answered(conceptsFor(places, home, asked)),
  )
  server.connection.onRequest(typesRequest, (asked: unknown) =>
    answered(typesFor(places, home, asked)),
  )
  server.connection.onRequest(editRequest, (asked: unknown) => answered(editFor(places, home, asked)))
}

const initialize = (
  run: ServerRun<Served>,
  server: LanguageServer,
  held: Held,
  params: InitializeParams,
): Effect.Effect<InitializeResult, Error, Served> =>
  Effect.gen(function* () {
    const workspaces = yield* servedWorkspaces(params)
    const home = Array.headNonEmpty(workspaces)
    const places = yield* Cache.makeWith(openedPlace, {
      capacity: Infinity,
      timeToLive: lifetimeOf,
    })
    const homePlace = yield* Cache.get(places, home)
    const otherPlaces = yield* Effect.forEach(Array.tailNonEmpty(workspaces), (workspace) =>
      placeOpened(places, workspace),
    )
    const compilers = yield* TypeScriptCompilers
    const languages = yield* LanguageServices
    const sdk = yield* compilers.sdkFor(params.initializationOptions, run.runPromise)
    const services = yield* Cache.make({
      capacity: Infinity,
      lookup: (workspace: string) => loomServicePlugins(run, sdk, languages.servicesOf, workspace),
    })
    const projects = yield* Cache.make({
      capacity: Infinity,
      lookup: (workspace: string) =>
        placeOpened(places, workspace).pipe(
          Effect.andThen(Cache.get(services, workspace)),
          Effect.flatMap((plugins) => Effect.sync(() => projectOver(run, server, plugins))),
        ),
    })
    yield* Ref.set(held, Option.some(projects))
    const plugins = yield* Cache.get(services, home)
    const reprojecting = yield* Semaphore.make(1)
    const edited = yield* Ref.make<ReadonlySet<string>>(new Set())
    yield* Effect.forkScoped(warmInTurn([homePlace, ...otherPlaces]))
    yield* Effect.sync(() => {
      watchFolders(run, server, services, projects, places, reprojecting)
      watchPlaces(run, server, home, places)
      answerRequests(run, server, home, projects, places, reprojecting, edited)
    })
    return server.initialize(
      params,
      workspaceProject(run, server, home, services, projects, places, reprojecting, edited),
      [...plugins],
    )
  }).pipe(Effect.mapError(inWords))

const servedOver = (connection: Connection): Effect.Effect<void, never, Served> =>
  Effect.gen(function* () {
    const files = yield* ServerFiles
    const held: Held = yield* Ref.make(Option.none<Cache.Cache<string, LanguageServerProject>>())
    yield* Effect.addFinalizer(() => disposeProjects(held))
    const fibers = yield* FiberSet.make()
    const context = yield* Effect.context<Served>()
    const runFork = yield* FiberSet.runtime(fibers)<Served>()
    const run: ServerRun<Served> = {
      runSync: Effect.runSyncWith(context),
      runSyncExit: Effect.runSyncExitWith(context),
      runPromise: promiseOver(runFork),
      runFork,
    }
    const server = files.serverOver(connection)
    yield* Effect.sync(() => {
      connection.onInitialize((params) => run.runPromise(initialize(run, server, held, params)))
      connection.onInitialized(() => server.initialized())
      connection.onShutdown(server.shutdown)
      connection.listen()
    })
  })

export const serve = (
  connectionWith: (options: ConnectionOptions) => Connection,
): Effect.Effect<void, never, Hosted | Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope
    const connection = yield* Effect.sync(() => connectionWith(optionsWithin(scope)))
    const own = yield* Layer.build(
      Layer.fresh(ServerServices).pipe(Layer.provideMerge(Logger.layer([loggerOver(connection)]))),
    )
    yield* servedOver(connection).pipe(Effect.provide(own))
  })
