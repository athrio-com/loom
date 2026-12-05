import { Effect, Layer, Option } from 'effect'
import { Console } from 'node:console'
import { Writable } from 'node:stream'
import { format } from 'node:util'
import { type Connection, type ConnectionOptions, createServer } from '@volar/language-server/node'
import {
  createConnection as connectionOver,
  MessageType,
  ProposedFeatures,
} from 'vscode-languageserver/node'
import { LoomConfig } from '@athrio/loom-config/LoomConfig'
import { ServerFiles, type ServerFilesApi } from './HostServices'
import { editorLog, serve } from './LoomServer'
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

const linesTo = (send: (line: string) => void): Writable =>
  new Writable({
    write: (text: Buffer, _encoding, written) => {
      send(text.toString().replace(/\n$/, ''))
      written()
    },
  })

const consoleOver = (connection: Connection): Console => {
  const log = editorLog(connection)
  return {
    ...new Console({ stdout: linesTo(log(MessageType.Log)), stderr: linesTo(log(MessageType.Error)) }),
    info: (...said: ReadonlyArray<unknown>) => log(MessageType.Info)(format(...said)),
    warn: (...said: ReadonlyArray<unknown>) => log(MessageType.Warning)(format(...said)),
  }
}

const withConsoleSent = (connection: Connection): Connection => {
  Object.assign(console, consoleOver(connection))
  return connection
}

export const connectionFromCommandLine = (options: ConnectionOptions): Connection =>
  withConsoleSent(connectionOver(ProposedFeatures.all, options))

export const connectionOverStdio = (options: ConnectionOptions): Connection =>
  withConsoleSent(connectionOver(ProposedFeatures.all, process.stdin, process.stdout, options))

export const serveOnMachine: Effect.Effect<never> = serve(connectionFromCommandLine).pipe(
  Effect.andThen(Effect.never),
  Effect.scoped,
  Effect.provide(MachineKit),
)
