import { describe, expect, it } from 'bun:test'
import { Effect, Layer, Option, Ref } from 'effect'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { URI } from 'vscode-uri'
import { manifestText, type WorkspaceManifest } from '@athrio/loom-config/WorkspaceManifest'
import { type Location } from '@athrio/loom-ast/LoomCorpusAst'
import { type KeptRelation } from '../src/ast/Relations'
import { FileSystemSettings } from '../src/FileSystemSettings'
import { FileSystemSource } from '../src/FileSystemSource'
import {
  beneath,
  HostSource,
  type HostStorage,
  InMemorySource,
  StorageTakesNoWrite,
  storageInMemory,
  type WorkspaceData,
  WorkspaceSource,
} from '../src/WorkspaceSource'
import { WorkspaceSettings } from '../src/WorkspaceSettings'
import { ReadError } from '../src/ast/LoomCorpusAstBuilder'

interface Kept {
  readonly name: string
  readonly primary: string
  readonly looms: ReadonlyArray<readonly [string, string]>
}

interface Storage {
  readonly layer: Layer.Layer<WorkspaceSource | WorkspaceSettings>
  readonly workspace: (name: string) => Location
  readonly loom: (name: string, path: string) => Location
  readonly outside: Location
  readonly write: (name: string, path: string, text: string) => void
  readonly remove: (name: string, path: string) => void
  readonly configure: (name: string, primary: string) => void
  readonly relate: (name: string, relations: ReadonlyArray<KeptRelation>) => void
}

const manifestOf = (primary: string): WorkspaceManifest => ({ corpus: 'corpus', primary })

const folders = (kept: ReadonlyArray<Kept>): Storage => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-sources-')))
  const workspace = (name: string): Location => join(root, name)
  const loom = (name: string, path: string): Location => join(root, name, path)
  const write = (name: string, path: string, text: string): void => {
    mkdirSync(dirname(loom(name, path)), { recursive: true })
    writeFileSync(loom(name, path), text)
  }
  const configure = (name: string, primary: string): void => {
    mkdirSync(join(workspace(name), '.loom'), { recursive: true })
    writeFileSync(join(workspace(name), '.loom', 'config.yaml'), manifestText(manifestOf(primary)))
  }
  kept.forEach((each) => {
    configure(each.name, each.primary)
    each.looms.forEach(([path, text]) => write(each.name, path, text))
  })
  return {
    layer: Layer.mergeAll(FileSystemSource, FileSystemSettings),
    workspace,
    loom,
    outside: join(root, 'loose.loom'),
    write,
    remove: (name, path) => rmSync(loom(name, path)),
    configure,
    relate: (name, relations) => {
      mkdirSync(join(workspace(name), '.loom'), { recursive: true })
      writeFileSync(
        join(workspace(name), '.loom', 'relations.lock'),
        JSON.stringify({
          version: 1,
          relations: relations.map((relation) => ({
            ...relation,
            loom: relative(workspace(name), relation.loom),
          })),
        }),
      )
    },
  }
}

const address = 'memory:/books'

const inMemory = (kept: ReadonlyArray<Kept>): Storage => {
  const rule = beneath(address)
  const workspace = (name: string): Location => rule.locationOf(`${address}/${name}`)
  const loom = (name: string, path: string): Location =>
    rule.locationOf(`${address}/${name}/${path}`)
  const held = Effect.runSync(
    Ref.make<ReadonlyMap<Location, WorkspaceData>>(
      new Map(
        kept.map((each) => [
          workspace(each.name),
          {
            manifest: manifestOf(each.primary),
            looms: Object.fromEntries(each.looms.map(([path, text]) => [loom(each.name, path), text])),
          },
        ]),
      ),
    ),
  )
  const change = (name: string, changed: (was: WorkspaceData) => WorkspaceData): void =>
    Effect.runSync(
      Ref.update(held, (all) =>
        Option.match(Option.fromNullishOr(all.get(workspace(name))), {
          onNone: () => all,
          onSome: (was) => new Map(all).set(workspace(name), changed(was)),
        }),
      ),
    )
  return {
    layer: InMemorySource(address, held),
    workspace,
    loom,
    outside: 'memory:/elsewhere/loose.loom',
    write: (name, path, text) =>
      change(name, (was) => ({ ...was, looms: { ...was.looms, [loom(name, path)]: text } })),
    remove: (name, path) =>
      change(name, (was) => ({
        ...was,
        looms: Object.fromEntries(
          Object.entries(was.looms).filter(([at]) => at !== loom(name, path)),
        ),
      })),
    configure: (name, primary) => change(name, (was) => ({ ...was, manifest: manifestOf(primary) })),
    relate: (name, relations) => change(name, (was) => ({ ...was, relations })),
  }
}

