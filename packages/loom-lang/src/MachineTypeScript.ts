import { Data, Effect, Layer, Option, pipe, Result, Schema } from 'effect'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import {
  fetchedExecutable,
  fetchedTypeScriptDir,
  fetchTypeScript,
  standalone,
  typeScriptVersion,
} from '@athrio/loom-lang-services/LoomStore'
import {
  type FetchedTypeScript,
  type TypescriptSdkApi,
} from '@athrio/loom-lang-services/LanguageService'
import { inWords } from '#ast/LoomFailure'
import { type RunPromise, TypeScriptCompilers } from './HostServices'

const EditorTsdkSchema = Schema.Struct({
  typescript: Schema.Struct({ tsdk: Schema.String }),
})

const editorTsdk = (options: unknown): Option.Option<string> =>
  pipe(
    Schema.decodeUnknownOption(EditorTsdkSchema)(options),
    Option.map((decoded) => decoded.typescript.tsdk),
    Option.filter((tsdk) => existsSync(join(tsdk, 'typescript.js'))),
  )

const installedTsdk = (from: string): Option.Option<string> =>
  Option.map(
    Option.liftThrowable(() => createRequire(from).resolve('typescript/lib/typescript.js'))(),
    dirname,
  )

const besideLoom = (): Option.Option<string> =>
  standalone ? Option.none() : installedTsdk(import.meta.url)

const classicTsdk = (options: unknown, folder: string): Option.Option<string> =>
  pipe(
    installedTsdk(join(folder, 'package.json')),
    Option.orElse(() => editorTsdk(options)),
    Option.orElse(besideLoom),
  )

type TypeScript = typeof import('typescript')

export class ClassicTypeScriptMissing extends Data.TaggedError('ClassicTypeScriptMissing')<{
  readonly folder: string
  readonly tsdk: Option.Option<string>
  readonly cause?: unknown
}> {}

export const classicTypeScript = (
  options: unknown,
): ((folder: string) => Result.Result<TypeScript, ClassicTypeScriptMissing>) => {
  const loaded = new Map<string, TypeScript>()
  const load = (folder: string, tsdk: string): Result.Result<TypeScript, ClassicTypeScriptMissing> =>
    Option.match(Option.fromNullishOr(loaded.get(tsdk)), {
      onSome: (ts) => Result.succeed(ts),
      onNone: () =>
        pipe(
          Result.try((): TypeScript => {
            const file = join(tsdk, 'typescript.js')
            return createRequire(file)(file)
          }),
          Result.map((ts) => {
            loaded.set(tsdk, ts)
            return ts
          }),
          Result.mapError(
            (cause) => new ClassicTypeScriptMissing({ folder, tsdk: Option.some(tsdk), cause }),
          ),
        ),
    })
  return (folder) =>
    Option.match(classicTsdk(options, folder), {
      onNone: () => Result.fail(new ClassicTypeScriptMissing({ folder, tsdk: Option.none() })),
      onSome: (tsdk) => load(folder, tsdk),
    })
}

export class TypeScriptNotFetched extends Data.TaggedError('TypeScriptNotFetched')<{
  readonly version: string
  readonly folder: string
  readonly cause: unknown
}> {}

const fetchedTypeScript = (run: RunPromise): Effect.Effect<FetchedTypeScript> =>
  Effect.gen(function* () {
    const folder = fetchedTypeScriptDir(typeScriptVersion)
    const once = yield* Effect.cached(
      fetchTypeScript(typeScriptVersion).pipe(
        Effect.mapError(
          (error) =>
            new TypeScriptNotFetched({ version: typeScriptVersion, folder, cause: error.cause }),
        ),
      ),
    )
    return {
      version: typeScriptVersion,
      executable: fetchedExecutable(typeScriptVersion),
      fetch: () => run(Effect.asVoid(once).pipe(Effect.mapError(inWords))),
    }
  })

export const typescriptSdkFor = (
  options: unknown,
  run: RunPromise,
): Effect.Effect<TypescriptSdkApi> =>
  Effect.map(fetchedTypeScript(run), (fetched) => {
    const classic = classicTypeScript(options)
    return { classic: (folder) => Result.mapError(classic(folder), inWords), fetched }
  })

export const MachineTypeScript = Layer.succeed(TypeScriptCompilers, { sdkFor: typescriptSdkFor })
