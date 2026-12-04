import { describe, expect, it } from 'bun:test'
import {
  type ApplyWorkspaceEditParams,
  type CodeAction,
  type CompletionList,
  createMessageConnection,
  type Diagnostic,
  FileChangeType,
  type FoldingRange,
  type InitializeResult,
  type InlayHint,
  type Location,
  type LocationLink,
  StreamMessageReader,
  StreamMessageWriter,
  type TextEdit,
  type WorkspaceEdit,
} from '@volar/language-server/node'
import { Cache, Effect, Layer, ManagedRuntime, Option, Ref, Result, Semaphore } from 'effect'
import { LoomConfig } from '@athrio/loom-config/LoomConfig'
import { DocumentSource, LoomCompiler } from '../src/LoomCompiler'
import type { ReadError } from '#ast/LoomCorpusAstBuilder'
import { FileSystemSettings } from '../src/FileSystemSettings'
import { DiskCache } from '../src/DiskCache'
import { FileSystemSource } from '../src/FileSystemSource'
import type { LanguageServer, LanguageServerProject, LanguageServicePlugin } from '@volar/language-server/node'
import { URI } from 'vscode-uri'
import type { TableOfContents } from '../src/weave/TableOfContentsBuilder'
import { coreTypes, type Outline } from '../src/OutlineBuilder'
import { classicTypeScript } from '../src/MachineTypeScript'
import {
  clearAndRefresh,
  closeOf,
  conceptsRequest,
  contentsRequest,
  editRequest,
  outlineRequest,
  projectOver,
  rebuildUnder,
  refreshDecorations,
  refreshProject,
  typesRequest,
  workspaceProject,
} from '../src/LoomServer'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { servicePackage, serviceVersion } from '@athrio/loom-lang-services/LoomStore'
import { runtimeKey } from '@athrio/loom-lang-services/Runtime'

const lines = (...rows: ReadonlyArray<string>): string => `${rows.join('\n')}\n`

const loomOf = (code: string): string =>
  lines('---', 'Language: TypeScript', '---', '', '# Answer', '', '=>', '', code)

const standIn = (formats: boolean): string =>
  lines(
    `const { Effect } = globalThis.${runtimeKey}.modules.effect`,
    'export default {',
    "  id: 'typescript',",
    "  displayName: 'TypeScript',",
    "  extensions: ['.ts'],",
    '  plugins: () => Effect.succeed([]),',
    ...(formats
      ? ["  format: (request) => Effect.succeed(request.code.replaceAll('  ', ' ')),"]
      : []),
    '}',
  )

const activated = lines('languages:', '  typescript: {}')

const inactive = lines('languages: {}')

const install = (root: string, service: string): void => {
  const store = join(root, '.loom', 'services', 'node_modules', servicePackage('typescript'))
  mkdirSync(store, { recursive: true })
  writeFileSync(
    join(store, 'package.json'),
    JSON.stringify({
      name: servicePackage('typescript'),
      version: serviceVersion,
      type: 'module',
      main: 'index.js',
    }),
  )
  writeFileSync(join(store, 'index.js'), service)
}

const configure = (root: string, config: string): void => {
  mkdirSync(join(root, '.loom'), { recursive: true })
  writeFileSync(join(root, '.loom', 'config.yaml'), config)
}

const loomAt = (root: string): string => {
  mkdirSync(join(root, 'corpus'), { recursive: true })
  const loom = join(root, 'corpus', 'answer.loom')
  writeFileSync(loom, loomOf('const  answer  =  42'))
  return loom
}

const workspaceAt = (root: string, service: string): string => {
  install(root, service)
  configure(root, activated)
  return loomAt(root)
}

const serverEntry = fileURLToPath(new URL('../src/index.ts', import.meta.url))

const tsdk = dirname(createRequire(import.meta.url).resolve('typescript/lib/typescript.js'))

const serverIn = (cwd: string) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'LOOM_HOME'))
  const child = spawn(process.execPath, [serverEntry, '--stdio'], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const connection = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  )
  return { child, connection }
}

const editorAt = async (folder: string, experimental?: unknown) => {
  const { child, connection } = serverIn(process.cwd())
  const asked: Array<ApplyWorkspaceEditParams> = []
  connection.onRequest((method, params) => {
    if (method === 'workspace/applyEdit') asked.push(params as ApplyWorkspaceEditParams)
    return null
  })
  const applied = (wait = 10_000): Promise<ReadonlyArray<ApplyWorkspaceEditParams>> =>
    asked.length > 0 || wait <= 0
      ? Promise.resolve([...asked])
      : new Promise((resolve) => setTimeout(() => resolve(applied(wait - 50)), 50))
  connection.listen()
  await connection.sendRequest('initialize', {
    processId: process.pid,
    rootUri: pathToFileURL(folder).href,
    workspaceFolders: [{ uri: pathToFileURL(folder).href, name: 'outer' }],
    capabilities: {
      workspace: { didChangeWatchedFiles: { dynamicRegistration: true } },
      ...(experimental === undefined ? {} : { experimental }),
    },
    initializationOptions: { typescript: { tsdk } },
  })
  await connection.sendNotification('initialized', {})
  const open = (path: string): Promise<void> =>
    connection.sendNotification('textDocument/didOpen', {
      textDocument: {
        uri: pathToFileURL(path).href,
        languageId: 'loom',
        version: 1,
        text: readFileSync(path, 'utf8'),
      },
    })
  const edit = (path: string, text: string): Promise<void> =>
    connection.sendNotification('textDocument/didChange', {
      textDocument: { uri: pathToFileURL(path).href, version: Date.now() },
      contentChanges: [{ text }],
    })
  const format = async (path: string): Promise<ReadonlyArray<TextEdit>> =>
    (await connection.sendRequest<TextEdit[] | null>('textDocument/formatting', {
      textDocument: { uri: pathToFileURL(path).href },
      options: { tabSize: 2, insertSpaces: true },
    })) ?? []
  const diagnostics = async (path: string): Promise<ReadonlyArray<string>> =>
    (
      await connection.sendRequest<{ readonly items: ReadonlyArray<Diagnostic> }>(
        'textDocument/diagnostic',
        { textDocument: { uri: pathToFileURL(path).href } },
      )
    ).items.map((diagnostic) => diagnostic.message)
  const fixes = async (path: string, line: number): Promise<ReadonlyArray<CodeAction>> =>
    (await connection.sendRequest<CodeAction[] | null>('textDocument/codeAction', {
      textDocument: { uri: pathToFileURL(path).href },
      range: { start: { line, character: 0 }, end: { line: line + 1, character: 0 } },
      context: { diagnostics: [] },
    })) ?? []
  const hints = async (
    path: string,
  ): Promise<ReadonlyArray<{ readonly position: unknown; readonly label: unknown }>> =>
    (
      (await connection.sendRequest<InlayHint[] | null>('textDocument/inlayHint', {
        textDocument: { uri: pathToFileURL(path).href },
        range: { start: { line: 0, character: 0 }, end: { line: 10_000, character: 0 } },
      })) ?? []
    ).map((hint) => ({ position: hint.position, label: hint.label }))
  const folds = async (path: string): Promise<ReadonlyArray<FoldingRange>> =>
    (await connection.sendRequest<FoldingRange[] | null>('textDocument/foldingRange', {
      textDocument: { uri: pathToFileURL(path).href },
    })) ?? []
  const completions = async (
    path: string,
    line: number,
    character: number,
  ): Promise<ReadonlyArray<{ readonly label: unknown; readonly textEdit: unknown }>> =>
    (
      (await connection.sendRequest<CompletionList | null>('textDocument/completion', {
        textDocument: { uri: pathToFileURL(path).href },
        position: { line, character },
      })) ?? { items: [] }
    ).items.map((item) => ({ label: item.label, textEdit: item.textEdit }))
  const definition = async (
    path: string,
    line: number,
    character: number,
  ): Promise<ReadonlyArray<{ readonly uri: string; readonly line: number }>> => {
    const found = await connection.sendRequest<Location | Array<Location | LocationLink> | null>(
      'textDocument/definition',
      { textDocument: { uri: pathToFileURL(path).href }, position: { line, character } },
    )
    return Option.match(Option.fromNullishOr(found), {
      onNone: (): ReadonlyArray<Location | LocationLink> => [],
      onSome: (one) => (globalThis.Array.isArray(one) ? one : [one]),
    }).map((one) =>
      'targetUri' in one
        ? { uri: one.targetUri, line: one.targetSelectionRange.start.line }
        : { uri: one.uri, line: one.range.start.line },
    )
  }
  const rename = async (
    path: string,
    line: number,
    character: number,
    newName: string,
  ): Promise<
    ReadonlyArray<{ readonly uri: string; readonly line: number; readonly newText: string }>
  > => {
    const edit = await connection.sendRequest<WorkspaceEdit | null>('textDocument/rename', {
      textDocument: { uri: pathToFileURL(path).href },
      position: { line, character },
      newName,
    })
    const byDocument = (edit?.documentChanges ?? []).flatMap((change) =>
      'edits' in change ? change.edits.map((one) => [change.textDocument.uri, one] as const) : [],
    )
    const byChange = Object.entries(edit?.changes ?? {}).flatMap(([uri, edits]) =>
      edits.map((one) => [uri, one] as const),
    )
    return [...byDocument, ...byChange].map(([uri, one]) => ({
      uri,
      line: one.range.start.line,
      newText: one.newText,
    }))
  }
  const shut = (path: string): Promise<void> =>
    connection.sendNotification('textDocument/didClose', {
      textDocument: { uri: pathToFileURL(path).href },
    })
  const contents = (): Promise<TableOfContents> =>
    connection.sendRequest<TableOfContents>(contentsRequest)
  const ask = <A>(method: string, params: unknown): Promise<A> =>
    connection.sendRequest<A>(method, params)
  const changed = (path: string, type: FileChangeType = FileChangeType.Changed): Promise<void> =>
    connection.sendNotification('workspace/didChangeWatchedFiles', {
      changes: [{ uri: pathToFileURL(path).href, type }],
    })
  const close = (): void => {
    connection.dispose()
    child.kill()
  }
  return {
    open,
    edit,
    shut,
    format,
    diagnostics,
    fixes,
    hints,
    folds,
    completions,
    definition,
    rename,
    contents,
    ask,
    changed,
    applied,
    close,
  }
}

