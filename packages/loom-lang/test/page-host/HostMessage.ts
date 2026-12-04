import { Data } from 'effect'
import type { CarriedTropes, Location, WorkspaceData } from '../../src/HostPage'

export type HostMessage = Data.TaggedEnum<{
  Serve: {
    readonly id: string
    readonly port: MessagePort
    readonly address: string
    readonly workspaces: Readonly<Record<Location, WorkspaceData>>
    readonly tropes: CarriedTropes
  }
  Keep: {
    readonly id: string
    readonly workspace: Location
    readonly data: WorkspaceData
    readonly reply: MessagePort
  }
  Close: { readonly id: string; readonly reply: MessagePort }
}>

export const HostMessage = Data.taggedEnum<HostMessage>()
