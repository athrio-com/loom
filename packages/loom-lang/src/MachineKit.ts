import { Effect, Layer, Option } from 'effect'
import { type Connection, type ConnectionOptions, createServer } from '@volar/language-server/node'
import { createConnection as connectionOver, ProposedFeatures } from 'vscode-languageserver/node'
import { LoomConfig } from '@athrio/loom-config/LoomConfig'
import { ServerFiles, type ServerFilesApi } from './HostServices'
import { serve } from './LoomServer'
import { FileSystemEnvironment } from './FileSystemSource'
import { TropeShelfFromStore } from './TropeShelfFromStore'
import { MachineTypeScript } from './MachineTypeScript'
import { LanguageServicesFromStore } from './ServicesFromStore'

export const MachineFiles = Layer.effect(
  ServerFiles,
  Effect.sync(
    (): ServerFilesApi => ({
      serverOver: createServer,
      fallbackFolder: Option.some(process.cwd()),
    }),
  ),
)

export const MachineKit = Layer.mergeAll(
  FileSystemEnvironment,
  TropeShelfFromStore,
  MachineTypeScript,
  LanguageServicesFromStore,
  MachineFiles,
).pipe(Layer.provide(LoomConfig.layer))

export const connectionFromCommandLine = (options: ConnectionOptions): Connection =>
  connectionOver(ProposedFeatures.all, options)

export const connectionOverStdio = (options: ConnectionOptions): Connection =>
  connectionOver(ProposedFeatures.all, process.stdin, process.stdout, options)

export const serveOnMachine: Effect.Effect<never> = serve(connectionFromCommandLine).pipe(
  Effect.andThen(Effect.never),
  Effect.scoped,
  Effect.provide(MachineKit),
)
