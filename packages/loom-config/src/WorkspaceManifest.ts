import { Data, Schema } from 'effect'
import { parseDocument, stringify as stringifyYaml } from 'yaml'
import { isAbsolute, resolve as resolvePath } from 'node:path'

const AnchorSchema = Schema.Struct({
  open: Schema.optional(Schema.String),
  close: Schema.optional(Schema.String),
})

const LanguageSchema = Schema.Struct({
  service: Schema.optional(Schema.String),
})

const TropeSchema = Schema.Struct({})

const SettingsSchema = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Unknown))

const VariablesSchema = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
)

export const WorkspaceManifestSchema = Schema.Struct({
  languages: Schema.optional(Schema.Record(Schema.String, LanguageSchema)),
  tropes: Schema.optional(Schema.Record(Schema.String, TropeSchema)),
  corpus: Schema.optional(Schema.String),
  primary: Schema.optional(Schema.String),
  anchor: Schema.optional(AnchorSchema),
  settings: Schema.optional(SettingsSchema),
  variables: Schema.optional(VariablesSchema),
  ignore: Schema.optional(Schema.Array(Schema.String)),
  width: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
})

export type WorkspaceManifest = typeof WorkspaceManifestSchema.Type

export const defaultWidth = 100

const storeDirName = '.loom'
const manifestName = 'config.yaml'

export const manifestFileOf = (workspace: string): string =>
  isAbsolute(workspace)
    ? resolvePath(workspace, storeDirName, manifestName)
    : `${workspace.replace(/\/+$/, '')}/${storeDirName}/${manifestName}`

export class SettingsUnread extends Data.TaggedError('SettingsUnread')<{
  readonly path: string
  readonly cause: unknown
}> {}

export class SettingsNotWritten extends Data.TaggedError('SettingsNotWritten')<{
  readonly path: string
  readonly cause: unknown
}> {}

export const manifestText = (manifest: WorkspaceManifest): string => stringifyYaml(manifest)

export const editedSettings = (
  text: string,
  path: ReadonlyArray<string>,
  value: unknown,
): string => {
  const document = parseDocument(text)
  document.setIn(path, value)
  return document.toString()
}

export const isVariableName = (name: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)

export class NotAVariableName extends Data.TaggedError('NotAVariableName')<{
  readonly name: string
}> {}