const texts = (edits: ReadonlyArray<TextEdit>): ReadonlyArray<string> =>
  edits.map((edit) => edit.newText)

describe('LoomServer — a loom in a nested workspace', () => {
  it('is formatted by the services of its own workspace', async () => {
    const outer = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    const outerLoom = workspaceAt(outer, standIn(false))
    const nestedLoom = workspaceAt(join(outer, 'nested'), standIn(true))
    const editor = await editorAt(outer)
    try {
      await editor.open(outerLoom)
      await editor.open(nestedLoom)
      expect(await editor.format(outerLoom)).toEqual([])
      expect(texts(await editor.format(nestedLoom))).toEqual([loomOf('const answer = 42')])
    } finally {
      editor.close()
    }
  }, 30_000)

  it('is served by a language its workspace activates while the server runs', async () => {
    const outer = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    workspaceAt(outer, standIn(false))
    const nested = join(outer, 'nested')
    configure(nested, inactive)
    const nestedLoom = loomAt(nested)
    const editor = await editorAt(outer)
    try {
      await editor.open(nestedLoom)
      expect(await editor.format(nestedLoom)).toEqual([])
      install(nested, standIn(true))
      configure(nested, activated)
      await editor.changed(join(nested, '.loom', 'config.yaml'))
      expect(texts(await editor.format(nestedLoom))).toEqual([loomOf('const answer = 42')])
    } finally {
      editor.close()
    }
  }, 30_000)
})

const hierarchyStandIn = lines(
  `const { Effect } = globalThis.${runtimeKey}.modules.effect`,
  'export default {',
  "  id: 'typescript',",
  "  displayName: 'TypeScript',",
  "  extensions: ['.ts'],",
  '  plugins: () =>',
  '    Effect.succeed([',
  "      { name: 'calls', capabilities: { callHierarchyProvider: true }, create: () => ({}) },",
  '    ]),',
  '}',
)

const hierarchyWorkspace = (): string => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
  workspaceAt(root, hierarchyStandIn)
  return root
}

const announced = async (
  naming: Readonly<Record<string, unknown>>,
): Promise<InitializeResult['capabilities']> => {
  const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
  const { child, connection } = serverIn(elsewhere)
  connection.listen()
  try {
    const answer = await connection.sendRequest<InitializeResult>('initialize', {
      processId: process.pid,
      capabilities: {},
      initializationOptions: { typescript: { tsdk } },
      ...naming,
    })
    return answer.capabilities
  } finally {
    connection.dispose()
    child.kill()
  }
}

describe('LoomServer — how an editor names its folder', () => {
  it('takes the workspace a root address names', async () => {
    const claimed = await announced({ rootUri: pathToFileURL(hierarchyWorkspace()).href })
    expect(claimed.callHierarchyProvider).toBe(true)
  }, 30_000)

  it('takes the workspace a root path names', async () => {
    const claimed = await announced({ rootPath: hierarchyWorkspace() })
    expect(claimed.callHierarchyProvider).toBe(true)
  }, 30_000)

  it('takes the first workspace folder before the root', async () => {
    const empty = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    const claimed = await announced({
      workspaceFolders: [{ uri: pathToFileURL(hierarchyWorkspace()).href, name: 'first' }],
      rootUri: pathToFileURL(empty).href,
    })
    expect(claimed.callHierarchyProvider).toBe(true)
  }, 30_000)
})

const chapterAt = (root: string, name: string, text: string): string => {
  mkdirSync(join(root, 'corpus'), { recursive: true })
  const path = join(root, 'corpus', name)
  writeFileSync(path, text)
  return path
}

const chapter = (title: string, code: string): string =>
  lines('---', 'Language: TypeScript', '---', '', `# ${title}`, '', '=>', '', code)

const plain = (title: string, code: string): string => lines(`# ${title}`, '', '=>', '', code)

const anchor = (name: string): string => `::${'['}${name}]`

const checking = (loom: string, counted = false): string =>
  lines(
    `const { Effect } = globalThis.${runtimeKey}.modules.effect`,
    'const reported = new Map()',
    `const { Composition } = globalThis.${runtimeKey}.modules['@athrio/loom-lang-services/LanguageService']`,
    'const count = (uri) => reported.set(uri, (reported.get(uri) ?? 0) + 1).get(uri)',
    'const composed = (composition) =>',
    `  composition.rootsFor(${JSON.stringify(loom)}).map((file) => file.content.trim()).sort().join(' | ')`,
    'export default {',
    "  id: 'typescript',",
    "  displayName: 'TypeScript',",
    "  extensions: ['.ts'],",
    '  plugins: () => Effect.gen(function* () {',
    '    const composition = yield* Composition',
    '    return [{',
    "      name: 'checking',",
    '      capabilities: { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } },',
    '      create: () => ({',
    "        provideDiagnostics: (document) => document.languageId === 'typescript'",
    `          ? [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: composed(composition)${counted ? " + ' #' + count(document.uri)" : ''} }]`,
    '          : [],',
    '      }),',
    '    }]',
    '  }),',
    '}',
  )

