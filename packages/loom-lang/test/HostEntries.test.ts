import { describe, expect, it as it_ } from 'bun:test'
import { effectify } from '@athrio/effect-test'
import { Array, Effect, Exit, Layer, Option, Order, Ref, Scope } from 'effect'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import {
  BrowserMessageReader,
  BrowserMessageWriter,
  createMessageConnection,
  type MessageConnection,
} from 'vscode-jsonrpc/browser'
import { reachedIn } from './browser/bundle'
import { bundledForPage, declarationsOf, pageEntryBuilt, shippedName } from '../src/EntryBuild'
import {
  InMemorySource,
  type Location,
  PageKit,
  serveOverPort,
  TropeShelf,
  type WorkspaceData,
} from '../src/HostPage'
import { servedBy } from './page-host/HostedServers'
import { machineAnswers } from './page-host/machine'
import {
  address,
  book,
  folderOf,
  greeted,
  heldIn,
  lines,
  locationIn,
  opened,
  scenario,
} from './page-host/scenario'

const it = effectify(it_)

const root = resolve(import.meta.dir, '../../..')

const pageBuilt = await Effect.runPromise(pageEntryBuilt(false))

const codeOf = (built: Bun.BuildOutput): Promise<string> =>
  Promise.all(built.outputs.map((output) => output.text())).then((texts) => texts.join('\n'))

const accountOf = (built: Bun.BuildOutput): Option.Option<Bun.BuildMetafile> =>
  Option.fromNullishOr(built.metafile)

describe("the page's entry", () => {
  it('imports no module built into Node or into Bun', () => {
    const reached = Option.match(accountOf(pageBuilt), {
      onNone: () => [{ module: 'no account', from: '' }],
      onSome: (account) => reachedIn(account, root),
    })
    expect(reached).toEqual([])
  })

  it('leaves Effect to the host', async () => {
    const inputs = Option.match(accountOf(pageBuilt), {
      onNone: () => [],
      onSome: (account) => Object.keys(account.inputs),
    })
    const imported = new Bun.Transpiler({ loader: 'js' })
      .scanImports(await codeOf(pageBuilt))
      .map(({ path }) => path)
    expect(inputs.filter((file) => file.includes('node_modules/effect/'))).toEqual([])
    expect(imported.filter((path) => path !== 'effect' && !path.startsWith('effect/'))).toEqual([])
    expect(imported).toContain('effect')
  })

  it.effect('still names a module of Node that a page imports', () =>
    bundledForPage([join(import.meta.dir, 'browser', 'leans-on-node.ts')], false, []).pipe(
      Effect.map((leaning) => {
        const reached = Option.match(accountOf(leaning), {
          onNone: () => [],
          onSome: (account) => reachedIn(account, root),
        })
        expect(reached).toEqual([
          { module: 'fs', from: 'packages/loom-lang/test/browser/leans-on-node.ts' },
        ])
      }),
    ),
  )
})

describe('the page a host serves', () => {
  it.effect(
    'weighs what a page can wait for',
    () =>
      bundledForPage([join(import.meta.dir, 'page-host', 'host.ts')], true, []).pipe(
        Effect.flatMap((built) => Effect.promise(() => codeOf(built))),
        Effect.map((code) => {
          const weight = Bun.gzipSync(Buffer.from(code)).length
          console.log(
            `size: the reference page host, Effect and all, loads ${(weight / 1000).toFixed(1)} kB, compressed`,
          )
          expect(weight).toBeLessThan(500_000)
        }),
      ),
    30_000,
  )
})

const declared = await Effect.runPromise(
  Effect.forEach(['HostContract', 'Host', 'HostPage'], (module) =>
    declarationsOf(module).pipe(
      Effect.map((text) => [`${shippedName(module)}.d.ts`, text] as const),
    ),
  ),
)

const effectPackage = dirname(createRequire(import.meta.url).resolve('effect/package.json'))

const hostProject = (files: Readonly<Record<string, string>>): string => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'loom-host-types-')))
  const shipped = join(folder, 'node_modules', '@athrio', 'loom')
  mkdirSync(join(shipped, 'dist'), { recursive: true })
  writeFileSync(
    join(shipped, 'package.json'),
    readFileSync(join(root, 'packages', 'loom', 'package.json'), 'utf8'),
  )
  declared.forEach(([name, text]) => writeFileSync(join(shipped, 'dist', name), text))
  symlinkSync(effectPackage, join(folder, 'node_modules', 'effect'), 'dir')
  Object.entries(files).forEach(([name, text]) => writeFileSync(join(folder, name), text))
  return folder
}

const faultsIn = (program: ts.Program, file: string): ReadonlyArray<string> =>
  ts
    .getPreEmitDiagnostics(program, program.getSourceFile(file))
    .map((fault) => ts.flattenDiagnosticMessageText(fault.messageText, ' '))

