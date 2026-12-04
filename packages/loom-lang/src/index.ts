import { Cause, Console, Effect } from 'effect'
import { serveOnMachine } from './MachineKit'

Effect.runFork(
  serveOnMachine.pipe(
    Effect.catchCause((cause) =>
      Console.error(Cause.pretty(cause)).pipe(Effect.andThen(Effect.sync(() => process.exit(1)))),
    ),
  ),
)