describe('LoomServer — a chapter that changes on disk', () => {
  it('answers an open chapter from the text a closed one holds now', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const opened = chapterAt(root, 'main.loom', plain('Main', anchor('Answer')))
    const closed = chapterAt(root, 'answer.loom', plain('Answer', 'const answer = 42'))
    const editor = await editorAt(root)
    try {
      await editor.open(opened)
      expect(await editor.diagnostics(opened)).toEqual([])
      chapterAt(root, 'answer.loom', plain('Question', 'const answer = 42'))
      await editor.changed(closed)
      expect(await editor.diagnostics(opened)).toEqual([
        `No section or chapter is called \`Answer\`. Write one, or label this anchor \`{To be settled}\`.`,
      ])
    } finally {
      editor.close()
    }
  }, 30_000)

  it('resolves an anchor into a chapter created on disk', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const opened = chapterAt(root, 'main.loom', plain('Main', anchor('Answer')))
    const editor = await editorAt(root)
    try {
      await editor.open(opened)
      expect(await editor.diagnostics(opened)).toEqual([
        `No section or chapter is called \`Answer\`. Write one, or label this anchor \`{To be settled}\`.`,
      ])
      const created = chapterAt(root, 'answer.loom', plain('Answer', 'const answer = 42'))
      await editor.changed(created, FileChangeType.Created)
      expect(await editor.diagnostics(opened)).toEqual([])
    } finally {
      editor.close()
    }
  }, 30_000)

  it('fails an anchor into a chapter deleted from disk', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const opened = chapterAt(root, 'main.loom', plain('Main', anchor('Answer')))
    const deleted = chapterAt(root, 'answer.loom', plain('Answer', 'const answer = 42'))
    const editor = await editorAt(root)
    try {
      await editor.open(opened)
      expect(await editor.diagnostics(opened)).toEqual([])
      rmSync(deleted)
      await editor.changed(deleted, FileChangeType.Deleted)
      expect(await editor.diagnostics(opened)).toEqual([
        `No section or chapter is called \`Answer\`. Write one, or label this anchor \`{To be settled}\`.`,
      ])
    } finally {
      editor.close()
    }
  }, 30_000)

  it('checks an open chapter again, keeping the unsaved text of the others', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    const main = join(root, 'corpus', 'main.loom')
    install(root, checking(main))
    configure(root, activated)
    chapterAt(root, 'main.loom', chapter('Main [main.ts]', 'const main = 1'))
    const note = chapterAt(root, 'note.loom', chapter('Note [note.ts]', "const note = 'saved'"))
    const closed = chapterAt(root, 'answer.loom', chapter('Answer [answer.ts]', 'const answer = 42'))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      await editor.open(note)
      await editor.edit(note, chapter('Note [note.ts]', "const note = 'unsaved'"))
      expect(await editor.diagnostics(note)).toEqual([
        "const answer = 42 | const main = 1 | const note = 'unsaved'",
      ])
      expect(await editor.diagnostics(main)).toEqual([
        "const answer = 42 | const main = 1 | const note = 'unsaved'",
      ])
      chapterAt(root, 'answer.loom', chapter('Answer [answer.ts]', 'const answer = 43'))
      await editor.changed(closed)
      expect(await editor.diagnostics(main)).toEqual([
        "const answer = 43 | const main = 1 | const note = 'unsaved'",
      ])
    } finally {
      editor.close()
    }
  }, 30_000)

  it('composes the saved text of a chapter closed without saving', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    const main = join(root, 'corpus', 'main.loom')
    install(root, checking(main))
    configure(root, activated)
    chapterAt(root, 'main.loom', chapter('Main [main.ts]', 'const main = 1'))
    const note = chapterAt(root, 'note.loom', chapter('Note [note.ts]', "const note = 'saved'"))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      await editor.open(note)
      await editor.edit(note, chapter('Note [note.ts]', "const note = 'unsaved'"))
      expect(await editor.diagnostics(note)).toEqual(["const main = 1 | const note = 'unsaved'"])
      expect(await editor.diagnostics(main)).toEqual(["const main = 1 | const note = 'unsaved'"])
      await editor.shut(note)
      expect(await editor.diagnostics(main)).toEqual(["const main = 1 | const note = 'saved'"])
    } finally {
      editor.close()
    }
  }, 30_000)
})

describe('LoomServer — a chapter box kept in step', () => {
  it('writes an edit to the box into the opening of its chapter', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const box = (body: string) =>
      lines('# The world', '', 'The world holds rooms.', '', '::: Rooms {Chapter}', body, ':::')
    const world = chapterAt(root, 'world.loom', box('A room is a grid of cells.'))
    const rooms = chapterAt(root, 'rooms.loom', lines('# Rooms', '', 'A room is a grid of cells.'))
    const editor = await editorAt(root)
    try {
      await editor.open(world)
      await editor.open(rooms)
      await editor.edit(world, box('A room is a grid.'))
      const [asked] = await editor.applied()
      expect(asked?.edit.documentChanges).toEqual([
        {
          textDocument: { uri: pathToFileURL(rooms).href, version: 1 },
          edits: [
            {
              range: { start: { line: 2, character: 0 }, end: { line: 2, character: 26 } },
              newText: 'A room is a grid.',
            },
          ],
        },
      ])
    } finally {
      editor.close()
    }
  }, 30_000)
})

describe('LoomServer — an edit that reaches other open chapters', () => {
  it('resolves an anchor renamed across two open chapters before either is saved', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const opened = chapterAt(root, 'main.loom', plain('Main', anchor('Answer')))
    const answer = chapterAt(root, 'answer.loom', plain('Answer', 'const answer = 42'))
    const editor = await editorAt(root)
    try {
      await editor.open(opened)
      await editor.open(answer)
      expect(await editor.diagnostics(opened)).toEqual([])
      await editor.edit(answer, plain('Question', 'const answer = 42'))
      await editor.edit(opened, plain('Main', anchor('Question')))
      expect(await editor.diagnostics(opened)).toEqual([])
    } finally {
      editor.close()
    }
  }, 30_000)

  it('checks an open chapter against the unsaved code of another', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    const main = join(root, 'corpus', 'main.loom')
    install(root, checking(main))
    configure(root, activated)
    chapterAt(root, 'main.loom', chapter('Main [main.ts]', 'const main = 1'))
    const note = chapterAt(root, 'note.loom', chapter('Note [note.ts]', "const note = 'saved'"))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      await editor.open(note)
      expect(await editor.diagnostics(main)).toEqual(["const main = 1 | const note = 'saved'"])
      await editor.edit(note, chapter('Note [note.ts]', "const note = 'unsaved'"))
      expect(await editor.diagnostics(main)).toEqual(["const main = 1 | const note = 'unsaved'"])
    } finally {
      editor.close()
    }
  }, 30_000)

  it('checks other open chapters again only when an edit changes what they read', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    const main = join(root, 'corpus', 'main.loom')
    install(root, checking(main, true))
    configure(root, activated)
    chapterAt(root, 'main.loom', chapter('Main [main.ts]', 'const main = 1'))
    const note = chapterAt(root, 'note.loom', chapter('Note [note.ts]', "const note = 'saved'"))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      await editor.open(note)
      expect(await editor.diagnostics(main)).toEqual(["const main = 1 | const note = 'saved' #1"])
      await editor.edit(
        note,
        chapter('Note [note.ts]', "const note = 'saved'").replace(
          '[note.ts]\n',
          '[note.ts]\n\nA word of prose.\n',
        ),
      )
      expect(await editor.diagnostics(main)).toEqual(["const main = 1 | const note = 'saved' #1"])
      await editor.edit(note, chapter('Note [note.ts]', "const note = 'edited'"))
      expect(await editor.diagnostics(main)).toEqual(["const main = 1 | const note = 'edited' #2"])
    } finally {
      editor.close()
    }
  }, 30_000)

  it('reads an open chapter with the kinds an unsaved manifest declares', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const declaring = (kind: string) =>
      lines(
        '---',
        'Trope Chapter: Tasks',
        '---',
        '',
        '# Tasks',
        '',
        '## What it declares {Manifest}',
        '',
        '=>',
        '',
        JSON.stringify({ contract: '1', contributes: { kinds: { section: [{ kind }] } } }),
      )
    const tasks = chapterAt(root, 'tasks.loom', declaring('Chore'))
    const plans = chapterAt(
      root,
      'plans.loom',
      lines('# Plans', '', '## Publish {kind=Task}', '', 'Push.'),
    )
    const editor = await editorAt(root)
    try {
      await editor.open(plans)
      await editor.open(tasks)
      expect(await editor.diagnostics(plans)).toEqual([
        'A heading takes no `Task` kind. It takes `Tangle`, `Concept`, `Manifest`, and `Chore`.',
      ])
      await editor.edit(tasks, declaring('Task'))
      expect(await editor.diagnostics(plans)).toEqual([])
    } finally {
      editor.close()
    }
  }, 30_000)
})

