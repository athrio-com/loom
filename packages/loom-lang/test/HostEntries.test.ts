import { describe, expect, it as it_ } from 'bun:test'
import { effectify } from '@athrio/effect-test'
import {
  Array,
  Deferred,
  Effect,
  Exit,
  Layer,
  Option,
  Order,
  Ref,
  Schedule,
  Scheduler,
  Scope,
  Stream,
} from 'effect'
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
import type { WorkspaceClientCapabilities } from 'vscode-languageserver/browser'
import { MessageType } from 'vscode-languageserver/node'
import { loadedInPage, reachedIn } from './browser/bundle'
import {
  bundledForPage,
  declarationsOf,
  entriesShipped,
  pageEntryBuilt,
  shippedName,
} from '../src/EntryBuild'
import {
  InMemorySource,
  type Location,
  PageKit,
  serveOverPort,
  TropeShelf,
  type WorkspaceData,
} from '../src/HostPage'
import { servedBy } from './page-host/HostedServers'
import {
  answersFrom,
  heardFrom,
  type LogLine,
  lspCommand,
  machineAnswers,
  stdioHostCommand,
} from './page-host/machine'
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

const hostProject = (
  files: Readonly<Record<string, string>>,
  dist: ReadonlyArray<readonly [string, string]>,
): string => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'loom-host-types-')))
  const shipped = join(folder, 'node_modules', '@athrio', 'loom')
  mkdirSync(join(shipped, 'dist'), { recursive: true })
  writeFileSync(
    join(shipped, 'package.json'),
    readFileSync(join(root, 'packages', 'loom', 'package.json'), 'utf8'),
  )
  dist.forEach(([name, text]) => writeFileSync(join(shipped, 'dist', name), text))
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
      Effect.sync(() => hostProject(hosts, declared)),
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

const hostCode = Effect.runSync(
  Effect.cached(
    bundledForPage([join(import.meta.dir, 'page-host', 'host.ts')], false, []).pipe(
      Effect.flatMap((built) => Effect.promise(() => codeOf(built))),
    ),
  ),
)

const hostWritten = hostCode.pipe(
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

const holdsNothing = (answer: unknown): boolean =>
  answer === null ||
  (Array.isArray(answer) && answer.length === 0) ||
  (typeof answer === 'object' && 'items' in answer && holdsNothing(answer.items))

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
              .filter(([, answer]) => holdsNothing(answer))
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

const browserGlobals = (scope: MessagePort): Readonly<Record<string, unknown>> => ({
  addEventListener: scope.addEventListener.bind(scope),
  removeEventListener: scope.removeEventListener.bind(scope),
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  structuredClone,
  performance,
  crypto,
  URL,
  URLSearchParams,
  Event,
  EventTarget,
  MessageChannel,
  MessageEvent,
  MessagePort,
  AbortController,
  AbortSignal,
  atob,
  btoa,
})

const inBrowserGlobals = Effect.runSync(
  Effect.cached(
    Effect.acquireUseRelease(
      Effect.sync(() => new MessageChannel()),
      (channel) =>
        hostCode.pipe(
          Effect.tap(() => Effect.sync(() => channel.port2.start())),
          Effect.flatMap((code) => loadedInPage(code, browserGlobals(channel.port2))),
          Effect.andThen(Effect.promise(() => scenario(servedBy(channel.port1, address), mermaid))),
        ),
      (channel) =>
        Effect.sync(() => {
          channel.port1.close()
          channel.port2.close()
        }),
    ),
  ),
)

describe('the reference page host where only the globals of a browser exist', () => {
  it.effect(
    'gives the report the Bun Worker gives',
    () =>
      Effect.all([inBrowserGlobals, reported]).pipe(
        Effect.map(([there, inTheWorker]) => expect(there).toEqual(inTheWorker)),
      ),
    60_000,
  )
})

describe('storage behind a server', () => {
  it.effect(
    'reaches it as relations read again',
    () =>
      reported.pipe(
        Effect.map(({ stored }) => {
          expect(stored.drift.before).toHaveLength(1)
          expect(stored.drift.after).toEqual([])
        }),
      ),
    60_000,
  )

  it.effect(
    'reaches it as a chapter deleted, created and changed',
    () =>
      reported.pipe(
        Effect.map(({ stored }) => {
          expect(stored.deleted).not.toEqual([])
          expect(stored.created).toEqual([])
          expect(stored.changed).not.toEqual([])
        }),
      ),
    60_000,
  )

  it.effect(
    'reaches it as a configuration a workspace the editor added opens with',
    () =>
      reported.pipe(
        Effect.map(({ stored }) => {
          expect(stored.installed.before).toHaveLength(1)
          expect(stored.installed.after).toEqual([])
        }),
      ),
    60_000,
  )
})

const machineRunner = lines(
  "import { Effect } from 'effect'",
  "import { MachineKit, serveOverStdio } from '@athrio/loom/host'",
  '',
  'Effect.runFork(',
  '  serveOverStdio.pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.provide(MachineKit)),',
  ')',
)

const shippedAnswers = Effect.runSync(
  Effect.cached(
    Effect.acquireUseRelease(
      entriesShipped.pipe(
        Effect.flatMap((files) =>
          Effect.forEach(files, (file) =>
            Effect.promise(() => new Response(file.contents).text()).pipe(
              Effect.map((text) => [file.name, text] as const),
            ),
          ),
        ),
        Effect.map((dist) => hostProject({ 'serve.mjs': machineRunner }, dist)),
      ),
      (folder) => Effect.promise(() => answersFrom(['node', join(folder, 'serve.mjs')])),
      (folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true })),
    ),
  ),
)

