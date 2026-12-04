import {
  BrowserMessageReader,
  BrowserMessageWriter,
  createMessageConnection,
  type MessageConnection,
} from 'vscode-jsonrpc/browser'
import type { CarriedTropes, Location, WorkspaceData } from '../../src/HostPage'
import { HostMessage } from './HostMessage'

export interface HostThread {
  readonly postMessage: (message: HostMessage, transfer: Array<MessagePort>) => void
}

export interface HostedServer {
  readonly connection: MessageConnection
  readonly keep: (workspace: Location, data: WorkspaceData) => Promise<void>
  readonly close: () => Promise<void>
}

export type Served = (
  id: string,
  workspaces: Readonly<Record<Location, WorkspaceData>>,
  tropes: CarriedTropes,
) => HostedServer

const answered = (
  thread: HostThread,
  asked: (reply: MessagePort) => HostMessage,
): Promise<void> =>
  new Promise((resolve) => {
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      resolve()
    }
    thread.postMessage(asked(channel.port2), [channel.port2])
  })

export const servedBy =
  (thread: HostThread, address: string): Served =>
  (id, workspaces, tropes) => {
    const channel = new MessageChannel()
    thread.postMessage(
      HostMessage.Serve({ id, port: channel.port2, address, workspaces, tropes }),
      [channel.port2],
    )
    const connection = createMessageConnection(
      new BrowserMessageReader(channel.port1),
      new BrowserMessageWriter(channel.port1),
    )
    return {
      connection,
      keep: (workspace, data) =>
        answered(thread, (reply) => HostMessage.Keep({ id, workspace, data, reply })),
      close: () =>
        answered(thread, (reply) => HostMessage.Close({ id, reply })).then(() => {
          connection.dispose()
          channel.port1.close()
        }),
    }
  }
