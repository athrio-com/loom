import { Effect, Layer, Option } from 'effect'
import { type Connection, createConnection, createServer } from '@volar/language-server/node'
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

export const connectionFromCommandLine = (): Connection => createConnection()

export const connectionOverStdio = (): Connection =>
  connectionOver(ProposedFeatures.all, process.stdin, process.stdout)

export const serveOnMachine: Effect.Effect<never> = Effect.suspend(() =>
  serve(connectionFromCommandLine()),
).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.provide(MachineKit))
