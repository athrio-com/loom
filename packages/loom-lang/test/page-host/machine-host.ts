import { Console, Effect } from 'effect'
import { MachineKit, serveOverStdio } from '../../src/Host'

Effect.runFork(
  serveOverStdio.pipe(
    Effect.andThen(Console.log('The host has started its server')),
    Effect.andThen(Effect.never),
    Effect.scoped,
    Effect.provide(MachineKit),
  ),
)