const inPage = lines(
  "import { Effect, Layer, Option } from 'effect'",
  'import {',
  '  HostSource,',
  '  type HostStorage,',
  '  type LocationRule,',
  '  PageKit,',
  '  ReadError,',
  '  serveOverPort,',
  '  TropeShelf,',
  "} from '@athrio/loom/host/page'",
  '',
  'const storage: HostStorage = {',
  '  open: (workspace) =>',
  "    Effect.succeed({ manifest: { corpus: 'corpus' }, looms: { [`${workspace}/a.loom`]: '# A' } }),",
  "  read: (loom) => Effect.fail(new ReadError({ path: loom, cause: 'kept nowhere' })),",
  '}',
  '',
  'const rule: LocationRule = {',
  "  workspaceOf: (location) => Option.some(location.split('/').slice(0, 2).join('/')),",
  '  locationOf: (address) => address,',
  '  addressOf: (loom) => loom,',
  '}',
  '',
  'export const served = (port: MessagePort): Effect.Effect<never> =>',
  '  serveOverPort(port).pipe(',
  '    Effect.andThen(Effect.never),',
  '    Effect.scoped,',
  '    Effect.provide(Layer.mergeAll(PageKit, HostSource(storage, rule), TropeShelf.none)),',
  '  )',
)

const onMachine = lines(
  "import { Effect } from 'effect'",
  "import { MachineKit, serveOverStdio } from '@athrio/loom/host'",
  '',
  'export const served: Effect.Effect<never> = serveOverStdio.pipe(',
  '  Effect.andThen(Effect.never),',
  '  Effect.scoped,',
  '  Effect.provide(MachineKit),',
  ')',
)

const forgetful = lines(
  "import { Effect, Layer } from 'effect'",
  "import { PageKit, serveOverPort, TropeShelf } from '@athrio/loom/host/page'",
  '',
  'export const served = (port: MessagePort): Effect.Effect<never> =>',
  '  serveOverPort(port).pipe(',
  '    Effect.andThen(Effect.never),',
  '    Effect.scoped,',
  '    Effect.provide(Layer.mergeAll(PageKit, TropeShelf.none)),',
  '  )',
)

const hosts: Readonly<Record<string, string>> = {
  'in-page.ts': inPage,
  'on-machine.ts': onMachine,
  'forgetful.ts': forgetful,
}

const hostFaults = Effect.runSync(
  Effect.cached(
    Effect.acquireUseRelease(
      Effect.sync(() => hostProject(hosts)),
      (folder) =>
        Effect.sync(() => {
          const program = ts.createProgram(
            Object.keys(hosts).map((file) => join(folder, file)),
            {
              strict: true,
              noEmit: true,
              skipLibCheck: true,
              target: ts.ScriptTarget.ES2022,
              module: ts.ModuleKind.Preserve,
              moduleResolution: ts.ModuleResolutionKind.Bundler,
              lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
              types: [],
            },
          )
          return Object.fromEntries(
            Object.keys(hosts).map((file) => [file, faultsIn(program, join(folder, file))]),
          )
        }),
      (folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true })),
    ),
  ),
)

describe("the entries' declarations", () => {
  it('import nothing but Effect and one another', () => {
    const specifiers = declared.flatMap(([, text]) =>
      [...text.matchAll(/from '([^']+)'/g)].map(([, specifier]) => specifier),
    )
    expect(Array.sort(Array.dedupe(specifiers), Order.String)).toEqual([
      './host-contract',
      'effect',
      'effect/Cause',
    ])
  })

  it.effect(
    "check a host's code in a page and on a machine",
    () =>
      hostFaults.pipe(
        Effect.map((faults) => {
          expect(faults['in-page.ts']).toEqual([])
          expect(faults['on-machine.ts']).toEqual([])
        }),
      ),
    30_000,
  )

  it.effect(
    'refuse a host that forgets a service',
    () =>
      hostFaults.pipe(
        Effect.map((faults) => {
          expect(faults['forgetful.ts']).toHaveLength(1)
          expect(faults['forgetful.ts']?.join(' ')).toContain('WorkspaceSource')
        }),
      ),
    30_000,
  )
})

const mermaid = readFileSync(join(root, 'corpus', '14-mermaid-diagrams', '01-mermaid.loom'), 'utf8')

const hostWritten = bundledForPage([join(import.meta.dir, 'page-host', 'host.ts')], false, []).pipe(
  Effect.flatMap((built) => Effect.promise(() => codeOf(built))),
  Effect.map((code) => {
    const file = join(mkdtempSync(join(tmpdir(), 'loom-page-host-')), 'host.js')
    writeFileSync(file, code)
    return file
  }),
)

const reported = Effect.runSync(
  Effect.cached(
    Effect.acquireUseRelease(
      hostWritten,
      (file) =>
        Effect.acquireUseRelease(
          Effect.sync(() => new Worker(file)),
          (worker) => Effect.promise(() => scenario(servedBy(worker, address), mermaid)),
          (worker) => Effect.sync(() => worker.terminate()),
        ),
      (file) => Effect.sync(() => rmSync(dirname(file), { recursive: true, force: true })),
    ),
  ),
)

const machine = Effect.runSync(Effect.cached(Effect.promise(machineAnswers)))

