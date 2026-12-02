import { describe, expect, it } from 'bun:test'
import { Effect, Option } from 'effect'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createMessageConnection,
  type MessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from 'vscode-jsonrpc/node'
import { BrowserMessageReader, BrowserMessageWriter } from 'vscode-jsonrpc/browser'
import { loadedInPage, reachedIn } from './browser/bundle'
import { type StorageStub, storageStub } from './storageStub'
import { bundledForPage, workerBuilt } from '../src/WorkerBuild'
import type { PortReply, PortRequest } from '../src/WorkspaceSource'

const root = resolve(import.meta.dir, '../../..')

const codeOf = (built: Bun.BuildOutput): Promise<string> =>
  Promise.all(built.outputs.map((output) => output.text())).then((texts) => texts.join('\n'))

const built = await Effect.runPromise(workerBuilt(false))

describe('a worker that leans on nothing of Node', () => {
  it('imports no module built into Node or into Bun', () => {
    const reached = Option.match(Option.fromNullishOr(built.metafile), {
      onNone: () => ['no account'],
      onSome: (account) => reachedIn(account, root),
    })
    expect(reached).toEqual([])
  })

  it('still names a module of Node that a page imports', async () => {
    const leaning = await Effect.runPromise(
      bundledForPage([join(import.meta.dir, 'browser', 'leans-on-node.ts')], false),
    )
    const reached = Option.match(Option.fromNullishOr(leaning.metafile), {
      onNone: () => [],
      onSome: (account) => reachedIn(account, root),
    })
    expect(reached).toEqual([
      { module: 'fs', from: 'packages/loom-lang/test/browser/leans-on-node.ts' },
    ])
  })
})

const key = 'a-key-the-page-holds'

const browserGlobals = {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  MessagePort,
  Response,
  Headers,
  URL,
  crypto,
  console,
  AbortController,
  AbortSignal,
  performance,
}

type Started = { readonly connection: MessageConnection; readonly close: () => void }

const answerOf = async (stub: StorageStub, address: string): Promise<Omit<PortReply, 'id'>> => {
  if (!address.startsWith(`${stub.storage}/`)) return { status: 404, text: '' }
  const answer = await fetch(address, { headers: { authorization: `Bearer ${key}` } })
  return { status: answer.status, text: await answer.text() }
}

const inPage = async (
  stub: StorageStub,
  tropes: Readonly<Record<string, Readonly<Record<string, string>>>>,
  before: ReadonlyArray<unknown> = [],
): Promise<Started> => {
  const scope = new EventTarget()
  await Effect.runPromise(
    loadedInPage(await codeOf(built), {
      ...browserGlobals,
      addEventListener: scope.addEventListener.bind(scope),
      removeEventListener: scope.removeEventListener.bind(scope),
    }),
  )
  const post = (data: unknown): boolean =>
    scope.dispatchEvent(new MessageEvent('message', { data }))
  const language = new MessageChannel()
  const storage = new MessageChannel()
  storage.port1.onmessage = async (event) => {
    const { id, address } = event.data as PortRequest
    storage.port1.postMessage({ id, ...(await answerOf(stub, address)) } satisfies PortReply)
  }
  before.forEach(post)
  post({ language: language.port2, storage: storage.port2, address: stub.storage, tropes })
  const connection = createMessageConnection(
    new BrowserMessageReader(language.port1),
    new BrowserMessageWriter(language.port1),
  )
  return {
    connection,
    close: () => {
      connection.dispose()
      language.port1.close()
      storage.port1.close()
    },
  }
}

const serverEntry = fileURLToPath(new URL('../src/index.ts', import.meta.url))

