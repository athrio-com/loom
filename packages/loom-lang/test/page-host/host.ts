import { Effect, FiberMap, Layer, Ref, Stream } from 'effect'
import {
  InMemorySource,
  type Location,
  PageKit,
  serveOverPort,
  TropeShelf,
  type WorkspaceData,
} from '../../src/HostPage'
import { HostMessage, HostReply } from './HostMessage'

type Serve = Extract<HostMessage, { readonly _tag: 'Serve' }>

const served = (serve: Serve): Effect.Effect<never> =>
  Ref.make<ReadonlyMap<Location, WorkspaceData>>(new Map(Object.entries(serve.workspaces))).pipe(
    Effect.flatMap((held) =>
      serveOverPort(serve.port).pipe(
        Effect.andThen(Effect.never),
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            PageKit,
            InMemorySource(serve.address, held),
            TropeShelf.carried(serve.tropes),
          ),
        ),
      ),
    ),
  )

const handled = (servers: FiberMap.FiberMap<string>, message: HostMessage): Effect.Effect<void> =>
  HostMessage.$match(message, {
    Serve: (serve) => FiberMap.run(servers, serve.id, served(serve)).pipe(Effect.asVoid),
    Close: ({ id }) =>
      FiberMap.remove(servers, id).pipe(
        Effect.andThen(Effect.sync(() => globalThis.postMessage(HostReply.Closed({ id })))),
      ),
  })

const hosting: Effect.Effect<void> = FiberMap.make<string>().pipe(
  Effect.flatMap((servers) =>
    Stream.fromEventListener<MessageEvent<HostMessage>>(globalThis, 'message').pipe(
      Stream.runForEach((event) => handled(servers, event.data)),
    ),
  ),
  Effect.scoped,
)

Effect.runFork(hosting)
