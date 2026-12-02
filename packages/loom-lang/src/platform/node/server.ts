import { Layer, Option } from 'effect'
import { createConnection, createServer } from '@volar/language-server/node'
import { statSync } from 'node:fs'
import { dirname } from 'node:path'
import { LoomConfig } from '@athrio/loom-config/LoomConfig'
import { workspaceOf } from '@athrio/loom-lang-services/LoomStore'
import { LanguagePackages } from '../../LanguagePackages'
import { TropePackagesFromStore } from '../../TropePackagesFromStore'
import { Environment } from '../../FileSystemSource'
import { servicesFromStore } from '../../ServicesFromStore'
import { typescriptSdkFor } from '../../TypeScriptCompilers'
import type { ServerEdge } from '../../ServerEdge'

export const edge: ServerEdge = {
  platform: Layer.mergeAll(LanguagePackages.layer, TropePackagesFromStore).pipe(
    Layer.provideMerge(Layer.orDie(Environment)),
    Layer.provideMerge(LoomConfig.layer),
  ),
  connection: () => createConnection(),
  serverOver: createServer,
  typescriptFor: typescriptSdkFor,
  servicesOf: servicesFromStore,
  workspaceOfFile: (uri) => workspaceOf(dirname(uri.fsPath)),
  modifiedAt: (uri) => Option.liftThrowable(() => statSync(uri.fsPath).mtimeMs)(),
  fallbackFolder: () => process.cwd(),
}