const configuredWith = (answer: number): string =>
  lines('languages:', '  typescript: {}', 'variables:', `  answer: ${answer}`)

const readingAnswer = lines(
  '---',
  'Language: TypeScript',
  '---',
  '',
  '# Main [main.ts]',
  '',
  '{{ answer = ${answer} }}',
  '',
  '=>',
  '',
  `const main = ${anchor('answer')}`,
)

describe('LoomServer — a configuration that changes', () => {
  it('composes an open chapter under the new configuration, keeping unsaved text', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    const main = join(root, 'corpus', 'main.loom')
    install(root, checking(main))
    configure(root, configuredWith(42))
    chapterAt(root, 'main.loom', readingAnswer)
    const note = chapterAt(root, 'note.loom', chapter('Note [note.ts]', "const note = 'saved'"))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      await editor.open(note)
      await editor.edit(note, chapter('Note [note.ts]', "const note = 'unsaved'"))
      expect(await editor.diagnostics(main)).toEqual(["const main = 42 | const note = 'unsaved'"])
      configure(root, configuredWith(43))
      await editor.changed(join(root, '.loom', 'config.yaml'))
      expect(await editor.diagnostics(main)).toEqual(["const main = 43 | const note = 'unsaved'"])
    } finally {
      editor.close()
    }
  }, 30_000)
})

const creating = lines(
  `const { Effect } = globalThis.${runtimeKey}.modules.effect`,
  'const created = { count: 0 }',
  'export default {',
  "  id: 'typescript',",
  "  displayName: 'TypeScript',",
  "  extensions: ['.ts'],",
  '  plugins: () => Effect.succeed([{',
  "    name: 'creating',",
  '    capabilities: { diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false } },',
  '    create: () => {',
  '      created.count += 1',
  '      const mine = created.count',
  '      return {',
  "        provideDiagnostics: (document) => document.languageId === 'typescript'",
  "          ? [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'created ' + mine }]",
  '          : [],',
  '      }',
  '    },',
  '  }]),',
  '}',
)

describe('LoomServer — a compiler setting that changes', () => {
  it('builds the services afresh when a tsconfig.json or a package.json changes', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    install(root, creating)
    configure(root, activated)
    const main = chapterAt(root, 'main.loom', chapter('Main [main.ts]', 'const main = 1'))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      expect(await editor.diagnostics(main)).toEqual(['created 1'])
      writeFileSync(join(root, 'tsconfig.json'), '{}\n')
      await editor.changed(join(root, 'tsconfig.json'), FileChangeType.Created)
      expect(await editor.diagnostics(main)).toEqual(['created 2'])
      writeFileSync(join(root, 'package.json'), '{}\n')
      await editor.changed(join(root, 'package.json'), FileChangeType.Created)
      expect(await editor.diagnostics(main)).toEqual(['created 3'])
    } finally {
      editor.close()
    }
  }, 30_000)
})

const fakeTypeScript = (folder: string, from: string): void => {
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'typescript.js'), `module.exports = { from: ${JSON.stringify(from)} }\n`)
}

const editorCopy = (root: string): string => {
  fakeTypeScript(join(root, 'editor', 'lib'), 'editor')
  return join(root, 'editor', 'lib')
}

const projectAt = (root: string): string => {
  const typescript = join(root, 'project', 'node_modules', 'typescript')
  fakeTypeScript(join(typescript, 'lib'), 'project')
  writeFileSync(join(typescript, 'package.json'), JSON.stringify({ name: 'typescript', version: '6.0.0' }))
  return join(root, 'project')
}

describe('LoomServer — where a TypeScript 6 comes from', () => {
  it('prefers the project\'s copy, then the editor\'s, and loads each once', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-classic-')))
    const tsdk = editorCopy(root)
    const project = projectAt(root)
    const bare = join(root, 'bare')
    mkdirSync(bare)
    const fromOf = (result: ReturnType<ReturnType<typeof classicTypeScript>>): unknown =>
      Result.isSuccess(result) ? (result.success as unknown as { from: string }).from : result.failure
    const withEditor = classicTypeScript({ typescript: { tsdk } })
    expect(fromOf(withEditor(project))).toBe('project')
    expect(fromOf(withEditor(bare))).toBe('editor')
    const first = withEditor(project)
    const again = withEditor(project)
    expect(Result.isSuccess(first) && Result.isSuccess(again) && first.success === again.success).toBe(true)
  })
})

describe('LoomServer — a fix for an ambiguous anchor', () => {
  it('offers the path through each part as a quick fix', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const setup = (part: string, code: string): string =>
      lines(
        '---',
        part,
        'Chapter 1: Setup',
        'Language: TypeScript',
        '---',
        '',
        '# Setup',
        '',
        '=>',
        '',
        code,
      )
    chapterAt(root, 'setup-one.loom', setup('Part I: Saying things', 'const one = 1'))
    chapterAt(root, 'setup-two.loom', setup('Part II: Doing things', 'const two = 2'))
    const main = chapterAt(root, 'main.loom', chapter('Main', anchor('Setup')))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      const actions = await editor.fixes(main, 8)
      expect(
        actions
          .map((action) => [
            action.title,
            action.kind,
            Object.values(action.edit?.changes ?? {})
              .flat()
              .map((edit) => [edit.newText, edit.range.start.character, edit.range.end.character]),
          ])
          .sort(),
      ).toEqual([
        ['Write the path `Doing things, Setup`', 'quickfix', [['Doing things, Setup', 3, 8]]],
        ['Write the path `Saying things, Setup`', 'quickfix', [['Saying things, Setup', 3, 8]]],
      ])
      expect(
        actions.every((action) =>
          Object.keys(action.edit?.changes ?? {}).every((uri) => uri.endsWith('/main.loom')),
        ),
      ).toBe(true)
    } finally {
      editor.close()
    }
  }, 30_000)
})