describe('the reference page host', () => {
  it.effect(
    'answers what the server on a machine answers',
    () =>
      Effect.all([reported, machine]).pipe(
        Effect.map(([report, onTheMachine]) => expect(report.answers).toEqual(onTheMachine)),
      ),
    60_000,
  )

  it.effect(
    'answers every question with something',
    () =>
      reported.pipe(
        Effect.map(({ answers }) =>
          expect(
            Object.entries(answers)
              .filter(([, answer]) => answer === null || (Array.isArray(answer) && answer.length === 0))
              .map(([question]) => question),
          ).toEqual([]),
        ),
      ),
    60_000,
  )

  it.effect(
    'warns that nothing checks the TypeScript',
    () =>
      reported.pipe(
        Effect.map(({ answers }) =>
          expect(JSON.stringify(answers.problems)).toContain('serves `typescript`'),
        ),
      ),
    60_000,
  )

  it.effect(
    "runs the prose language's Markdown service",
    () => reported.pipe(Effect.map(({ links }) => expect(links).toContain('https://loomframework.com/'))),
    60_000,
  )

  it.effect(
    'lets a box of a carried kind stand',
    () => reported.pipe(Effect.map(({ boxFaults }) => expect(boxFaults.carried).toEqual([]))),
    60_000,
  )

  it.effect(
    'judges a box of a trope the host does not carry',
    () => reported.pipe(Effect.map(({ boxFaults }) => expect(boxFaults.bare).toHaveLength(1))),
    60_000,
  )
})

describe('two servers in one worker', () => {
  it.effect(
    "never show one server's unsaved edit to the other",
    () =>
      reported.pipe(
        Effect.map(({ apart }) => {
          expect(apart.edited).not.toEqual([])
          expect(apart.before.errors).toEqual([])
        }),
      ),
    60_000,
  )

  it.effect(
    'leave one server whole when the other closes',
    () =>
      reported.pipe(
        Effect.map(({ apart }) => {
          expect(apart.before.books).not.toEqual([])
          expect(apart.after).toEqual(apart.before)
        }),
      ),
    60_000,
  )
})

interface HeldHere {
  readonly port: MessagePort
  readonly scope: Scope.Closeable
  readonly connection: MessageConnection
  readonly answered: string[]
}

const servedHere = async (): Promise<HeldHere> => {
  const channel = new MessageChannel()
  const scope = await Effect.runPromise(Scope.make())
  const held = await Effect.runPromise(
    Ref.make<ReadonlyMap<Location, WorkspaceData>>(new Map(Object.entries(heldIn({ book })))),
  )
  await Effect.runPromise(
    Layer.build(Layer.mergeAll(PageKit, InMemorySource(address, held), TropeShelf.none)).pipe(
      Effect.flatMap((hosted) => serveOverPort(channel.port2).pipe(Effect.provideContext(hosted))),
      Scope.provide(scope),
    ),
  )
  const answered: string[] = []
  channel.port1.addEventListener('message', (event) => {
    if (typeof event.data.id === 'string') answered.push(event.data.id)
  })
  const connection = createMessageConnection(
    new BrowserMessageReader(channel.port1),
    new BrowserMessageWriter(channel.port1),
  )
  await greeted(connection, [folderOf('book')])
  return { port: channel.port2, scope, connection, answered }
}

const delivered = (port: MessagePort, message: unknown): boolean =>
  port.dispatchEvent(new MessageEvent('message', { data: message }))

const answeredAll = (answered: ReadonlyArray<string>, count: number, wait = 20_000): Promise<void> =>
  answered.length >= count || wait <= 0
    ? Promise.resolve()
    : new Promise((resolve) => setTimeout(() => resolve(answeredAll(answered, count, wait - 50)), 50))

describe('a closed server', () => {
  it('handles no message it had read but not yet handled', async () => {
    const closing = await servedHere()
    const staying = await servedHere()
    const queued = Array.range(1, 20).map((n) => ({
      jsonrpc: '2.0',
      id: `queued-${n}`,
      method: 'loom/contents',
    }))
    await Effect.runPromise(
      Effect.sync(() =>
        queued.forEach((message) => {
          delivered(closing.port, message)
          delivered(staying.port, message)
        }),
      ).pipe(Effect.andThen(Scope.close(closing.scope, Exit.void))),
    )
    await answeredAll(staying.answered, queued.length)
    await Effect.runPromise(Scope.close(staying.scope, Exit.void))
    expect(staying.answered).toHaveLength(queued.length)
    expect(closing.answered).toEqual([])
  }, 30_000)

  it('leaves nothing to reject once it has closed', async () => {
    const rejected: unknown[] = []
    const heard = (reason: unknown): void => {
      rejected.push(reason)
    }
    process.on('unhandledRejection', heard)
    const closing = await servedHere()
    const greeting = locationIn('book', 'corpus/greeting.loom')
    await opened(closing.connection, greeting, book.looms['corpus/greeting.loom'])
    await closing.connection.sendRequest('loom/contents')
    await Effect.runPromise(Scope.close(closing.scope, Exit.void))
    await new Promise((resolve) => setTimeout(resolve, 500))
    process.off('unhandledRejection', heard)
    expect(rejected).toEqual([])
  }, 30_000)
})
