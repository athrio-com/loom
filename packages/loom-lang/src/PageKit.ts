import { Layer } from 'effect'
import {
  BrowserMessageReader,
  BrowserMessageWriter,
  type Connection,
  createConnection,
} from 'vscode-languageserver/browser'
import { LanguageServices, ServerFiles, TypeScriptCompilers } from './HostServices'
import { LoomDiskCache } from './LoomDiskCache'

export const PageKit = Layer.mergeAll(
  LanguageServices.builtIn,
  TypeScriptCompilers.none,
  ServerFiles.none,
  LoomDiskCache.none,
)

export const connectionOverPort = (port: MessagePort): Connection =>
  createConnection(new BrowserMessageReader(port), new BrowserMessageWriter(port))
