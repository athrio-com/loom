import type { CodegenContext, LanguagePlugin, VirtualCode } from '@volar/language-core'
import type { LanguageServicePlugin } from '@volar/language-service'
import type {} from '@volar/typescript'
import { Array, Effect, type Exit, type Fiber, Layer, Option } from 'effect'
import type * as ts from 'typescript'
import { URI, Utils } from 'vscode-uri'
import { type Source } from '#ast/LoomCorpusAstBuilder'
import { describe, lineOf } from '#ast/LoomFailure'
import { DocumentSource, LoomCompiler } from './LoomCompiler'
import { LoomFormatter } from './LoomFormatter'
import { WorkspaceSource } from './WorkspaceSource'
import { WorkspaceSettings } from './WorkspaceSettings'
import { LanguagePackages } from './LanguagePackages'
import {
  Composition,
  type CompositionApi,
  FrameQuery,
  type FrameQueryApi,
  type LanguageService,
  TypescriptSdk,
  type TypescriptSdkApi,
} from '@athrio/loom-lang-services/LanguageService'
import { ActiveLanguages, LanguageRegistry } from '@athrio/loom-lang-services/LanguageRegistry'

const editorSource = (
  documents: DocumentSource['Service'],
  shown: string,
  snapshot: ts.IScriptSnapshot,
): Source => ({
  read: (path) =>
    path === shown ? Effect.succeed(snapshot.getText(0, snapshot.getLength())) : documents.read(path),
  list: documents.list,
})

const associate = (
  compiler: LoomCompiler['Service'],
  source: WorkspaceSource['Service'],
  ctx: CodegenContext<URI>,
  entry: string,
): Effect.Effect<void> =>
  compiler.reach(entry).pipe(
    Effect.flatMap((deps) =>
      Effect.forEach(
        deps,
        (dep) => Effect.sync(() => ctx.getAssociatedScript(source.uriOf(dep))),
        { discard: true },
      ),
    ),
  )

const virtualCodeOf = (
  uri: URI,
  snapshot: ts.IScriptSnapshot,
  ctx: CodegenContext<URI>,
): Effect.Effect<VirtualCode, never, LoomCompiler | DocumentSource | WorkspaceSource> =>
  Effect.gen(function* () {
    const compiler = yield* LoomCompiler
    const documents = yield* DocumentSource
    const source = yield* WorkspaceSource
    const shown = source.locationOf(uri)
    const tree = yield* compiler.compile(editorSource(documents, shown, snapshot), shown)
    yield* associate(compiler, source, ctx, shown)
    return tree
  })

export interface ServerRun<R> {
  readonly runSync: <A, E>(effect: Effect.Effect<A, E, R>) => A
  readonly runSyncExit: <A, E>(effect: Effect.Effect<A, E, R>) => Exit.Exit<A, E>
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E, R>) => Promise<A>
  readonly runFork: <A, E>(effect: Effect.Effect<A, E, R>) => Fiber.Fiber<A, E>
}

export const loomLanguagePlugin = (
  run: ServerRun<LoomCompiler | DocumentSource | WorkspaceSource>,
): LanguagePlugin<URI> => ({
  getLanguageId: (uri) => (uri.path.endsWith('.loom') ? 'loom' : undefined),
  createVirtualCode: (uri, languageId, snapshot, ctx) =>
    languageId === 'loom' ? run.runSync(virtualCodeOf(uri, snapshot, ctx)) : undefined,
  updateVirtualCode: (uri, _previous, snapshot, ctx) =>
    run.runSync(virtualCodeOf(uri, snapshot, ctx)),
  disposeVirtualCode: (uri) =>
    run.runSync(
      Effect.all([LoomCompiler, WorkspaceSource]).pipe(
        Effect.flatMap(([compiler, source]) =>
          Effect.asVoid(compiler.invalidate(source.locationOf(uri))),
        ),
      ),
    ),
})

const dedupeByName = (
  plugins: ReadonlyArray<LanguageServicePlugin>,
): ReadonlyArray<LanguageServicePlugin> =>
  Array.fromIterable(new Map(plugins.map((plugin) => [plugin.name ?? plugin, plugin])).values())