describe('LoomServer — an approval in the editor', () => {
  it('offers to track a reference, and writes the file that keeps relations', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    chapterAt(root, 'fees.loom', lines('# Fees', '', 'A fee is charged once a month.'))
    const main = chapterAt(
      root,
      'main.loom',
      lines('---', 'Language: TypeScript', '---', '', '# Main', '', `Main charges ${anchor('Fees')}.`),
    )
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      const offered = (await editor.fixes(main, 6)).filter((action) =>
        action.title.startsWith('Track'),
      )
      expect(offered.map((action) => [action.title, action.kind])).toEqual([
        ['Track changes to `Fees`', 'quickfix'],
      ])
      const [created, written] = offered[0]?.edit?.documentChanges ?? []
      expect(created).toEqual({
        kind: 'create',
        uri: pathToFileURL(join(root, '.loom', 'relations.lock')).href,
        options: { overwrite: true, ignoreIfExists: false },
      })
      const text = written !== undefined && 'edits' in written ? written.edits[0]?.newText ?? '' : ''
      expect(text).toContain('"loom":"corpus/main.loom"')
      expect(text).toContain('"kind":"link","to":"Fees"')
      writeFileSync(join(root, '.loom', 'relations.lock'), text)
      await editor.changed(join(root, '.loom', 'relations.lock'))
      expect(
        (await editor.fixes(main, 6)).filter((action) => action.title.startsWith('Track')),
      ).toEqual([])
      const fees = join(root, 'corpus', 'fees.loom')
      writeFileSync(fees, lines('# Fees', '', 'A fee is charged twice a month.'))
      await editor.changed(fees)
      expect(await editor.diagnostics(main)).toContain(
        '`Fees` has changed since this reference to it was approved.',
      )
      expect((await editor.fixes(main, 6)).map((action) => action.title)).toContain(
        'Approve `Fees` as it stands now',
      )
    } finally {
      editor.close()
      rmSync(root, { recursive: true, force: true })
    }
  }, 30_000)
})

describe('LoomServer — a concept moved up', () => {
  const moveCase = async (experimental?: unknown): Promise<ReadonlyArray<CodeAction>> => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    chapterAt(root, 'book.loom', lines('# Money', '', 'A corpus about money.'))
    const accounts = chapterAt(
      root,
      'accounts.loom',
      lines(
        '---',
        'Part I: Billing',
        'Chapter 1: Accounts',
        '---',
        '',
        '# Accounts',
        '',
        '## Account {Concept}',
        '',
        'A ledger.',
      ),
    )
    const editor = await editorAt(root, experimental)
    try {
      await editor.open(accounts)
      return (await editor.fixes(accounts, 7)).filter((action) => action.kind === 'refactor.move')
    } finally {
      editor.close()
    }
  }

  it('offers the nearest scope to an editor with no picker', async () => {
    const actions = await moveCase()
    expect(
      actions.map((action) => [
        action.title,
        Object.keys(action.edit?.changes ?? {})
          .map((uri) => uri.slice(uri.lastIndexOf('/') + 1))
          .sort(),
      ]),
    ).toEqual([['Move `Account` up to the corpus', ['accounts.loom', 'book.loom']]])
  }, 30_000)

  it('hands every target to an editor that picks', async () => {
    const actions = await moveCase({ commands: { commands: ['loom.moveConcept'] } })
    expect(
      actions.map((action) => [
        action.title,
        action.command?.command,
        (action.command?.arguments?.[0] as ReadonlyArray<{ readonly title: string }>).map(
          (target) => target.title,
        ),
      ]),
    ).toEqual([['Move `Account` up…', 'loom.moveConcept', ['Move `Account` up to the corpus']]])
  }, 30_000)
})

describe('LoomServer — the title beside a number', () => {
  it('shows the chapter title after a chapter named by number', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    chapterAt(
      root,
      'words.loom',
      lines(
        '---',
        'Part I, Chapter 2: Words',
        'Language: TypeScript',
        '---',
        '',
        '# Words',
        '',
        '## Saying hello',
        '',
        '=>',
        '',
        'const hi = 1',
      ),
    )
    const main = chapterAt(root, 'main.loom', chapter('Main', anchor('Chapter 2, Saying hello')))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      expect(await editor.hints(main)).toEqual([
        { position: { line: 8, character: 12 }, label: 'Words' },
      ])
    } finally {
      editor.close()
    }
  }, 30_000)
})

describe('LoomServer — a box folded under its caption', () => {
  it('folds a box from its opening line to its closing line', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const grid = chapterAt(
      root,
      'grid.loom',
      lines(
        '# Grid',
        '',
        'The room is small.',
        '',
        '::: Why a grid',
        'The room needs no engine.',
        ':::',
      ),
    )
    const editor = await editorAt(root)
    try {
      await editor.open(grid)
      expect(await editor.folds(grid)).toContainEqual({
        startLine: 4,
        endLine: 6,
        kind: 'region',
        collapsedText: 'Why a grid',
      })
    } finally {
      editor.close()
    }
  }, 30_000)
})

describe('LoomServer — braces as they are typed', () => {
  it('offers the kinds and the keys an anchor takes between its braces', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const main = chapterAt(root, 'main.loom', chapter('Main', `${anchor('Greeting')}{To b}`))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      expect(await editor.completions(main, 8, 17)).toEqual([
        {
          label: 'To be settled',
          textEdit: {
            range: { start: { line: 8, character: 13 }, end: { line: 8, character: 17 } },
            newText: 'To be settled',
          },
        },
        {
          label: 'Module',
          textEdit: {
            range: { start: { line: 8, character: 13 }, end: { line: 8, character: 17 } },
            newText: 'Module',
          },
        },
        {
          label: 'kind',
          textEdit: {
            range: { start: { line: 8, character: 13 }, end: { line: 8, character: 17 } },
            newText: 'kind=',
          },
        },
        {
          label: 'provides',
          textEdit: {
            range: { start: { line: 8, character: 13 }, end: { line: 8, character: 17 } },
            newText: 'provides=',
          },
        },
      ])
    } finally {
      editor.close()
    }
  }, 30_000)
})

const declaring = lines(
  `const { Effect } = globalThis.${runtimeKey}.modules.effect`,
  'export default {',
  "  id: 'typescript',",
  "  displayName: 'TypeScript',",
  "  extensions: ['.ts'],",
  '  plugins: () => Effect.succeed([{',
  "    name: 'declaring',",
  '    capabilities: { documentSymbolProvider: true },',
  '    create: () => ({',
  '      provideDocumentSymbols: (document) =>',
  "        document.languageId !== 'typescript'",
  '          ? undefined',
  '          : [...document.getText().matchAll(/const (\\w+)/g)].map((match) => {',
  '              const start = document.positionAt(match.index + 6)',
  '              const end = document.positionAt(match.index + match[0].length)',
  '              return { name: match[1], kind: 13, range: { start, end }, selectionRange: { start, end } }',
  '            }),',
  '    }),',
  '  }]),',
  '}',
)

