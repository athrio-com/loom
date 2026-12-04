import {
  BrowserMessageReader,
  BrowserMessageWriter,
  createMessageConnection,
  type MessageConnection,
} from 'vscode-jsonrpc/browser'
import type { CarriedTropes, Location, WorkspaceData } from '../../src/HostPage'
import { HostMessage, type HostReply } from './HostMessage'

export interface HostedServer {
  readonly connection: MessageConnection
  readonly close: () => Promise<void>
}

export type Served = (
  id: string,
  workspaces: Readonly<Record<Location, WorkspaceData>>,
  tropes: CarriedTropes,
) => HostedServer

const closed = (worker: Worker, id: string): Promise<void> =>
  new Promise((resolve) => {
    const heard = (event: MessageEvent<HostReply>): void => {
      if (event.data.id !== id) return
      worker.removeEventListener('message', heard)
      resolve()
    }
    worker.addEventListener('message', heard)
    worker.postMessage(HostMessage.Close({ id }))
  })

export const servedBy =
  (worker: Worker, address: string): Served =>
  (id, workspaces, tropes) => {
    const channel = new MessageChannel()
    worker.postMessage(
      HostMessage.Serve({ id, port: channel.port2, address, workspaces, tropes }),
      [channel.port2],
    )
    const connection = createMessageConnection(
      new BrowserMessageReader(channel.port1),
      new BrowserMessageWriter(channel.port1),
    )
    return {
      connection,
      close: () =>
        closed(worker, id).then(() => {
          connection.dispose()
          channel.port1.close()
        }),
    }
  }
