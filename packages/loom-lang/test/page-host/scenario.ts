import { Array, Option } from 'effect'
import type { MessageConnection } from 'vscode-jsonrpc/browser'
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

export const locationIn = (workspace: string, path: string): Location =>
  `${address}/${workspace}/${path}`

export const heldIn = (
  kept: Readonly<Record<string, Kept>>,
): Readonly<Record<Location, WorkspaceData>> =>
  Object.fromEntries(
    Object.entries(kept).map(([workspace, { manifest, looms }]) => [
      `${address}/${workspace}`,
      {
        manifest,
        looms: Object.fromEntries(
          Object.entries(looms).map(([path, text]) => [locationIn(workspace, path), text]),
        ),
      },
    ]),
  )

export interface Folder {
  readonly uri: string
  readonly name: string
}

export const folderOf = (workspace: string): Folder => ({
  uri: `${address}/${workspace}`,
  name: workspace,
})

export const greeted = async (
  connection: MessageConnection,
  folders: ReadonlyArray<Folder>,
): Promise<void> => {
  connection.onRequest(() => null)
  connection.listen()
  await connection.sendRequest('initialize', {
    processId: null,
    rootUri: null,
    workspaceFolders: folders,
    capabilities: { workspace: { workspaceFolders: true } },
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
      position: { line: 16, character: 3 },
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
}

const greetingIn = locationIn('book', 'corpus/greeting.loom')

const namesIn = locationIn('book', 'corpus/names.loom')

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
  const uri = locationIn('diagrams', 'corpus/cells.loom')
  await greeted(server.connection, [folderOf('diagrams')])
  await opened(server.connection, uri, cells)
  const problems = await problemsIn(server.connection, uri)
  await server.close()
  return problems
    .map(({ message }) => message)
    .filter((message) => message.startsWith('A box takes no'))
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
    contentChanges: [{ text: names.replace('## The name', '## Another name') }],
  })
  const editedErrors = await errorsIn(edited.connection, greetingIn)
  const before = await standingOf(unedited.connection)
  await edited.close()
  const after = await standingOf(unedited.connection)
  await unedited.close()
  return {
    answers,
    links,
    boxFaults: { carried, bare },
    apart: { edited: editedErrors, before, after },
  }
}