const onMachine = (stub: StorageStub): Started => {
  const child = spawn(process.execPath, [serverEntry, '--stdio'], {
    env: { ...process.env, LOOM_STORAGE_URL: stub.storage, LOOM_STORAGE_KEY: key },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const connection = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  )
  return {
    connection,
    close: () => {
      connection.dispose()
      child.kill()
    },
  }
}

const greeted = async (
  { connection }: Started,
  stub: StorageStub,
  workspaces: ReadonlyArray<string>,
): Promise<void> => {
  connection.onRequest(() => null)
  connection.listen()
  await connection.sendRequest('initialize', {
    processId: null,
    rootUri: null,
    workspaceFolders: workspaces.map((name) => ({ uri: stub.addressOf(name), name })),
    capabilities: { workspace: { workspaceFolders: true } },
  })
  await connection.sendNotification('initialized', {})
}

const lines = (...rows: ReadonlyArray<string>): string => `${rows.join('\n')}\n`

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

const answersOf = async ({ connection }: Started, stub: StorageStub) => {
  const uri = stub.locationOf('book', 'corpus/greeting.loom')
  const at = { textDocument: { uri }, position: { line: 16, character: 5 } }
  await connection.sendNotification('textDocument/didOpen', {
    textDocument: { uri, languageId: 'loom', version: 1, text: greeting },
  })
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

describe('a worker where nothing of Node exists', () => {
  it('answers what the server on a machine answers', async () => {
    const stub = storageStub(key, [
      {
        name: 'book',
        manifest: { corpus: 'corpus' },
        looms: [
          ['corpus/greeting.loom', greeting],
          ['corpus/names.loom', names],
        ],
      },
    ])
    const page = await inPage(stub, {})
    const machine = onMachine(stub)
    try {
      await greeted(page, stub, ['book'])
      await greeted(machine, stub, ['book'])
      const inThePage = await answersOf(page, stub)
      const onTheMachine = await answersOf(machine, stub)
      expect(JSON.stringify(inThePage.problems)).toContain('serves `typescript`')
      expect(
        Object.entries(inThePage)
          .filter(([, answer]) => answer === null || (Array.isArray(answer) && answer.length === 0))
          .map(([question]) => question),
      ).toEqual([])
      expect(inThePage).toEqual(onTheMachine)
    } finally {
      page.close()
      machine.close()
      stub.stop()
    }
  }, 30_000)

  it("runs the prose language's Markdown service", async () => {
    const stub = storageStub(key, [
      { name: 'book', manifest: { corpus: 'corpus' }, looms: [['corpus/greeting.loom', greeting]] },
    ])
    const page = await inPage(stub, {})
    try {
      await greeted(page, stub, ['book'])
      const uri = stub.locationOf('book', 'corpus/greeting.loom')
      await page.connection.sendNotification('textDocument/didOpen', {
        textDocument: { uri, languageId: 'loom', version: 1, text: greeting },
      })
      const links = await page.connection.sendRequest<ReadonlyArray<{ readonly target?: string }>>(
        'textDocument/documentLink',
        { textDocument: { uri } },
      )
      expect(links.map(({ target }) => target)).toContain('https://loomframework.com/')
    } finally {
      page.close()
      stub.stop()
    }
  }, 30_000)
})

describe('a start that comes hard on another message', () => {
  it('starts the server all the same', async () => {
    const stub = storageStub(key, [
      { name: 'book', manifest: { corpus: 'corpus' }, looms: [['corpus/names.loom', names]] },
    ])
    const page = await inPage(stub, {}, ['a message that is no start'])
    try {
      await greeted(page, stub, ['book'])
      expect(await page.connection.sendRequest('loom/contents')).not.toEqual([])
    } finally {
      page.close()
      stub.stop()
    }
  }, 10_000)
})

const mermaid = readFileSync(join(root, 'corpus', '14-mermaid-diagrams', '01-mermaid.loom'), 'utf8')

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

const boxFaultsIn = async (tropes: Readonly<Record<string, Readonly<Record<string, string>>>>) => {
  const stub = storageStub(key, [
    {
      name: 'diagrams',
      manifest: { corpus: 'corpus', tropes: { mermaid: {} } },
      looms: [['corpus/cells.loom', cells]],
    },
  ])
  const page = await inPage(stub, tropes)
  try {
    await greeted(page, stub, ['diagrams'])
    const uri = stub.locationOf('diagrams', 'corpus/cells.loom')
    await page.connection.sendNotification('textDocument/didOpen', {
      textDocument: { uri, languageId: 'loom', version: 1, text: cells },
    })
    const { items } = await page.connection.sendRequest<{
      readonly items: ReadonlyArray<{ readonly message: string }>
    }>('textDocument/diagnostic', { textDocument: { uri } })
    return items
      .map(({ message }) => message)
      .filter((message) => message.startsWith('A box takes no'))
  } finally {
    page.close()
    stub.stop()
  }
}

describe('the tropes a page carries', () => {
  it('lets a box of a carried kind stand', async () => {
    expect(await boxFaultsIn({ mermaid: { '01-mermaid.loom': mermaid } })).toEqual([])
  }, 30_000)

  it('judges a box of a trope the page does not carry', async () => {
    expect(await boxFaultsIn({})).toHaveLength(1)
  }, 30_000)
})

describe('the worker a page loads', () => {
  it('weighs what a page can wait for', async () => {
    const minified = await Effect.runPromise(workerBuilt(true))
    const weight = Bun.gzipSync(Buffer.from(await codeOf(minified))).length
    console.log(`size: the worker a page runs loads ${(weight / 1000).toFixed(1)} kB, compressed`)
    expect(weight).toBeLessThan(500_000)
  }, 30_000)
})