describe('LoomServer — names a section must provide', () => {
  it('reports each name an anchor expects that its section does not declare', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    install(root, declaring)
    configure(root, activated)
    chapterAt(
      root,
      'greeting.loom',
      lines(
        '---',
        'Part I, Chapter 2: Greeting',
        'Language: TypeScript',
        '---',
        '',
        '# Greeting',
        '',
        '=>',
        '',
        'const greet = (name: string) => name',
      ),
    )
    const main = chapterAt(
      root,
      'main.loom',
      chapter('Main', `${anchor('Greeting')}{provides=[greet, farewell]}`),
    )
    const local = chapterAt(
      root,
      'local.loom',
      lines(
        '---',
        'Language: TypeScript',
        '---',
        '',
        '# Local',
        '',
        '=>',
        '',
        `${anchor('Helper')}{provides=[help, assist]}`,
        '',
        '## Helper',
        '',
        '=>',
        '',
        'const help = 1',
      ),
    )
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      await editor.open(local)
      expect(await editor.diagnostics(main)).toEqual([
        '`Greeting` declares no `farewell`, though this anchor lists it in `provides`. Declare it in `Greeting`, or take it out of `provides`.',
      ])
      expect(await editor.diagnostics(local)).toEqual([
        '`Helper` declares no `assist`, though this anchor lists it in `provides`. Declare it in `Helper`, or take it out of `provides`.',
      ])
    } finally {
      editor.close()
    }
  }, 30_000)
})

describe('LoomServer — a language nothing serves', () => {
  it('warns of the language a chapter names', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const main = chapterAt(root, 'main.loom', chapter('Main [main.ts]', 'const main = 1'))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      expect(await editor.diagnostics(main)).toEqual([
        'No language service of this workspace serves `typescript`, so the editor checks none of its code. The code tangles all the same. Turn the language on with `loom add typescript`.',
      ])
    } finally {
      editor.close()
    }
  }, 30_000)

  it('warns of nothing in a folder that is no workspace', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    const main = join(root, 'main.loom')
    writeFileSync(main, chapter('Main [main.ts]', 'const main = 1'))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      expect(await editor.diagnostics(main)).toEqual([])
    } finally {
      editor.close()
    }
  }, 30_000)
})

describe('LoomServer — a name that waits', () => {
  it('clears when an edit declares the section or the chapter it names', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const wordsHead = ['---', 'Part I, Chapter 2: Words', '---', '', '# Words']
    const words = chapterAt(root, 'words.loom', lines(...wordsHead))
    const main = chapterAt(root, 'main.loom', plain('Main', anchor('Words, Saying hello')))
    const other = chapterAt(root, 'other.loom', plain('Other', anchor('A chapter to come')))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      await editor.open(words)
      await editor.open(other)
      expect(await editor.diagnostics(main)).toEqual([
        'No section or chapter is called `Words, Saying hello`. Write one, or label this anchor `{To be settled}`.',
      ])
      await editor.edit(
        words,
        lines(...wordsHead, '', '## Saying hello', '', '=>', '', 'const hi = 1'),
      )
      expect(await editor.diagnostics(main)).toEqual([])
      expect(await editor.diagnostics(other)).toEqual([
        'No section or chapter is called `A chapter to come`. Write one, or label this anchor `{To be settled}`.',
      ])
      const later = chapterAt(
        root,
        'later.loom',
        lines(
          '---',
          'Part I, Chapter 3: A chapter to come',
          '---',
          '',
          '# A chapter to come',
          '',
          '=>',
          '',
          'const later = 1',
        ),
      )
      await editor.changed(later, FileChangeType.Created)
      expect(await editor.diagnostics(other)).toEqual([])
    } finally {
      editor.close()
    }
  }, 30_000)

  it('offers quick fixes that declare the missing section or mark it to be settled', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const main = chapterAt(root, 'main.loom', chapter('Main', anchor('Saying goodbye')))
    const editor = await editorAt(root)
    try {
      await editor.open(main)
      const actions = await editor.fixes(main, 8)
      expect(
        actions.map((action) => [
          action.title,
          Object.values(action.edit?.changes ?? {})
            .flat()
            .map((edit) => [edit.newText, edit.range.start.line, edit.range.start.character]),
        ]).sort(),
      ).toEqual([
        ['Declare the section `Saying goodbye`', [['\n# Saying goodbye\n', 9, 0]]],
        ['Mark `Saying goodbye` to be settled', [['{To be settled}', 8, 18]]],
      ])
    } finally {
      editor.close()
    }
  }, 30_000)
})

const roomsOf = (): string =>
  lines('---', 'Chapter: Rooms', 'Book: The game', 'Language: TypeScript', '---', '', '# Rooms', '', '=>', '', 'export const rooms = 3')

describe('LoomServer — the books of a workspace', () => {
  it('lists each book with the chapters that name it', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    const answer = workspaceAt(root, standIn(false))
    const rooms = join(root, 'corpus', 'rooms.loom')
    writeFileSync(rooms, roomsOf())
    const editor = await editorAt(root)
    try {
      const { books } = await editor.contents()
      expect(books.map((book) => [book.name, book.orphans.map((chapter) => chapter.path)])).toEqual([
        ['', [answer]],
        ['The game', [rooms]],
      ])
    } finally {
      editor.close()
    }
  }, 30_000)
})

type Answered = WorkspaceEdit & { readonly removed: ReadonlyArray<string> }

describe('LoomServer — what an application asks', () => {
  it('outlines a loom, answers an edit, and refuses one with its failure', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    const answer = workspaceAt(root, standIn(false))
    const rooms = join(root, 'corpus', 'rooms.loom')
    const editor = await editorAt(root)
    const refusal = (params: unknown) =>
      editor.ask(editRequest, params).then(
        () => undefined,
        (error: { readonly code: number; readonly data: Readonly<Record<string, unknown>> }) =>
          error,
      )
    try {
      const outline = await editor.ask<Outline>(outlineRequest, { uri: pathToFileURL(answer).href })
      expect([
        outline.kind,
        outline.title,
        outline.sections.map((section) => section.name),
      ]).toEqual(['Chapter', 'Answer', ['Answer']])
      const made = await editor.ask<Answered>(editRequest, {
        edit: {
          _tag: 'MakeLoom',
          uri: pathToFileURL(rooms).href,
          kind: 'Chapter',
          book: '',
          title: 'Rooms',
        },
      })
      expect(made.documentChanges).toEqual([
        { kind: 'create', uri: pathToFileURL(rooms).href },
        {
          textDocument: { uri: pathToFileURL(rooms).href, version: null },
          edits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
              newText: lines('---', 'Chapter: Rooms', '---', '', '# Rooms'),
            },
          ],
        },
      ])
      expect(made.removed).toEqual([])
      const removed = await editor.ask<Answered>(editRequest, {
        edit: { _tag: 'RemoveLoom', uri: pathToFileURL(answer).href },
      })
      expect(removed.removed).toEqual([pathToFileURL(answer).href])
      const missing = await refusal({
        edit: {
          _tag: 'RenameSection',
          uri: pathToFileURL(answer).href,
          section: 'Nothing',
          name: 'Else',
        },
      })
      expect([missing?.code, missing?.data]).toEqual([
        -32803,
        { _tag: 'NoSuchSection', path: answer, section: 'Nothing' },
      ])
      expect((await refusal({ edit: { _tag: 'Unknown' } }))?.data._tag).toBe('RequestUnread')
      expect(await editor.ask<unknown>(conceptsRequest, {})).toEqual({ concepts: [] })
      expect(await editor.ask<unknown>(typesRequest, {})).toEqual(coreTypes)
    } finally {
      editor.close()
    }
  }, 30_000)
})

