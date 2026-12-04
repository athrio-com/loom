import { Array, Option } from 'effect'
import type { MessageConnection } from 'vscode-jsonrpc/browser'
import type { WorkspaceClientCapabilities } from 'vscode-languageserver/browser'
import type { CarriedTropes, Location, WorkspaceData } from '../../src/HostPage'
import type { Served } from './HostedServers'

export const lines = (...rows: ReadonlyArray<string>): string => `${rows.join('\n')}\n`

const anchor = (name: string): string => `::${'['}${name}]`

const greeting = lines(
  '---',
  'Chapter 1: Greeting',
  'Package: greeting.ts',
  'Language: TypeScript',
  '---',
  '',
  '# Greeting',
  '',
  `The greeting says hello to ${anchor('Names, The name')}.`,
  '',
  'Read more at [the Loom site](https://loomframework.com).',
  '',
  '## The greeting {Tangle}',
  '',
  '=>',
  '',
  anchor('Names, The name'),
  '',
  'console.log(`hello ${name}`)',
  '',
  '## A farewell {lang=TypeScript}',
  '',
  '=>',
  '',
  "console.log('bye')",
)

const names = lines(
  '---',
  'Chapter 2: Names',
  'Language: TypeScript',
  '---',
  '',
  '# Names',
  '',
  '## The name',
  '',
  '=>',
  '',
  "const name = 'world'",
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

export interface Kept {
  readonly manifest: unknown
  readonly looms: Readonly<Record<string, string>>
  readonly relations?: ReadonlyArray<unknown>
}

export const book: Kept = {
  manifest: { corpus: 'corpus' },
  looms: { 'corpus/greeting.loom': greeting, 'corpus/names.loom': names },
}

const diagrams: Kept = {
  manifest: { corpus: 'corpus', tropes: { mermaid: {} } },
  looms: { 'corpus/cells.loom': cells },
}

export const address = 'memory:/workspaces'

export const workspaceIn = (workspace: string): Location => `${address}/${workspace}`

export const locationIn = (workspace: string, path: string): Location =>
  `${workspaceIn(workspace)}/${path}`

const dataOf = (workspace: string, { manifest, looms, relations }: Kept): WorkspaceData => ({
  manifest,
  looms: Object.fromEntries(
    Object.entries(looms).map(([path, text]) => [locationIn(workspace, path), text]),
  ),
  relations: relations ?? [],
})

export const heldIn = (
  kept: Readonly<Record<string, Kept>>,
): Readonly<Record<Location, WorkspaceData>> =>
  Object.fromEntries(
    Object.entries(kept).map(([workspace, each]) => [workspaceIn(workspace), dataOf(workspace, each)]),
  )

export interface Folder {
  readonly uri: string
  readonly name: string
}

export const folderOf = (workspace: string): Folder => ({
  uri: workspaceIn(workspace),
  name: workspace,
})

export const greeted = async (
  connection: MessageConnection,
  folders: ReadonlyArray<Folder>,
  declared: WorkspaceClientCapabilities = {},
): Promise<void> => {
  connection.onRequest(() => null)
  connection.listen()
  await connection.sendRequest('initialize', {
    processId: null,
    rootUri: null,
    workspaceFolders: folders,
    capabilities: {
      workspace: {
        workspaceFolders: true,
        didChangeWatchedFiles: { dynamicRegistration: true },
        ...declared,
      },
    },
  })
  await connection.sendNotification('initialized', {})
}

export const opened = (connection: MessageConnection, uri: string, text: string): Promise<void> =>
  connection.sendNotification('textDocument/didOpen', {
    textDocument: { uri, languageId: 'loom', version: 1, text },
  })

export const answersOf = async (connection: MessageConnection, uri: string) => {
  const at = { textDocument: { uri }, position: { line: 16, character: 5 } }
  await opened(connection, uri, greeting)
  return {
    problems: await connection.sendRequest('textDocument/diagnostic', { textDocument: { uri } }),
    definition: await connection.sendRequest('textDocument/definition', at),
    hover: await connection.sendRequest('textDocument/hover', {
      textDocument: { uri },
      position: { line: 20, character: 16 },
    }),
    completion: await connection.sendRequest('textDocument/completion', {
      textDocument: { uri },
      position: { line: 20, character: 15 },
    }),
    outline: await connection.sendRequest('loom/outline', { uri }),
    books: await connection.sendRequest('loom/contents'),
    retitled: await connection.sendRequest('loom/edit', {
      edit: { _tag: 'RetitleLoom', uri, title: 'Hello' },
    }),
  }
}

export type Answers = Awaited<ReturnType<typeof answersOf>>

interface Problem {
  readonly message: string
  readonly severity?: number
}

const problemsIn = (connection: MessageConnection, uri: string): Promise<ReadonlyArray<Problem>> =>
  connection
    .sendRequest<{ readonly items: ReadonlyArray<Problem> }>('textDocument/diagnostic', {
      textDocument: { uri },
    })
    .then(({ items }) => items)

const errorsIn = (connection: MessageConnection, uri: string): Promise<ReadonlyArray<string>> =>
  problemsIn(connection, uri).then((problems) =>
    problems.filter(({ severity }) => severity === 1).map(({ message }) => message),
  )

const messagesIn = (
  connection: MessageConnection,
  uri: string,
  kept: (message: string) => boolean,
): Promise<ReadonlyArray<string>> =>
  problemsIn(connection, uri).then((problems) => problems.map(({ message }) => message).filter(kept))

const boxFaultsOf = (connection: MessageConnection, uri: string): Promise<ReadonlyArray<string>> =>
  messagesIn(connection, uri, (message) => message.startsWith('A box takes no'))

const driftIn = (connection: MessageConnection, uri: string): Promise<ReadonlyArray<string>> =>
  messagesIn(connection, uri, (message) => message.includes('has changed since'))

const linksIn = (connection: MessageConnection, uri: string): Promise<ReadonlyArray<string>> =>
  connection
    .sendRequest<ReadonlyArray<{ readonly target?: string }>>('textDocument/documentLink', {
      textDocument: { uri },
    })
    .then((links) => Array.getSomes(links.map(({ target }) => Option.fromNullishOr(target))))

interface Standing {
  readonly books: unknown
  readonly errors: ReadonlyArray<string>
}

export interface Report {
  readonly answers: Answers
  readonly links: ReadonlyArray<string>
  readonly boxFaults: {
    readonly carried: ReadonlyArray<string>
    readonly bare: ReadonlyArray<string>
  }
  readonly apart: {
    readonly edited: ReadonlyArray<string>
    readonly before: Standing
    readonly after: Standing
  }
  readonly stored: Stored
}

interface Stored {
  readonly drift: { readonly before: ReadonlyArray<string>; readonly after: ReadonlyArray<string> }
  readonly deleted: ReadonlyArray<string>
  readonly created: ReadonlyArray<string>
  readonly changed: ReadonlyArray<string>
  readonly installed: {
    readonly before: ReadonlyArray<string>
    readonly after: ReadonlyArray<string>
  }
}

export const reportParts: ReadonlyArray<keyof Report> = [
  'answers',
  'links',
  'boxFaults',
  'apart',
  'stored',
]

const greetingIn = locationIn('book', 'corpus/greeting.loom')

const namesIn = locationIn('book', 'corpus/names.loom')

const cellsIn = locationIn('diagrams', 'corpus/cells.loom')

const renamed = names.replace('## The name', '## Another name')

const standingOf = async (connection: MessageConnection): Promise<Standing> => ({
  books: await connection.sendRequest('loom/contents'),
  errors: await errorsIn(connection, greetingIn),
})

const boxFaultsIn = async (
  serve: Served,
  id: string,
  tropes: CarriedTropes,
): Promise<ReadonlyArray<string>> => {
  const server = serve(id, heldIn({ diagrams }), tropes)
  await greeted(server.connection, [folderOf('diagrams')])
  await opened(server.connection, cellsIn, cells)
  const faults = await boxFaultsOf(server.connection, cellsIn)
  await server.close()
  return faults
}

const fileChange = { created: 1, changed: 2, deleted: 3 } as const

const fileChanged = (connection: MessageConnection, uri: string, type: number): Promise<void> =>
  connection.sendNotification('workspace/didChangeWatchedFiles', { changes: [{ uri, type }] })

const staleApproval = {
  loom: greetingIn,
  section: 'Greeting',
  kind: 'link',
  to: 'Names, The name',
  fingerprint: 'stale',
}

const storedBy = async (serve: Served, mermaid: string): Promise<Stored> => {
  const server = serve(
    'stored',
    heldIn({
      book: { ...book, relations: [staleApproval] },
      diagrams: { ...diagrams, manifest: { corpus: 'corpus' } },
    }),
    { mermaid: { '01-mermaid.loom': mermaid } },
  )
  const { connection } = server
  const keptAndTold = async (workspace: string, kept: Kept, file: string, type: number) => {
    await server.keep(workspaceIn(workspace), dataOf(workspace, kept))
    await fileChanged(connection, file, type)
  }
  await greeted(connection, [folderOf('book')])
  await opened(connection, greetingIn, greeting)
  const driftBefore = await driftIn(connection, greetingIn)
  await keptAndTold('book', book, `${workspaceIn('book')}/.loom/relations.lock`, fileChange.changed)
  const driftAfter = await driftIn(connection, greetingIn)
  const greetingAlone = { ...book, looms: { 'corpus/greeting.loom': greeting } }
  await keptAndTold('book', greetingAlone, namesIn, fileChange.deleted)
  const deleted = await errorsIn(connection, greetingIn)
  await keptAndTold('book', book, namesIn, fileChange.created)
  const created = await errorsIn(connection, greetingIn)
  const namesRenamed = { ...book, looms: { ...book.looms, 'corpus/names.loom': renamed } }
  await keptAndTold('book', namesRenamed, namesIn, fileChange.changed)
  const changed = await errorsIn(connection, greetingIn)
  await connection.sendNotification('workspace/didChangeWorkspaceFolders', {
    event: { added: [folderOf('diagrams')], removed: [] },
  })
  await opened(connection, cellsIn, cells)
  const installedBefore = await boxFaultsOf(connection, cellsIn)
  const configuration = `${workspaceIn('diagrams')}/.loom/config.yaml`
  await keptAndTold('diagrams', diagrams, configuration, fileChange.changed)
  const installedAfter = await boxFaultsOf(connection, cellsIn)
  await server.close()
  return {
    drift: { before: driftBefore, after: driftAfter },
    deleted,
    created,
    changed,
    installed: { before: installedBefore, after: installedAfter },
  }
}

export const scenario = async (serve: Served, mermaid: string): Promise<Report> => {
  const asked = serve('asked', heldIn({ book }), {})
  await greeted(asked.connection, [folderOf('book')])
  const answers = await answersOf(asked.connection, greetingIn)
  const links = await linksIn(asked.connection, greetingIn)
  await asked.close()
  const carried = await boxFaultsIn(serve, 'carried', { mermaid: { '01-mermaid.loom': mermaid } })
  const bare = await boxFaultsIn(serve, 'bare', {})
  const edited = serve('edited', heldIn({ book }), {})
  const unedited = serve('unedited', heldIn({ book }), {})
  await greeted(edited.connection, [folderOf('book')])
  await greeted(unedited.connection, [folderOf('book')])
  await opened(edited.connection, greetingIn, greeting)
  await opened(unedited.connection, greetingIn, greeting)
  await opened(edited.connection, namesIn, names)
  await edited.connection.sendNotification('textDocument/didChange', {
    textDocument: { uri: namesIn, version: 2 },
    contentChanges: [{ text: renamed }],
  })
  const editedErrors = await errorsIn(edited.connection, greetingIn)
  const before = await standingOf(unedited.connection)
  await edited.close()
  const after = await standingOf(unedited.connection)
  await unedited.close()
  const stored = await storedBy(serve, mermaid)
  return {
    answers,
    links,
    boxFaults: { carried, bare },
    apart: { edited: editedErrors, before, after },
    stored,
  }
}
