import { Effect, FiberMap, Layer, Option, Ref, Stream } from 'effect'
import {
  InMemorySource,
  type Location,
  PageKit,
  serveOverPort,
  TropeShelf,
  type WorkspaceData,
} from '../../src/HostPage'
import { HostMessage } from './HostMessage'

type Serve = Extract<HostMessage, { readonly _tag: 'Serve' }>

type Held = Ref.Ref<ReadonlyMap<Location, WorkspaceData>>

interface Servers {
  readonly running: FiberMap.FiberMap<string>
  readonly kept: Ref.Ref<ReadonlyMap<string, Held>>
}

const served = (serve: Serve, held: Held): Effect.Effect<never> =>
  serveOverPort(serve.port).pipe(
    Effect.andThen(Effect.never),
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(PageKit, InMemorySource(serve.address, held), TropeShelf.carried(serve.tropes)),
    ),
  )

const answered = (reply: MessagePort, id: string): Effect.Effect<void> =>
  Effect.sync(() => reply.postMessage(id))

const handled = (servers: Servers, message: HostMessage): Effect.Effect<void> =>
  HostMessage.$match(message, {
    Serve: (serve) =>
      Ref.make<ReadonlyMap<Location, WorkspaceData>>(new Map(Object.entries(serve.workspaces))).pipe(
        Effect.tap((held) => Ref.update(servers.kept, (all) => new Map(all).set(serve.id, held))),
        Effect.flatMap((held) => FiberMap.run(servers.running, serve.id, served(serve, held))),
        Effect.asVoid,
      ),
    Keep: ({ id, workspace, data, reply }) =>
      Ref.get(servers.kept).pipe(
        Effect.flatMap((all) =>
          Option.match(Option.fromNullishOr(all.get(id)), {
            onNone: () => Effect.void,
            onSome: (held) =>
              Ref.update(held, (workspaces) => new Map(workspaces).set(workspace, data)),
          }),
        ),
        Effect.andThen(answered(reply, id)),
      ),
    Close: ({ id, reply }) =>
      FiberMap.remove(servers.running, id).pipe(
        Effect.andThen(
          Ref.update(servers.kept, (all) => new Map([...all].filter(([server]) => server !== id))),
        ),
        Effect.andThen(answered(reply, id)),
      ),
  })

const hosting: Effect.Effect<void> = Effect.all([
  FiberMap.make<string>(),
  Ref.make<ReadonlyMap<string, Held>>(new Map()),
]).pipe(
  Effect.flatMap(([running, kept]) =>
    Stream.fromEventListener<MessageEvent<HostMessage>>(globalThis, 'message').pipe(
      Stream.runForEach((event) => handled({ running, kept }, event.data)),
    ),
  ),
  Effect.scoped,
)

Effect.runFork(hosting)