describe("the machine's entry as the package ships it", () => {
  it.effect(
    'answers under Node what the server from source answers',
    () =>
      Effect.all([shippedAnswers, machine]).pipe(
        Effect.map(([shipped, fromSource]) => expect(shipped).toEqual(fromSource)),
      ),
    60_000,
  )
})

const warned: LogLine = {
  type: MessageType.Warning,
  message:
    'The language ruby is activated, and @athrio/loom-service-ruby is not installed. Run `loom update ruby` to install it.',
}

const hostSaid: LogLine = { type: MessageType.Log, message: 'The host has started its server' }

describe('a server on a machine', () => {
  it.effect(
    'writes nothing but messages to a host that serves standard input and output',
    () =>
      heardFrom(stdioHostCommand, [warned, hostSaid]).pipe(
        Effect.map(({ parsed, logs }) => {
          expect(parsed).toBe(true)
          expect(logs).toContainEqual(warned)
          expect(logs).toContainEqual(hostSaid)
        }),
        Effect.scoped,
      ),
    60_000,
  )

  it.effect(
    'writes nothing but messages over the standard output its command line names',
    () =>
      heardFrom(lspCommand, [warned]).pipe(
        Effect.map(({ parsed, logs }) => {
          expect(parsed).toBe(true)
          expect(logs).toContainEqual(warned)
        }),
        Effect.scoped,
      ),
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
  readonly answered: Ref.Ref<ReadonlyArray<string>>
}

const servedHere = (
  declared: WorkspaceClientCapabilities = {},
): Effect.Effect<HeldHere, never, Scope.Scope> =>
  Effect.gen(function* () {
    const channel = yield* Effect.sync(() => new MessageChannel())
    const scope = yield* Scope.make()
    const held = yield* Ref.make<ReadonlyMap<Location, WorkspaceData>>(
      new Map(Object.entries(heldIn({ book }))),
    )
    yield* Layer.build(
      Layer.mergeAll(PageKit, InMemorySource(address, held), TropeShelf.none),
    ).pipe(
      Effect.flatMap((hosted) => serveOverPort(channel.port2).pipe(Effect.provideContext(hosted))),
      Scope.provide(scope),
    )
    const answered = yield* Ref.make<ReadonlyArray<string>>([])
    yield* Stream.fromEventListener<MessageEvent<{ readonly id?: unknown }>>(
      channel.port1,
      'message',
    ).pipe(
      Stream.map((event) => event.data.id),
      Stream.filter((id): id is string => typeof id === 'string'),
      Stream.runForEach((id) => Ref.update(answered, (ids) => [...ids, id])),
      Effect.forkScoped,
    )
    const connection = yield* Effect.sync(() =>
      createMessageConnection(
        new BrowserMessageReader(channel.port1),
        new BrowserMessageWriter(channel.port1),
      ),
    )
    yield* Effect.promise(() => greeted(connection, [folderOf('book')], declared))
    return { port: channel.port2, scope, connection, answered }
  })

const delivered = (port: MessagePort, message: unknown): boolean =>
  port.dispatchEvent(new MessageEvent('message', { data: message }))

const answeredAll = (answered: Ref.Ref<ReadonlyArray<string>>, count: number): Effect.Effect<void> =>
  Ref.get(answered).pipe(
    Effect.repeat({ until: (ids) => ids.length >= count, schedule: Schedule.spaced('50 millis') }),
    Effect.timeoutOption('20 seconds'),
    Effect.asVoid,
  )

const rejectionsHeard: Effect.Effect<Ref.Ref<ReadonlyArray<unknown>>, never, Scope.Scope> =
  Ref.make<ReadonlyArray<unknown>>([]).pipe(
    Effect.tap((rejected) => {
      const heard = (reason: unknown): void =>
        Effect.runSync(Ref.update(rejected, (all) => [...all, reason]))
      return Effect.acquireRelease(
        Effect.sync(() => process.on('unhandledRejection', heard)),
        () => Effect.sync(() => process.off('unhandledRejection', heard)),
      )
    }),
  )

const refreshing: WorkspaceClientCapabilities = {
  semanticTokens: { refreshSupport: true },
  inlayHint: { refreshSupport: true },
}

describe('a closed server', () => {
  it.effect(
    'handles no message it had read but not yet handled',
    () =>
      Effect.gen(function* () {
        const closing = yield* servedHere()
        const staying = yield* servedHere()
        const queued = Array.range(1, 20).map((n) => ({
          jsonrpc: '2.0',
          id: `queued-${n}`,
          method: 'loom/contents',
        }))
        yield* Effect.sync(() =>
          queued.forEach((message) => {
            delivered(closing.port, message)
            delivered(staying.port, message)
          }),
        ).pipe(
          Effect.andThen(Scope.close(closing.scope, Exit.void)),
          Effect.provideService(Scheduler.PreventSchedulerYield, true),
        )
        yield* answeredAll(staying.answered, queued.length)
        yield* Scope.close(staying.scope, Exit.void)
        expect(yield* Ref.get(staying.answered)).toHaveLength(queued.length)
        expect(yield* Ref.get(closing.answered)).toEqual([])
      }).pipe(Effect.scoped),
    30_000,
  )

  it.effect(
    'leaves nothing to reject once it has closed',
    () =>
      Effect.gen(function* () {
        const rejected = yield* rejectionsHeard
        const closing = yield* servedHere()
        const greeting = locationIn('book', 'corpus/greeting.loom')
        yield* Effect.promise(() =>
          opened(closing.connection, greeting, book.looms['corpus/greeting.loom']),
        )
        yield* Effect.promise(() => closing.connection.sendRequest('loom/contents'))
        yield* Scope.close(closing.scope, Exit.void)
        yield* Effect.sleep('500 millis')
        expect(yield* Ref.get(rejected)).toEqual([])
      }).pipe(Effect.scoped),
    30_000,
  )

  it.effect(
    'leaves nothing to reject when Volar asks for a refresh after it has closed',
    () =>
      Effect.gen(function* () {
        const rejected = yield* rejectionsHeard
        const closing = yield* servedHere(refreshing)
        yield* Effect.promise(() =>
          closing.connection.sendNotification('workspace/didChangeConfiguration', { settings: {} }),
        )
        yield* Effect.promise(() => closing.connection.sendRequest('loom/contents'))
        yield* Scope.close(closing.scope, Exit.void)
        yield* Effect.sleep('500 millis')
        expect(yield* Ref.get(rejected)).toEqual([])
      }).pipe(Effect.scoped),
    30_000,
  )

  it.effect(
    'leaves nothing to reject when a refresh still waits for its answer',
    () =>
      Effect.gen(function* () {
        const rejected = yield* rejectionsHeard
        const closing = yield* servedHere(refreshing)
        const asked = yield* Deferred.make<void>()
        yield* Effect.sync(() =>
          closing.connection.onRequest('workspace/semanticTokens/refresh', () => {
            Deferred.doneUnsafe(asked, Exit.void)
            return new Promise<null>(() => undefined)
          }),
        )
        yield* Effect.promise(() =>
          closing.connection.sendNotification('workspace/didChangeConfiguration', { settings: {} }),
        )
        yield* Deferred.await(asked)
        yield* Scope.close(closing.scope, Exit.void)
        yield* Effect.sleep('500 millis')
        expect(yield* Ref.get(rejected)).toEqual([])
      }).pipe(Effect.scoped),
    30_000,
  )
})
