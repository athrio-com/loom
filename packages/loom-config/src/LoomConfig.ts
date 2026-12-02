import { Context, Effect, Layer, Option, pipe, Ref, Result, Schema } from 'effect'
import { parse as parseYaml } from 'yaml'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import {
  defaultWidth,
  editedSettings,
  manifestFileOf,
  manifestText,
  SettingsNotWritten,
  SettingsUnread,
  type WorkspaceManifest,
  WorkspaceManifestSchema,
} from './WorkspaceManifest'

export interface ResolvedConfig {
  readonly anchor: { readonly open?: string; readonly close?: string } | undefined
  readonly primary: string | undefined
  readonly languages: ReadonlyArray<string>
  readonly tropes?: ReadonlyArray<string>
  readonly settings: Record<string, Record<string, unknown>>
  readonly variables: Record<string, string>
  readonly ignore?: ReadonlyArray<string>
  readonly width: number
  readonly services: Record<string, string>
  readonly packageRoot: string | undefined
  readonly workspaceRoot: string | undefined
  readonly corpusDir: string | undefined
}

const empty: ResolvedConfig = {
  anchor: undefined,
  primary: undefined,
  languages: [],
  settings: {},
  variables: {},
  width: defaultWidth,
  services: {},
  packageRoot: undefined,
  workspaceRoot: undefined,
  corpusDir: undefined,
}

export const defaultCorpus = 'corpus'

export const findWorkspace = (dir: string): string | undefined => {
  if (existsSync(manifestFileOf(dir))) return dir
  const parent = dirname(dir)
  return parent === dir ? undefined : findWorkspace(parent)
}

const decodeManifest = Schema.decodeUnknownResult(WorkspaceManifestSchema)

const readManifest = (file: string): Result.Result<WorkspaceManifest, SettingsUnread> =>
  pipe(
    Result.try((): unknown => parseYaml(readFileSync(file, 'utf8'))),
    Result.flatMap(decodeManifest),
    Result.mapError((cause) => new SettingsUnread({ path: file, cause })),
  )

interface KeptManifest {
  readonly stamp: string
  readonly manifest: WorkspaceManifest | undefined
}

type KeptManifests = Ref.Ref<ReadonlyMap<string, KeptManifest>>

const stampOf = (file: string): Option.Option<string> =>
  Option.map(
    Option.fromNullishOr(statSync(file, { throwIfNoEntry: false })),
    (stats) => `${stats.mtimeMs}:${stats.size}`,
  )

const manifestAt = (kept: KeptManifests, file: string): Effect.Effect<WorkspaceManifest | undefined> =>
  Effect.sync(() => stampOf(file)).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(undefined),
        onSome: (stamp) =>
          Ref.get(kept).pipe(
            Effect.flatMap((manifests) =>
              pipe(
                Option.fromNullishOr(manifests.get(file)),
                Option.filter((entry) => entry.stamp === stamp),
                Option.match({
                  onSome: (entry) => Effect.succeed(entry.manifest),
                  onNone: () =>
                    Effect.suspend(() =>
                      Result.match(readManifest(file), {
                        onSuccess: (manifest) =>
                          Effect.succeed<WorkspaceManifest | undefined>(manifest),
                        onFailure: (unread) => Effect.as(Effect.logWarning(unread), undefined),
                      }),
                    ).pipe(
                      Effect.tap((manifest) =>
                        Ref.update(kept, (held) => new Map(held).set(file, { stamp, manifest })),
                      ),
                    ),
                }),
              ),
            ),
          ),
      }),
    ),
  )

const serviceFor = (id: string, language: { readonly service?: string }): string =>
  language.service ?? `@athrio/loom-service-${id}`

const servicesOf = (
  languages: Record<string, { readonly service?: string }> | undefined,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(languages ?? {}).map(([id, language]) => [id, serviceFor(id, language)]),
  )

const variablesOf = (
  variables: Record<string, string | number | boolean> | undefined,
): Record<string, string> =>
  Object.fromEntries(Object.entries(variables ?? {}).map(([name, value]) => [name, String(value)]))

const containerRoot = (dir: string, container: string, workspace: string): string | undefined => {
  if (basename(dir) === container) return dirname(dir)
  const parent = dirname(dir)
  return dir === workspace || parent === dir
    ? undefined
    : containerRoot(parent, container, workspace)
}

const corpusDirOf = (start: string, container: string, workspace: string): string => {
  const climb = (dir: string): string => {
    if (basename(dir) === container) return dir
    const parent = dirname(dir)
    return dir === workspace || parent === dir ? start : climb(parent)
  }
  return climb(start)
}

const resolveFromManifest = (
  manifest: WorkspaceManifest,
  workspace: string,
  from: string,
): ResolvedConfig => {
  const container = manifest.corpus ?? defaultCorpus
  return {
    anchor: manifest.anchor,
    primary: manifest.primary,
    languages: Object.keys(manifest.languages ?? {}),
    tropes: Option.getOrUndefined(Option.map(Option.fromNullishOr(manifest.tropes), Object.keys)),
    settings: manifest.settings ?? {},
    variables: variablesOf(manifest.variables),
    ignore: manifest.ignore,
    width: manifest.width ?? defaultWidth,
    services: servicesOf(manifest.languages),
    packageRoot: containerRoot(from, container, workspace),
    workspaceRoot: workspace,
    corpusDir: corpusDirOf(from, container, workspace),
  }
}

const isFolder = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false

const writingSettings = (
  workspace: string,
  write: (file: string) => void,
): Effect.Effect<void, SettingsNotWritten> => {
  const file = manifestFileOf(workspace)
  return Effect.try({
    try: () => {
      mkdirSync(dirname(file), { recursive: true })
      write(file)
    },
    catch: (cause) => new SettingsNotWritten({ path: file, cause }),
  })
}

export class LoomConfig extends Context.Service<LoomConfig>()('LoomConfig', {
  make: Effect.gen(function* () {
    const kept: KeptManifests = yield* Ref.make<ReadonlyMap<string, KeptManifest>>(new Map())
    return {
      resolve: (fromPath: string): Effect.Effect<ResolvedConfig> =>
        Effect.gen(function* () {
          if (fromPath === '') return empty
          const from = yield* Effect.sync(() => (isFolder(fromPath) ? fromPath : dirname(fromPath)))
          const workspace = yield* Effect.sync(() => findWorkspace(from))
          if (workspace === undefined) return empty
          const manifest = yield* manifestAt(kept, manifestFileOf(workspace))
          return manifest === undefined ? empty : resolveFromManifest(manifest, workspace, from)
        }),

      manifest: (fromDir: string): Effect.Effect<WorkspaceManifest | undefined> =>
        Effect.sync(() => findWorkspace(fromDir)).pipe(
          Effect.flatMap((workspace) =>
            workspace === undefined
              ? Effect.succeed(undefined)
              : manifestAt(kept, manifestFileOf(workspace)),
          ),
        ),

      materialize: (
        workspace: string,
        manifest: WorkspaceManifest,
      ): Effect.Effect<void, SettingsNotWritten> =>
        writingSettings(workspace, (file) => writeFileSync(file, manifestText(manifest))),

      edit: (
        workspace: string,
        path: ReadonlyArray<string>,
        value: unknown,
      ): Effect.Effect<void, SettingsNotWritten> =>
        writingSettings(workspace, (file) =>
          writeFileSync(
            file,
            editedSettings(existsSync(file) ? readFileSync(file, 'utf8') : '', path, value),
          ),
        ),
    }
  }),
}) {
  static readonly layer = Layer.effect(this, this.make)
}
