import { Array, Context, Effect, Layer, Option, Ref } from 'effect'
import { type Location } from '@athrio/loom-ast/LoomCorpusAst'
import {
  type LanguageService,
  type ServiceError,
  type SpecifierRequest,
} from '@athrio/loom-lang-services/LanguageService'
import { extensionLanguage } from '#ast/ProductBuilder'
import { WorkspaceSource } from './WorkspaceSource'
import { WorkspaceSettings } from './WorkspaceSettings'

export interface LanguagePackagesApi {
  readonly hold: (
    workspace: Location,
    services: ReadonlyArray<LanguageService>,
  ) => Effect.Effect<void>
  readonly moduleSpecifier: (
    request: SpecifierRequest,
  ) => Effect.Effect<Option.Option<string>, ServiceError>
  readonly languagesFor: (loom: Location) => Effect.Effect<Option.Option<ReadonlyArray<string>>>
}

export type PackageLoader = (
  workspace: Location,
  languages: ReadonlyArray<string>,
) => Effect.Effect<ReadonlyArray<LanguageService>>

const servedBy = (service: LanguageService): ReadonlyArray<string> => [
  service.id,
  ...service.extensions.map(extensionLanguage),
]

type Question<A> = Effect.Effect<Option.Option<A>, ServiceError>

export const packagesWith = (
  loader: Option.Option<PackageLoader>,
): Effect.Effect<LanguagePackagesApi, never, WorkspaceSource | WorkspaceSettings> =>
  Effect.gen(function* () {
    const source = yield* WorkspaceSource
    const settings = yield* WorkspaceSettings
    const held = yield* Ref.make<ReadonlyMap<Location, ReadonlyArray<LanguageService>>>(new Map())

    const hold = (workspace: Location, services: ReadonlyArray<LanguageService>) =>
      Ref.update(held, (kept) => new Map(kept).set(workspace, services))

    const servicesFor = (
      load: PackageLoader,
      workspace: Location,
      languages: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<LanguageService>> =>
      Array.isReadonlyArrayNonEmpty(languages)
        ? load(workspace, languages).pipe(Effect.tap((services) => hold(workspace, services)))
        : Effect.succeed<ReadonlyArray<LanguageService>>([])

    const knownPackagesOf = (
      loom: Location,
    ): Effect.Effect<Option.Option<ReadonlyArray<LanguageService>>> =>
      settings.resolve(loom).pipe(
        Effect.flatMap(({ languages }) =>
          Option.match(Option.fromNullishOr(languages), {
            onNone: () => Effect.succeed(Option.none<ReadonlyArray<LanguageService>>()),
            onSome: (activated) => {
              const workspace = Option.getOrElse(source.workspaceOf(loom), () => loom)
              return Ref.get(held).pipe(
                Effect.flatMap((kept) =>
                  Option.match(Option.fromNullishOr(kept.get(workspace)), {
                    onSome: (services) => Effect.succeed(Option.some(services)),
                    onNone: () =>
                      Option.match(loader, {
                        onNone: () => Effect.succeed(Option.none<ReadonlyArray<LanguageService>>()),
                        onSome: (load) =>
                          Effect.map(servicesFor(load, workspace, activated), Option.some),
                      }),
                  }),
                ),
              )
            },
          }),
        ),
      )

    const packagesOf = (loom: Location): Effect.Effect<ReadonlyArray<LanguageService>> =>
      Effect.map(
        knownPackagesOf(loom),
        Option.getOrElse((): ReadonlyArray<LanguageService> => []),
      )

    const firstAnswer = <A>(
      loom: Location,
      ask: (service: LanguageService) => Option.Option<Question<A>>,
    ): Effect.Effect<Option.Option<A>, ServiceError> =>
      packagesOf(loom).pipe(
        Effect.flatMap((services) => Effect.all(Array.getSomes(services.map(ask)))),
        Effect.map((answers) => Array.head(Array.getSomes(answers))),
      )

    return {
      hold,
      moduleSpecifier: (request) =>
        firstAnswer(request.loom, (service) =>
          Option.map(Option.fromNullishOr(service.moduleSpecifier), (ask) => ask(request)),
        ),
      languagesFor: (loom) =>
        Effect.map(
          knownPackagesOf(loom),
          Option.map((services) => Array.dedupe(services.flatMap(servedBy))),
        ),
    }
  })

export class LanguagePackages extends Context.Service<LanguagePackages>()('LanguagePackages', {
  make: packagesWith(Option.none()),
}) {
  static readonly layer = Layer.effect(this, this.make)
}
