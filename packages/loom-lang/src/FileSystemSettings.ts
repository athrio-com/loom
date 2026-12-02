import { Effect, Layer, Option } from 'effect'
import { LoomConfig, type ResolvedConfig } from '@athrio/loom-config/LoomConfig'
import {
  anchorDelimsOf,
  type BuildSettings,
  WorkspaceSettings,
  type WorkspaceSettingsApi,
} from './WorkspaceSettings'

const settingsOf = (resolved: ResolvedConfig): BuildSettings => ({
  delims: anchorDelimsOf(resolved.anchor),
  primaryLanguage: resolved.primary,
  variables: resolved.variables,
  width: resolved.width,
  languages: resolved.workspaceRoot === undefined ? undefined : resolved.languages,
  tropes: resolved.tropes,
})

export const FileSystemSettings = Layer.effect(
  WorkspaceSettings,
  Effect.gen(function* () {
    const config = yield* LoomConfig
    const settings: WorkspaceSettingsApi = {
      resolve: (loom) => config.resolve(loom).pipe(Effect.map(settingsOf)),
      manifest: (workspace) => config.manifest(workspace).pipe(Effect.map(Option.fromNullishOr)),
    }
    return settings
  }),
).pipe(Layer.provide(LoomConfig.layer))
