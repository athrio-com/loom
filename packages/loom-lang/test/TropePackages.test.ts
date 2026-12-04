import { describe, expect, it as it_ } from 'bun:test'
import { effectify } from '@athrio/effect-test'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Layer } from 'effect'
import { LoomConfig } from '@athrio/loom-config/LoomConfig'
import { serviceVersion, tropeDir, tropesDir } from '@athrio/loom-lang-services/LoomStore'
import { DocumentSource, LoomCompiler } from '../src/LoomCompiler'
import { TropePackages, TropeShelf } from '../src/TropePackages'
import { TropeShelfFromStore } from '../src/TropeShelfFromStore'
import { FileSystemEnvironment } from '../src/FileSystemSource'

const it = effectify(it_)

const lines = (...rows: ReadonlyArray<string>): string => `${rows.join('\n')}\n`

const compilerOver = (shelf: Layer.Layer<TropeShelf>) =>
  LoomCompiler.layer.pipe(
    Layer.provideMerge(TropePackages.layer),
    Layer.provideMerge(DocumentSource.layer),
    Layer.provideMerge(FileSystemEnvironment),
    Layer.provideMerge(shelf),
    Layer.provideMerge(LoomConfig.layer),
  )

const onDisk = compilerOver(TropeShelfFromStore)

const rootOf = (trope: string) =>
  lines(
    '---',
    'Part XIV: Diagrams',
    `Trope Chapter 1: ${trope}`,
    '---',
    '',
    `# ${trope}`,
    '',
    '## What the trope declares {Manifest}',
    '',
    '=>',
    '{ "contract": "1", "contributes": { "kinds": { "box": [{ "kind": "Mermaid", "body": "mermaid" }] } } }',
  )

const cells = lines(
  '---',
  'Part I, Chapter 1: Cells',
  '---',
  '',
  '# Cells',
  '',
  '::: The passes {Mermaid}',
  'flowchart LR',
  ':::',
)

const bareWorkspace = (config: ReadonlyArray<string>, looms: Record<string, string>): string => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'loom-tropes-')))
  mkdirSync(join(workspace, '.loom'), { recursive: true })
  mkdirSync(join(workspace, 'corpus'), { recursive: true })
  writeFileSync(join(workspace, '.loom', 'config.yaml'), lines('corpus: corpus', ...config))
  Object.entries(looms).forEach(([name, text]) =>
    writeFileSync(join(workspace, 'corpus', name), text),
  )
  return workspace
}

const workspaceWith = (config: ReadonlyArray<string>, looms: Record<string, string>): string => {
  const workspace = bareWorkspace(config, looms)
  const folder = tropeDir('mermaid', workspace)
  mkdirSync(join(folder, 'looms'), { recursive: true })
  writeFileSync(
    join(tropesDir(workspace), 'package.json'),
    JSON.stringify({ name: '@athrio/loom-tropes', version: serviceVersion }),
  )
  writeFileSync(join(folder, 'looms', 'mermaid.loom'), rootOf('Mermaid'))
  return workspace
}

const diagnosed = (workspace: string, loom: string) =>
  LoomCompiler.pipe(
    Effect.flatMap((compiler) => compiler.diagnose(join(workspace, 'corpus', loom))),
    Effect.map((found) => found.map((d) => d.message)),
  )

const faultsOf = (found: ReadonlyArray<string>) =>
  found.filter(
    (message) =>
      message.startsWith('A box takes no') || message.startsWith('Loom ignores this trope'),
  )

const installing = ['tropes:', '  mermaid: {}']

describe('a kind a workspace installs', () => {
  it.effect('lets a book write a box of a kind an installed trope declares', () =>
    Effect.gen(function* () {
      const workspace = workspaceWith(installing, { 'cells.loom': cells })
      expect(faultsOf(yield* diagnosed(workspace, 'cells.loom'))).toEqual([])
    }).pipe(Effect.provide(onDisk)),
  )

  it.effect('reads no package the configuration does not name', () =>
    Effect.gen(function* () {
      const workspace = workspaceWith([], { 'cells.loom': cells })
      expect(faultsOf(yield* diagnosed(workspace, 'cells.loom'))).toEqual([
        'A box takes no `Mermaid` kind. It takes `Note`, `Chapter`, `Discussion`, `Trope`, and `Conclusion`.',
      ])
    }).pipe(Effect.provide(onDisk)),
  )

  it.effect('refuses a trope of the book that declares an installed kind', () =>
    Effect.gen(function* () {
      const workspace = workspaceWith(installing, {
        'cells.loom': cells,
        'charts.loom': rootOf('Charts'),
      })
      expect(faultsOf(yield* diagnosed(workspace, 'charts.loom'))).toEqual([
        'Loom ignores this trope: the `Mermaid` trope declares `Mermaid` already.',
      ])
      expect(faultsOf(yield* diagnosed(workspace, 'cells.loom'))).toEqual([])
    }).pipe(Effect.provide(onDisk)),
  )
})

describe('the tropes a workspace installs, kept', () => {
  it.effect('reads the store again once the configuration names a new trope', () =>
    Effect.gen(function* () {
      const workspace = workspaceWith([], { 'cells.loom': cells })
      expect(faultsOf(yield* diagnosed(workspace, 'cells.loom'))).toHaveLength(1)
      writeFileSync(join(workspace, '.loom', 'config.yaml'), lines('corpus: corpus', ...installing))
      expect(faultsOf(yield* diagnosed(workspace, 'cells.loom'))).toEqual([])
    }).pipe(Effect.provide(onDisk)),
  )

  it.effect('gives the kinds the installed tropes declare', () =>
    Effect.gen(function* () {
      const workspace = workspaceWith(installing, { 'cells.loom': cells })
      const installed = yield* TropePackages
      const kinds = yield* installed.kindsFor(join(workspace, 'corpus', 'cells.loom'))
      expect(kinds.box.map((declared) => [declared.kind, declared.trope])).toEqual([
        ['Mermaid', 'Mermaid'],
      ])
      expect(kinds.section).toEqual([])
    }).pipe(Effect.provide(onDisk)),
  )
})

const carrying = compilerOver(TropeShelf.carried({ mermaid: { 'mermaid.loom': rootOf('Mermaid') } }))

describe('the tropes a host carries', () => {
  it.effect('lets a book write a box of a kind a carried trope declares', () =>
    Effect.gen(function* () {
      const workspace = bareWorkspace(installing, { 'cells.loom': cells })
      expect(faultsOf(yield* diagnosed(workspace, 'cells.loom'))).toEqual([])
    }).pipe(Effect.provide(carrying)),
  )

  it.effect('adds no kind a workspace does not install', () =>
    Effect.gen(function* () {
      const workspace = bareWorkspace([], { 'cells.loom': cells })
      expect(faultsOf(yield* diagnosed(workspace, 'cells.loom'))).toHaveLength(1)
    }).pipe(Effect.provide(carrying)),
  )
})
