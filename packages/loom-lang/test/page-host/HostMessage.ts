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
  Close: { readonly id: string }
}>

export const HostMessage = Data.taggedEnum<HostMessage>()

export type HostReply = Data.TaggedEnum<{
  Closed: { readonly id: string }
}>

export const HostReply = Data.taggedEnum<HostReply>()
