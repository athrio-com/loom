import { Data, Deferred, Effect, Layer, Option, Result, Schema } from 'effect'
import {
  BrowserMessageReader,
  BrowserMessageWriter,
  createConnection,
} from 'vscode-languageserver/browser'
import { createServerBase } from '@volar/language-server/lib/server'
import { LoomLanguage } from '@athrio/loom-lang-services/LoomLanguage'
import { ProseLanguage } from '@athrio/loom-lang-services/ProseLanguage'
import type { TypescriptSdkApi } from '@athrio/loom-lang-services/LanguageService'
import { LoomCorpusAstBuilder } from '#ast/LoomCorpusAstBuilder'
import { inWords } from '#ast/LoomFailure'
import { LanguagePackages } from '../../LanguagePackages'
import { TropePackages, type TropeShelf, tropesWith } from '../../TropePackages'
import { RemoteEnvironment, storageOverPort } from '../../WorkspaceSource'
import type { ServerEdge } from '../../ServerEdge'

export const WorkerStart = Schema.Struct({
  language: Schema.instanceOf(MessagePort),
  storage: Schema.instanceOf(MessagePort),
  address: Schema.String,
  tropes: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
})
export type WorkerStart = typeof WorkerStart.Type

export const started: Deferred.Deferred<WorkerStart> = Effect.runSync(Deferred.make<WorkerStart>())

const start = (): WorkerStart => Effect.runSync(Deferred.await(started))

const carriedShelf =
  (carried: WorkerStart['tropes']): TropeShelf =>
  (_workspace, tropes) => {
    const held = Object.entries(carried).filter(([id]) => tropes.includes(id))
    return {
      key: JSON.stringify(held.map(([id]) => id)),
      looms: Effect.succeed(
        new Map(
          held.flatMap(([id, looms]) =>
            Object.entries(looms).map(([name, text]) => [`trope:${id}/${name}`, text] as const),
          ),
        ),
      ),
    }
  }

export class TypeScriptNotInPage extends Data.TaggedError('TypeScriptNotInPage')<{}> {}

const noTypeScript: TypescriptSdkApi = {
  classic: () => Result.fail(inWords(new TypeScriptNotInPage())),
  fetched: {
    version: '',
    executable: '',
    fetch: () => Promise.reject(inWords(new TypeScriptNotInPage())),
  },
}

const pagePlatform = Layer.unwrap(
  Effect.map(Deferred.await(started), ({ storage, address, tropes }) =>
    Layer.mergeAll(
      LanguagePackages.layer,
      Layer.effect(TropePackages, tropesWith(carriedShelf(tropes))).pipe(
        Layer.provide(LoomCorpusAstBuilder.layer),
      ),
    ).pipe(
      Layer.provideMerge(RemoteEnvironment(address)),
      Layer.provide(storageOverPort(storage)),
    ),
  ),
)

export const edge: ServerEdge = {
  platform: pagePlatform,
  connection: () => {
    const { language } = start()
    return createConnection(new BrowserMessageReader(language), new BrowserMessageWriter(language))
  },
  serverOver: (connection) =>
    createServerBase(connection, {
      timer: { setImmediate: (callback, ...args) => void setTimeout(callback, 0, ...args) },
    }),
  typescriptFor: () => Effect.succeed(noTypeScript),
  servicesOf: () => Effect.succeed([LoomLanguage, ProseLanguage]),
  workspaceOfFile: () => Option.none(),
  modifiedAt: () => Option.none(),
  fallbackFolder: () => start().address,
}