const lines = (...rows: ReadonlyArray<string>): string => `${rows.join('\n')}\n`

const greeting = lines('# Saying hello', '', 'A greeting.')

const program = lines('# The program', '', 'A program that greets.')

const notes = lines('# Notes', '', 'A workspace of its own.')

const two: ReadonlyArray<Kept> = [
  {
    name: 'first',
    primary: 'typescript',
    looms: [
      ['corpus/greeting.loom', greeting],
      ['corpus/hello.loom', program],
    ],
  },
  { name: 'second', primary: 'python', looms: [['corpus/notes.loom', notes]] },
]

const named: Kept = {
  name: 'third',
  primary: 'typescript',
  looms: [
    ['corpus/My chapter (draft).loom', greeting],
    ['corpus/café.loom', program],
  ],
}

const within = <A, E>(
  storage: Storage,
  effect: Effect.Effect<A, E, WorkspaceSource | WorkspaceSettings>,
): Promise<A> => Effect.runPromise(effect.pipe(Effect.provide(storage.layer)))

const everySource = (kind: string, storageOf: (kept: ReadonlyArray<Kept>) => Storage): void =>
  describe(`every source — ${kind}`, () => {
    it('opens a workspace with its manifest and the text of every loom', async () => {
      const storage = storageOf(two)
      const hello = storage.loom('first', 'corpus/hello.loom')
      const opened = await within(
        storage,
        WorkspaceSource.pipe(Effect.flatMap((source) => source.open(storage.workspace('first')))),
      )
      expect(Option.isSome(opened.manifest)).toBe(true)
      expect([...opened.looms.keys()].sort()).toEqual(
        [storage.loom('first', 'corpus/greeting.loom'), hello].sort(),
      )
      expect(opened.looms.get(hello)).toBe(program)
    })

    it('reads a loom, and lists the corpus of its own workspace', async () => {
      const storage = storageOf(two)
      const hello = storage.loom('first', 'corpus/hello.loom')
      const notesLoom = storage.loom('second', 'corpus/notes.loom')
      await within(
        storage,
        Effect.gen(function* () {
          const source = yield* WorkspaceSource
          yield* source.open(storage.workspace('first'))
          yield* source.open(storage.workspace('second'))
          expect(yield* source.read(hello)).toBe(program)
          expect([...(yield* source.corpusOf(hello))].sort()).toEqual(
            [storage.loom('first', 'corpus/greeting.loom'), hello].sort(),
          )
          expect(yield* source.corpusOf(notesLoom)).toEqual([notesLoom])
        }),
      )
    })

    it('names the workspace of each loom, and none for a place in no workspace', async () => {
      const storage = storageOf(two)
      await within(
        storage,
        WorkspaceSource.pipe(
          Effect.map((source) => {
            expect(source.workspaceOf(storage.loom('first', 'corpus/hello.loom'))).toEqual(
              Option.some(storage.workspace('first')),
            )
            expect(source.workspaceOf(storage.loom('second', 'corpus/notes.loom'))).toEqual(
              Option.some(storage.workspace('second')),
            )
            expect(source.workspaceOf(storage.outside)).toEqual(Option.none())
          }),
        ),
      )
    })

    it('turns a location into an address and back without losing anything', async () => {
      const storage = storageOf([...two, named])
      const looms = [
        storage.loom('first', 'corpus/hello.loom'),
        storage.loom('third', 'corpus/My chapter (draft).loom'),
        storage.loom('third', 'corpus/café.loom'),
      ]
      const [, draft, cafe] = looms
      await within(
        storage,
        Effect.gen(function* () {
          const source = yield* WorkspaceSource
          yield* source.open(storage.workspace('third'))
          const returned = looms.map((loom) =>
            source.locationOf(URI.parse(source.uriOf(loom).toString())),
          )
          expect(returned).toEqual(looms)
          expect([...(yield* source.corpusOf(draft))].sort()).toEqual([draft, cafe].sort())
          expect(yield* source.read(cafe)).toBe(program)
        }),
      )
    })

    it('gives each loom the settings of its own workspace', async () => {
      const storage = storageOf(two)
      await within(
        storage,
        Effect.gen(function* () {
          const settings = yield* WorkspaceSettings
          yield* settings.manifest(storage.workspace('first'))
          yield* settings.manifest(storage.workspace('second'))
          const primaryOf = (name: string, path: string) =>
            settings.resolve(storage.loom(name, path)).pipe(Effect.map((s) => s.primaryLanguage))
          expect(yield* primaryOf('first', 'corpus/hello.loom')).toBe('typescript')
          expect(yield* primaryOf('second', 'corpus/notes.loom')).toBe('python')
        }),
      )
    })

    it('follows a loom that arrives or leaves, in its own workspace alone', async () => {
      const storage = storageOf(two)
      const hello = storage.loom('first', 'corpus/hello.loom')
      const notesLoom = storage.loom('second', 'corpus/notes.loom')
      const added = storage.loom('second', 'corpus/added.loom')
      await within(
        storage,
        Effect.gen(function* () {
          const source = yield* WorkspaceSource
          yield* source.open(storage.workspace('first'))
          yield* source.open(storage.workspace('second'))
          storage.write('second', 'corpus/added.loom', lines('# Added'))
          yield* source.relist(added, true)
          expect([...(yield* source.corpusOf(notesLoom))].sort()).toEqual([added, notesLoom].sort())
          storage.remove('second', 'corpus/notes.loom')
          yield* source.relist(notesLoom, false)
          expect(yield* source.corpusOf(added)).toEqual([added])
          expect(yield* source.corpusOf(hello)).toHaveLength(2)
        }),
      )
    })

    it('opens a closed workspace afresh, with the manifest storage holds now', async () => {
      const storage = storageOf(two)
      const notesLoom = storage.loom('second', 'corpus/notes.loom')
      await within(
        storage,
        Effect.gen(function* () {
          const source = yield* WorkspaceSource
          const settings = yield* WorkspaceSettings
          const workspace = storage.workspace('second')
          yield* settings.manifest(workspace)
          expect((yield* settings.resolve(notesLoom)).primaryLanguage).toBe('python')
          storage.configure('second', 'typescript')
          yield* source.close(workspace)
          yield* settings.manifest(workspace)
          expect((yield* settings.resolve(notesLoom)).primaryLanguage).toBe('typescript')
        }),
      )
    })

    it('reads the relations storage keeps now, once told they changed', async () => {
      const storage = storageOf(two)
      const notesLoom = storage.loom('second', 'corpus/notes.loom')
      const kept = [
        { loom: notesLoom, section: 'Notes', kind: 'link', to: 'Saying hello', fingerprint: 'approved' },
      ]
      await within(
        storage,
        Effect.gen(function* () {
          const source = yield* WorkspaceSource
          yield* source.open(storage.workspace('second'))
          expect(yield* source.keptRelationsOf(notesLoom)).toEqual([])
          storage.relate('second', kept)
          yield* source.rereadRelations(storage.workspace('second'))
          expect(yield* source.keptRelationsOf(notesLoom)).toEqual(kept)
        }),
      )
    })
  })