describe('LoomServer — a trope box', () => {
  const shopWith = (braces: string) =>
    lines(
      '---',
      'Language: TypeScript',
      '---',
      '',
      '# The shop',
      '',
      'A shop charges for what it sells.',
      '',
      `::: Payments ${braces}`,
      'Charge a member monthly.',
      ':::',
      '',
      '## The program [shop.ts]',
      '',
      '=>',
      anchor('Payments'),
    )
  const billingWith = (opening: string) =>
    lines(
      '---',
      'Language: TypeScript',
      '---',
      '',
      '# Billing',
      '',
      opening,
      '',
      '=>',
      'const charge = 1',
    )
  const lineOf = (text: string, part: string) =>
    text.split('\n').findIndex((row) => row.includes(part))
  const settled = shopWith('{kind=Trope anchors=Billing}')

  it('notes a trope that points nowhere, and settles it as the author points it', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const shop = chapterAt(root, 'shop.loom', shopWith('{Trope}'))
    const billing = chapterAt(root, 'billing.loom', billingWith('Charge a member monthly.'))
    const editor = await editorAt(root)
    try {
      await editor.open(shop)
      await editor.open(billing)
      expect(await editor.diagnostics(shop)).toContain(
        'The `Payments` trope points nowhere yet. Name the section or chapter that holds it with `anchors`.',
      )
      await editor.edit(shop, settled)
      const after = await editor.diagnostics(shop)
      expect(
        after.filter(
          (message) => message.startsWith('To be settled') || message.includes('points nowhere'),
        ),
      ).toEqual([])
    } finally {
      editor.close()
    }
  }, 30_000)

  it('follows the trope to its entry point, and renames the entry point with its anchors value', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const shop = chapterAt(root, 'shop.loom', settled)
    const opening = billingWith('Charge a member monthly.')
    const billing = chapterAt(root, 'billing.loom', opening)
    const editor = await editorAt(root)
    try {
      await editor.open(shop)
      await editor.open(billing)
      const box = lineOf(settled, '::: Payments')
      expect(await editor.definition(shop, box, 5)).toEqual([
        { uri: pathToFileURL(billing).href, line: lineOf(opening, '# Billing') },
      ])
      const renamed = await editor.rename(billing, lineOf(opening, '# Billing'), 3, 'Invoicing')
      expect(renamed.map((one) => [one.uri, one.line, one.newText]).sort()).toEqual(
        [
          [pathToFileURL(billing).href, lineOf(opening, '# Billing'), 'Invoicing'],
          [pathToFileURL(shop).href, box, 'Invoicing'],
        ].sort(),
      )
    } finally {
      editor.close()
    }
  }, 30_000)

  it('writes an edit to the entry point into the box', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const shop = chapterAt(root, 'shop.loom', settled)
    const billing = chapterAt(root, 'billing.loom', billingWith('Charge a member monthly.'))
    const editor = await editorAt(root)
    try {
      await editor.open(shop)
      await editor.open(billing)
      await editor.edit(billing, billingWith('Charge a member yearly.'))
      const [asked] = await editor.applied()
      const box = lineOf(settled, 'Charge a member monthly.')
      expect(asked?.edit.documentChanges).toEqual([
        {
          textDocument: { uri: pathToFileURL(shop).href, version: 1 },
          edits: [
            {
              range: { start: { line: box, character: 0 }, end: { line: box + 1, character: 0 } },
              newText: 'Charge a member yearly.\n',
            },
          ],
        },
      ])
    } finally {
      editor.close()
    }
  }, 30_000)
})

describe("LoomServer — a trope's entries", () => {
  const paymentsText = lines(
    '---',
    'Trope Chapter: Payments',
    'Language: TypeScript',
    'Entries: Billing',
    '---',
    '',
    '# Payments',
    '',
    '=>',
    anchor('Billing'),
  )
  const billingText = lines(
    '---',
    'Language: TypeScript',
    'Rooted in: Payments',
    '---',
    '',
    '# Billing',
    '',
    '=>',
    'const charge = 1',
  )
  const lineOf = (text: string, part: string) =>
    text.split('\n').findIndex((row) => row.includes(part))

  it('follows an entry to its chapter, and renames the chapter with its entry', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const payments = chapterAt(root, 'payments.loom', paymentsText)
    const billing = chapterAt(root, 'billing.loom', billingText)
    const editor = await editorAt(root)
    try {
      await editor.open(payments)
      await editor.open(billing)
      const entry = lineOf(paymentsText, 'Entries:')
      const title = lineOf(billingText, '# Billing')
      expect(await editor.definition(payments, entry, 11)).toEqual([
        { uri: pathToFileURL(billing).href, line: title },
      ])
      const renamed = await editor.rename(billing, title, 3, 'Invoicing')
      expect(renamed.map((one) => [one.uri, one.line, one.newText]).sort()).toEqual(
        [
          [pathToFileURL(billing).href, title, 'Invoicing'],
          [pathToFileURL(payments).href, entry, 'Invoicing'],
          [pathToFileURL(payments).href, lineOf(paymentsText, anchor('Billing')), 'Invoicing'],
        ].sort(),
      )
    } finally {
      editor.close()
    }
  }, 30_000)

  it('follows a Rooted in line to its root, and renames the root with it', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const payments = chapterAt(root, 'payments.loom', paymentsText)
    const billing = chapterAt(root, 'billing.loom', billingText)
    const editor = await editorAt(root)
    try {
      await editor.open(payments)
      await editor.open(billing)
      const rooted = lineOf(billingText, 'Rooted in:')
      const identity = lineOf(paymentsText, 'Trope Chapter:')
      expect(await editor.definition(billing, rooted, 13)).toEqual([
        { uri: pathToFileURL(payments).href, line: identity },
      ])
      const renamed = await editor.rename(payments, identity, 17, 'Charges')
      expect(renamed.map((one) => [one.uri, one.line, one.newText]).sort()).toEqual(
        [
          [pathToFileURL(payments).href, identity, 'Charges'],
          [pathToFileURL(billing).href, rooted, 'Charges'],
        ].sort(),
      )
    } finally {
      editor.close()
    }
  }, 30_000)
})

const recording = () => {
  const scripts = new Map<string, { isAssociationDirty?: boolean }>()
  const deleted: Array<string> = []
  const language = {
    scripts: {
      get: (uri: URI) => {
        const script = scripts.get(uri.toString()) ?? {}
        scripts.set(uri.toString(), script)
        return script
      },
      delete: (uri: URI) => {
        deleted.push(uri.toString())
      },
    },
  }
  return { languageService: { context: { language } }, scripts, deleted }
}

const projectOf = (
  answering: ReturnType<typeof recording>,
  other: ReturnType<typeof recording>,
): LanguageServerProject =>
  ({
    setup: () => {},
    reload: () => {},
    getLanguageService: async () => answering.languageService,
    getExistingLanguageServices: async () => [
      answering.languageService,
      other.languageService,
    ],
  }) as unknown as LanguageServerProject

const serverWith = (...open: ReadonlyArray<URI>): LanguageServer =>
  ({
    documents: { all: () => open.map((uri) => ({ uri: uri.toString() })) },
  }) as unknown as LanguageServer

const closedEditor = {
  documents: { all: () => [], get: () => undefined },
  workspaceFolders: { all: [] },
  configurations: { get: async () => undefined, onDidChange: () => ({ dispose: () => {} }) },
  fileWatcher: { onDidChangeWatchedFiles: () => ({ dispose: () => {} }) },
} as unknown as LanguageServer

