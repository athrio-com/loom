import { Effect } from 'effect'
import { serveOnMachine } from './MachineKit'

Effect.runFork(serveOnMachine)
