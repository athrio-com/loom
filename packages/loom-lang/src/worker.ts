import { Deferred, Effect, Option, Schema } from 'effect'
import { startLanguageServer } from './LoomServer'
import { started, WorkerStart } from './platform/browser/server'

type Heard = (event: { readonly data: unknown }) => void

const scope = globalThis as unknown as {
  readonly addEventListener: (type: 'message', listener: Heard) => void
  readonly removeEventListener: (type: 'message', listener: Heard) => void
}

const startOf = Schema.decodeUnknownOption(WorkerStart)

const startHeard: Effect.Effect<WorkerStart> = Effect.callback((resume) => {
  const heard: Heard = (event) =>
    Option.match(startOf(event.data), {
      onNone: () => undefined,
      onSome: (begun) => {
        scope.removeEventListener('message', heard)
        resume(Effect.succeed(begun))
      },
    })
  scope.addEventListener('message', heard)
  return Effect.sync(() => scope.removeEventListener('message', heard))
})

Effect.runFork(
  startHeard.pipe(
    Effect.flatMap((begun) => Deferred.succeed(started, begun)),
    Effect.andThen(Effect.sync(startLanguageServer)),
  ),
)