const collect = (
  active: ReadonlyArray<LanguageService>,
  sdk: TypescriptSdkApi,
  settings: Record<string, Record<string, unknown>>,
  frameQuery: FrameQueryApi,
  composition: CompositionApi,
): Effect.Effect<ReadonlyArray<LanguageServicePlugin>> =>
  Effect.gen(function* () {
    const registry = yield* LanguageRegistry
    const collected = yield* Effect.forEach(registry.all, (service) =>
      service
        .plugins({ settings: settings[service.id] ?? {} })
        .pipe(Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<LanguageServicePlugin>))),
    )
    return dedupeByName(collected.flat())
  }).pipe(
    Effect.provide(LanguageRegistry.layer),
    Effect.provide(Layer.succeed(ActiveLanguages, { all: active })),
    Effect.provideService(TypescriptSdk, sdk),
    Effect.provideService(FrameQuery, frameQuery),
    Effect.provideService(Composition, composition),
  )

const frameQueryOver = (
  run: ServerRun<LoomCompiler | LoomFormatter>,
  source: WorkspaceSource['Service'],
  languages: ReadonlyArray<LanguageService>,
  workspace: string,
): FrameQueryApi => ({
  diagnostics: (path) =>
    run.runSync(LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.diagnose(path)))),
  definition: (path, offset) =>
    run.runSync(
      LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.definition(path, offset))),
    ),
  references: (path, offset) =>
    run.runSync(
      LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.references(path, offset))),
    ),
  hover: (path, offset) =>
    run.runSync(LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.hover(path, offset)))),
  links: (path, start, end) =>
    run.runSync(
      LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.links(path, start, end))),
    ),
  approvals: (path, start, end) =>
    run.runSync(
      LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.approvals(path, start, end))),
    ),
  moves: (path, offset) =>
    run.runSync(LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.moves(path, offset)))),
  symbols: (query) =>
    run.runSync(
      LoomCompiler.pipe(
        Effect.flatMap((compiler) =>
          compiler.symbols(
            source.locationOf(Utils.joinPath(source.uriOf(workspace), 'workspace.loom')),
            query,
          ),
        ),
      ),
    ),
  rename: (path, offset) =>
    run.runSync(LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.rename(path, offset)))),
  renameRange: (path, offset) =>
    run.runSync(
      LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.renameRange(path, offset))),
    ),
  navigationRange: (path, offset) =>
    run.runSync(
      LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.navigationRange(path, offset))),
    ),
  semanticTokens: (path) =>
    run.runSync(LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.semanticTokens(path)))),
  hints: (path) =>
    run.runSync(LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.hints(path)))),
  boxes: (path) =>
    run.runSync(LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.boxes(path)))),
  completions: (path, offset) =>
    run.runSync(
      LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.completions(path, offset))),
    ),
  contracts: (path) =>
    run
      .runSync(LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.contracts(path))))
      .filter((contract) => languages.some((language) => language.id === contract.language)),
  format: (path, text) =>
    run.runPromise(
      LoomFormatter.pipe(Effect.flatMap((formatter) => formatter.format(path, text, languages))),
    ),
  locationOf: source.locationOf,
  uriOf: source.uriOf,
})

const compositionOver = (run: ServerRun<LoomCompiler>): CompositionApi => ({
  rootsFor: (path) =>
    run.runSync(LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.composition(path)))),
  promisedIn: (path, rootId) =>
    run.runSync(
      LoomCompiler.pipe(Effect.flatMap((compiler) => compiler.promised(path, rootId))),
    ),
})

export type ServicesOf = (
  languages: ReadonlyArray<string>,
  workspace: string,
) => Effect.Effect<ReadonlyArray<LanguageService>>

export const loomServicePlugins = (
  run: ServerRun<LoomCompiler | LoomFormatter>,
  sdk: TypescriptSdkApi,
  servicesOf: ServicesOf,
  workspace: string,
): Effect.Effect<ReadonlyArray<LanguageServicePlugin>, never, WorkspaceSettings | WorkspaceSource> =>
  Effect.gen(function* () {
    const workspaceSettings = yield* WorkspaceSettings
    const source = yield* WorkspaceSource
    const manifest = Option.getOrUndefined(
      yield* workspaceSettings.manifest(workspace).pipe(
        Effect.mapError((failure) => new Error(lineOf(describe(failure)))),
        Effect.orDie,
      ),
    )
    const languages = Object.keys(manifest?.languages ?? {})
    const settings = manifest?.settings ?? {}
    const active = yield* servicesOf(languages, workspace)
    const packages = yield* Effect.serviceOption(LanguagePackages)
    yield* Option.match(packages, {
      onNone: () => Effect.void,
      onSome: (held) => held.hold(workspace, active),
    })
    return yield* collect(
      active,
      sdk,
      settings,
      frameQueryOver(run, source, active, workspace),
      compositionOver(run),
    )
  })
