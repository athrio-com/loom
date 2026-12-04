import { Effect, type Layer, type Scope } from 'effect'
import type {
  Hosted,
  LanguageServices,
  ServerFiles,
  TropeShelf,
  TypeScriptCompilers,
} from './HostContract'
import { presented, presentedEffect } from './ContractNames'
import * as Machine from './MachineKit'
import * as Compilers from './MachineTypeScript'
import * as Store from './ServicesFromStore'
import * as Shelf from './TropeShelfFromStore'
import { serve } from './LoomServer'

export * from './HostContract'

export const MachineKit: Layer.Layer<Hosted> = presented(Machine.MachineKit)

export const MachineFiles: Layer.Layer<ServerFiles> = presented(Machine.MachineFiles)

export const MachineTypeScript: Layer.Layer<TypeScriptCompilers> = presented(
  Compilers.MachineTypeScript,
)

export const LanguageServicesFromStore: Layer.Layer<LanguageServices> = presented(
  Store.LanguageServicesFromStore,
)

export const TropeShelfFromStore: Layer.Layer<TropeShelf> = presented(Shelf.TropeShelfFromStore)

export const serveOverStdio: Effect.Effect<void, never, Hosted | Scope.Scope> = presentedEffect(
  Effect.suspend(() => serve(Machine.connectionOverStdio())),
)

export const serveOnMachine: Effect.Effect<never> = Machine.serveOnMachine
