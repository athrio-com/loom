import type { Effect, Layer } from 'effect'
import type { Hosted } from './HostContract'

export type NamedIn<R> = R extends { readonly key: infer K extends string }
  ? [Extract<Hosted, { readonly key: K }>] extends [never]
    ? R
    : Extract<Hosted, { readonly key: K }>
  : R

export const presented = <ROut, E, RIn>(
  layer: Layer.Layer<ROut, E, RIn>,
): Layer.Layer<NamedIn<ROut>, E, NamedIn<RIn>> =>
  layer as unknown as Layer.Layer<NamedIn<ROut>, E, NamedIn<RIn>>

export const presentedEffect = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, NamedIn<R>> => effect as unknown as Effect.Effect<A, E, NamedIn<R>>