everySource('folders', folders)

everySource('in memory', inMemory)

const counting = (storage: HostStorage, asked: Ref.Ref<ReadonlyArray<Location>>): HostStorage => ({
  open: (workspace) =>
    Ref.update(asked, (all) => [...all, workspace]).pipe(Effect.andThen(storage.open(workspace))),
  read: storage.read,
})

const heldIn = (
  workspace: Location,
  data: WorkspaceData,
): Ref.Ref<ReadonlyMap<Location, WorkspaceData>> =>
  Effect.runSync(Ref.make<ReadonlyMap<Location, WorkspaceData>>(new Map([[workspace, data]])))

describe("the host's source", () => {
  it('asks the host for a workspace once, and forgets it once closed', async () => {
    const workspace = `${address}/second`
    const notesLoom = `${workspace}/corpus/notes.loom`
    const held = heldIn(workspace, { manifest: manifestOf('python'), looms: { [notesLoom]: notes } })
    const asked = Effect.runSync(Ref.make<ReadonlyArray<Location>>([]))
    const counted = HostSource(counting(storageInMemory(held), asked), beneath(address))
    await Effect.runPromise(
      Effect.gen(function* () {
        const source = yield* WorkspaceSource
        const settings = yield* WorkspaceSettings
        expect(yield* source.corpusOf(notesLoom)).toEqual([])
        yield* source.rereadRelations(workspace)
        expect(yield* Ref.get(asked)).toEqual([])
        yield* settings.manifest(workspace)
        yield* settings.manifest(workspace)
        expect(yield* Ref.get(asked)).toEqual([workspace])
        yield* source.close(workspace)
        expect(yield* source.corpusOf(notesLoom)).toEqual([])
        expect((yield* settings.resolve(notesLoom)).primaryLanguage).toBeUndefined()
        yield* settings.manifest(workspace)
        expect(yield* Ref.get(asked)).toEqual([workspace, workspace])
        expect(yield* source.corpusOf(notesLoom)).toEqual([notesLoom])
      }).pipe(Effect.provide(counted)),
    )
  })

  it('refuses a write, keeps no saved moment, and leaves a sink where it is', async () => {
    const memory = inMemory(two)
    const notesLoom = memory.loom('second', 'corpus/notes.loom')
    await within(
      memory,
      Effect.gen(function* () {
        const source = yield* WorkspaceSource
        const refused = yield* Effect.flip(source.keepRelations(notesLoom, []))
        expect(refused).toBeInstanceOf(StorageTakesNoWrite)
        expect(refused.workspace).toBe(memory.workspace('second'))
        expect(source.savedAt).toEqual(Option.none())
        expect((yield* source.placesOf([notesLoom]))(notesLoom, 'src/notes.ts')).toBe(
          'src/notes.ts',
        )
      }),
    )
  })

  it('refuses data that does not fit the schema', async () => {
    const workspace = `${address}/misfit`
    const held = heldIn(workspace, {
      manifest: { corpus: 'corpus', width: 0 },
      looms: {},
    })
    const refused = await Effect.runPromise(
      WorkspaceSource.pipe(
        Effect.flatMap((source) => Effect.flip(source.open(workspace))),
        Effect.provide(InMemorySource(address, held)),
      ),
    )
    expect(refused).toBeInstanceOf(ReadError)
    expect(refused.path).toBe(workspace)
  })

  it('refuses a loom keyed otherwise than an editor names it', async () => {
    const workspace = `${address}/misnamed`
    const held = heldIn(workspace, {
      manifest: manifestOf('python'),
      looms: { [`${workspace}/corpus/My notes.loom`]: notes },
    })
    const refused = await Effect.runPromise(
      WorkspaceSource.pipe(
        Effect.flatMap((source) => Effect.flip(source.open(workspace))),
        Effect.provide(InMemorySource(address, held)),
      ),
    )
    expect(refused).toBeInstanceOf(ReadError)
    expect(refused.path).toBe(workspace)
    expect(String(refused.cause)).toContain(`as \`${workspace}/corpus/My%20notes.loom\``)
  })

  it('names the key of a workspace held otherwise than an editor names it', async () => {
    const held = heldIn(`${address}/My shelf`, { manifest: manifestOf('python'), looms: {} })
    const refused = await Effect.runPromise(
      WorkspaceSource.pipe(
        Effect.flatMap((source) => Effect.flip(source.open(`${address}/My%20shelf`))),
        Effect.provide(InMemorySource(address, held)),
      ),
    )
    expect(refused).toBeInstanceOf(ReadError)
    expect(String(refused.cause)).toContain(
      `key \`${address}/My shelf\` as \`${address}/My%20shelf\``,
    )
  })

  it('rereads the relations of the workspace a location lies in', async () => {
    const memory = inMemory(two)
    const notesLoom = memory.loom('second', 'corpus/notes.loom')
    const kept = [
      { loom: notesLoom, section: 'Notes', kind: 'link', to: 'Saying hello', fingerprint: 'approved' },
    ]
    await within(
      memory,
      Effect.gen(function* () {
        const source = yield* WorkspaceSource
        yield* source.open(memory.workspace('second'))
        memory.relate('second', kept)
        yield* source.rereadRelations(notesLoom)
        expect(yield* source.keptRelationsOf(notesLoom)).toEqual(kept)
      }),
    )
  })

  it('names a workspace one step beneath an address, and nothing else', () => {
    const rule = beneath(`${address}/`)
    expect(rule.workspaceOf(`${address}/42/corpus/book.loom`)).toEqual(
      Option.some(`${address}/42`),
    )
    expect(rule.workspaceOf(`${address}/42`)).toEqual(Option.some(`${address}/42`))
    expect(rule.workspaceOf(address)).toEqual(Option.none())
    expect(rule.workspaceOf(`${address}//book.loom`)).toEqual(Option.none())
    expect(rule.workspaceOf('memory:/booksellers/42')).toEqual(Option.none())
  })

  it('writes an address as an editor writes it', () => {
    const rule = beneath('mem://Shelf/books/')
    const loom = rule.locationOf('mem://Shelf/books/42/My chapter.loom')
    expect(loom).toBe('mem://shelf/books/42/My%20chapter.loom')
    expect(rule.workspaceOf(loom)).toEqual(Option.some('mem://shelf/books/42'))
    expect(rule.addressOf(loom)).toBe(loom)
  })
})
