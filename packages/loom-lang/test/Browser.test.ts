import { describe, expect, it as it_ } from 'bun:test'
import { effectify } from '@athrio/effect-test'
import { Data, Effect, Option, Schema } from 'effect'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { moduleOfText } from './browser/page'
import { moduleWithTropes } from './browser/page-with-tropes'
import { type Reached, loadedInPage, reachedIn } from './browser/bundle'

const it = effectify(it_)

const root = resolve(import.meta.dir, '../../..')

const page = join(import.meta.dir, 'browser', 'page.ts')

const leaning = join(import.meta.dir, 'browser', 'leans-on-node.ts')

const tropesPage = join(import.meta.dir, 'browser', 'page-with-tropes.ts')

const modelPackage = join(root, 'packages', 'loom-ast')

const ManifestSchema = Schema.Struct({ exports: Schema.Record(Schema.String, Schema.String) })

const modelEntries: ReadonlyArray<string> = Object.values(
  Schema.decodeUnknownSync(Schema.fromJsonString(ManifestSchema))(
    readFileSync(join(modelPackage, 'package.json'), 'utf8'),
  ).exports,
).map((file) => join(modelPackage, file))

type Bundle = { readonly code: string; readonly reached: ReadonlyArray<Reached> }

class BundleFailed extends Data.TaggedError('BundleFailed')<{
  readonly said: ReadonlyArray<string>
}> {}

const saidBy = (cause: unknown): ReadonlyArray<string> =>
  cause instanceof AggregateError ? cause.errors.map(String) : [String(cause)]

const bundled = (
  entries: ReadonlyArray<string>,
  minify: boolean,
): Effect.Effect<Bundle, BundleFailed> =>
  Effect.tryPromise({
    try: () =>
      Bun.build({
        entrypoints: [...entries],
        target: 'browser',
        format: 'esm',
        minify,
        metafile: true,
      }),
    catch: (cause) => new BundleFailed({ said: saidBy(cause) }),
  }).pipe(
    Effect.flatMap((built) =>
      Effect.promise(() => Promise.all(built.outputs.map((output) => output.text()))).pipe(
        Effect.map((code): Bundle => ({
          code: code.join('\n'),
          reached: Option.match(Option.fromNullishOr(built.metafile), {
            onNone: () => [],
            onSome: (account) => reachedIn(account, root),
          }),
        })),
      ),
    ),
  )

const lines = (...rows: ReadonlyArray<string>): string => `${rows.join('\n')}\n`

const anchor = (name: string): string => `::${'['}${name}]`

describe('a page that reads a loom', () => {
  const path = '/corpus/greeting.loom'
  const loom = lines(
    '---',
    'Chapter 1: A greeting',
    'Package: greeting.ts',
    'Language: TypeScript',
    '---',
    '',
    '# A greeting',
    '',
    `The greeting composes ${anchor('The name')}.`,
    '',
    '## The name',
    '',
    '=>',
    '',
    "const name = 'world'",
    '',
    '## The greeting {Tangle}',
    '',
    '=>',
    '',
    anchor('The name'),
    '',
    'console.log(`hello ${name}`)',
  )

  it.effect('imports no module built into Node or into Bun', () =>
    Effect.gen(function* () {
      const { reached } = yield* bundled([page, tropesPage, ...modelEntries], false)
      expect(reached).toEqual([])
    }),
  )

  it.effect('is caught when it imports one', () =>
    Effect.gen(function* () {
      const { reached } = yield* bundled([leaning], false)
      const from = 'packages/loom-lang/test/browser/leans-on-node.ts'
      expect(reached).toEqual([
        { module: 'fs', from },
        { module: 'node:path', from },
      ])
    }),
  )

  it.effect('builds, where nothing of Node exists, the module the builder builds', () =>
    Effect.gen(function* () {
      const { code } = yield* bundled([page], false)
      const loaded = (yield* loadedInPage(code)) as { readonly moduleOfText: typeof moduleOfText }
      const inPage = yield* Effect.promise(() => loaded.moduleOfText(path, loom))
      const outside = yield* Effect.promise(() => moduleOfText(path, loom))
      expect(outside.product.files.map((file) => file.path)).toEqual(['greeting.ts'])
      expect(JSON.stringify(inPage)).toBe(JSON.stringify(outside))
    }),
  )

  it.effect('is caught there when it reads a global of Node', () =>
    Effect.gen(function* () {
      const { code } = yield* bundled([leaning], false)
      const loaded = (yield* loadedInPage(code)) as { readonly workingFolder: () => string }
      const failure = yield* Effect.flip(
        Effect.try({ try: () => loaded.workingFolder(), catch: (cause) => String(cause) }),
      )
      expect(failure).toContain('process is not defined')
    }),
  )

  it.effect('builds, with what its tropes declare, the module the builder builds', () =>
    Effect.gen(function* () {
      const manifest = JSON.stringify({
        contract: '1',
        contributes: {
          kinds: {
            section: [
              { kind: 'Option', parameters: { status: { choice: ['chosen', 'rejected'] } } },
            ],
          },
        },
      })
      const tropes = {
        'trope:decisions/01-decisions.loom': lines(
          '---',
          'Part XIV: Decisions',
          'Trope Chapter 1: Decisions',
          '---',
          '',
          '# Decisions',
          '',
          '## What the trope declares {Manifest}',
          '',
          '=>',
          manifest,
        ),
      }
      const record = lines(
        '---',
        'Part I, Chapter 1: A record',
        '---',
        '',
        '# A record',
        '',
        '## Postgres {kind=Option status=chosen}',
        '',
        'Prose.',
      )
      const { code } = yield* bundled([tropesPage], false)
      const loaded = (yield* loadedInPage(code)) as {
        readonly moduleWithTropes: typeof moduleWithTropes
      }
      const inPage = yield* Effect.promise(() =>
        loaded.moduleWithTropes('/record.loom', record, tropes),
      )
      const outside = yield* Effect.promise(() => moduleWithTropes('/record.loom', record, tropes))
      const undeclared = yield* Effect.promise(() => moduleOfText('/record.loom', record))
      expect(JSON.stringify(inPage)).toBe(JSON.stringify(outside))
      expect(JSON.stringify(inPage)).not.toBe(JSON.stringify(undeclared))
    }),
  )

  it.effect('weighs less than a page should wait for', () =>
    Effect.gen(function* () {
      const { code } = yield* bundled([page], true)
      const weight = Bun.gzipSync(Buffer.from(code)).length
      console.log(
        `size: a page that reads a loom loads ${(weight / 1000).toFixed(1)} kB, compressed`,
      )
      expect(weight).toBeLessThan(80_000)
    }),
  )
})
