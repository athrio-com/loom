import { Effect, Layer } from 'effect'
import { loadActive } from '@athrio/loom-lang-services/LanguageLoader'
import { installHostRuntime } from '@athrio/loom-lang-services/Runtime'
import { type ServicesOf } from './LoomLanguagePlugin'
import { LanguageServices } from './HostServices'

export const servicesFromStore: ServicesOf = (languages, workspace) =>
  Effect.sync(() => installHostRuntime()).pipe(Effect.andThen(loadActive(languages, workspace)))

export const LanguageServicesFromStore = Layer.succeed(LanguageServices, {
  servicesOf: servicesFromStore,
})