const editorThat = (declares: boolean) => {
  const asked: Array<string> = []
  const asking = (name: string) => ({
    refresh: () => {
      asked.push(name)
      return Promise.resolve()
    },
  })
  const server = {
    initializeParams: {
      capabilities: {
        workspace: declares
          ? { semanticTokens: { refreshSupport: true }, inlayHint: { refreshSupport: true } }
          : {},
      },
    },
    connection: { languages: { semanticTokens: asking('colours'), inlayHint: asking('hints') } },
    languageFeatures: { requestRefresh: () => asking('everything').refresh() },
  } as unknown as LanguageServer
  return { server, asked }
}

const editorShowing = (...open: ReadonlyArray<URI>) => {
  const sent: Array<unknown> = []
  const refreshes: Array<boolean> = []
  const server = {
    documents: { all: () => open.map((uri) => ({ uri: uri.toString() })) },
    connection: {
      sendDiagnostics: (published: unknown) => {
        sent.push(published)
        return Promise.resolve()
      },
    },
    languageFeatures: {
      requestRefresh: (clearing: boolean) => {
        refreshes.push(clearing)
        return Promise.resolve()
      },
    },
  } as unknown as LanguageServer
  return { server, sent, refreshes }
}

const overFolders = ManagedRuntime.make(
  LoomCompiler.layer.pipe(
    Layer.provideMerge(DocumentSource.layer),
    Layer.provide(DiskCache),
    Layer.provide(FileSystemSettings),
    Layer.provideMerge(FileSystemSource),
    Layer.provide(LoomConfig.layer),
  ),
)

const projectAnswering = async (answeringFor: (workspace: string) => ReturnType<typeof recording>) => {
  const { services, projects, places, reprojecting, edited } = await Effect.runPromise(
    Effect.all({
      services: Cache.make({
        capacity: Infinity,
        lookup: (_: string) => Effect.succeed<ReadonlyArray<LanguageServicePlugin>>([]),
      }),
      projects: Cache.make({
        capacity: Infinity,
        lookup: (workspace: string) =>
          Effect.sync(() => projectOf(answeringFor(workspace), recording())),
      }),
      places: Cache.make({
        capacity: Infinity,
        lookup: (_: string): Effect.Effect<Option.Option<string>, ReadError> =>
          Effect.succeed(Option.none()),
      }),
      reprojecting: Semaphore.make(1),
      edited: Ref.make<ReadonlySet<string>>(new Set()),
    }),
  )
  return {
    project: workspaceProject(
      overFolders,
      serverWith(),
      home,
      services,
      projects,
      places,
      reprojecting,
      edited,
    ),
    reprojecting,
  }
}

const home = '/nowhere'

const mainUri = URI.file('/nowhere/corpus/main.loom')

const goneUri = URI.file('/nowhere/corpus/gone.loom')

describe('LoomServer — the pass piece by piece', () => {
  it('marks an open loom where it is answered and forgets a deleted one everywhere', async () => {
    const answering = recording()
    const other = recording()
    await Effect.runPromise(
      refreshProject(serverWith(mainUri), home, home, projectOf(answering, other), [goneUri]).pipe(
        Effect.provide(FileSystemSource),
      ),
    )
    expect(answering.scripts.get(mainUri.toString())).toEqual({ isAssociationDirty: true })
    expect(other.scripts.has(mainUri.toString())).toBe(false)
    expect(answering.deleted).toEqual([goneUri.toString()])
    expect(other.deleted).toEqual([goneUri.toString()])
  })

  it('turns a close into the change it amounts to', () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    const saved = chapterAt(folder, 'saved.loom', chapter('Saved', 'const saved = 1'))
    const uri = URI.file(saved)
    const gone = URI.file(join(folder, 'corpus', 'gone.loom'))
    const closed = (loom: URI, text: string) =>
      Effect.runSync(
        closeOf(loom, text).pipe(
          Effect.provide(DocumentSource.layer.pipe(Layer.provideMerge(FileSystemSource))),
        ),
      )
    expect(closed(uri, chapter('Saved', 'const saved = 1'))).toEqual([])
    expect(closed(uri, chapter('Saved', 'const saved = 2'))).toEqual([
      { uri: uri.toString(), type: FileChangeType.Changed },
    ])
    expect(closed(gone, chapter('Gone', 'const gone = 1'))).toEqual([
      { uri: gone.toString(), type: FileChangeType.Deleted },
    ])
  })

  it('notes every open loom a configuration change evicts, nested workspaces included', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    configure(join(root, 'nested'), inactive)
    const own = URI.file(join(root, 'corpus', 'main.loom'))
    const nested = URI.file(join(root, 'nested', 'corpus', 'note.loom'))
    const outside = URI.file(join(realpathSync(mkdtempSync(join(tmpdir(), 'loom-other-'))), 'x.loom'))
    const edited = await Effect.runPromise(Ref.make<ReadonlySet<string>>(new Set()))
    await Effect.runPromise(
      rebuildUnder(serverWith(own, nested, outside), edited, `${root}/`).pipe(
        Effect.provide(
          LoomCompiler.layer.pipe(
            Layer.provide(DocumentSource.layer),
            Layer.provide(DiskCache),
            Layer.provideMerge(FileSystemSource),
            Layer.provide(FileSystemSettings),
            Layer.provide(LoomConfig.layer),
          ),
        ),
      ),
    )
    expect([...(await Effect.runPromise(Ref.get(edited)))].sort()).toEqual(
      [own.fsPath, nested.fsPath].sort(),
    )
  })

  it('holds a request back while a reprojection runs', async () => {
    const answering = recording()
    const { project, reprojecting } = await projectAnswering(() => answering)
    await Effect.runPromise(reprojecting.take(1))
    const answer = Promise.resolve(project.getLanguageService(mainUri))
    const waited = await Promise.race([
      answer.then(() => 'answered'),
      new Promise<string>((resolve) => setTimeout(() => resolve('waiting'), 100)),
    ])
    expect(waited).toBe('waiting')
    await Effect.runPromise(reprojecting.release(1))
    expect<unknown>(await answer).toBe(answering.languageService)
  })

  it('answers a document that is no file from the project of home', async () => {
    const asked: Array<string> = []
    const { project } = await projectAnswering((workspace) => {
      asked.push(workspace)
      return recording()
    })
    await project.getLanguageService(URI.parse('untitled:Untitled-1'))
    await project.getLanguageService(URI.parse('git:/nowhere/corpus/main.loom'))
    expect(asked).toEqual([home])
  })

  it('projects a loom the editor has closed from disk, and reads it once', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'loom-server-')))
    configure(root, inactive)
    const text = chapter('Answer', 'const answer = 42')
    const closed = URI.file(chapterAt(root, 'answer.loom', text))
    const languageService = await projectOver(overFolders, closedEditor, []).getLanguageService(
      closed,
    )
    const first = languageService.context.language.scripts.get(closed)
    const again = languageService.context.language.scripts.get(closed)
    expect(first?.snapshot.getText(0, first.snapshot.getLength())).toBe(text)
    expect(first?.generated?.root.snapshot.getText(0, text.length)).toBe(text)
    expect(again?.snapshot).toBe(first?.snapshot)
  })

  it('asks an editor for colours and hints again after an edit, and never for everything', () => {
    const able = editorThat(true)
    refreshDecorations(able.server)
    expect(able.asked).toEqual(['colours', 'hints'])
    const unable = editorThat(false)
    refreshDecorations(unable.server)
    expect(unable.asked).toEqual([])
  })

  it('clears what the editor shows itself, and asks Volar for a refresh that clears nothing', () => {
    const showing = editorShowing(mainUri)
    clearAndRefresh(showing.server)
    expect(showing.sent).toEqual([{ uri: mainUri.toString(), diagnostics: [] }])
    expect(showing.refreshes).toEqual([false])
  })
})
