import { Array, Effect, Option, Ref, Schedule, Schema, type Scope } from 'effect'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Transform } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
} from 'vscode-jsonrpc/node'
import { stringify } from 'yaml'
import { address, type Answers, answersOf, book, greeted, type Kept } from './scenario'

const serverEntry = fileURLToPath(new URL('../../src/index.ts', import.meta.url))

const keptOnDisk = (folder: string, workspace: string, kept: Kept): void => {
  const root = join(folder, workspace)
  mkdirSync(join(root, '.loom'), { recursive: true })
  writeFileSync(join(root, '.loom', 'config.yaml'), stringify(kept.manifest))
  Object.entries(kept.looms).forEach(([path, text]) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  })
}

const twiceEncoded = (text: string): string => encodeURIComponent(encodeURIComponent(text))

const keptInMemory = (answers: Answers, folder: string): Answers =>
  JSON.parse(
    JSON.stringify(answers)
      .replaceAll(twiceEncoded(pathToFileURL(folder).href), twiceEncoded(address))
      .replaceAll(pathToFileURL(folder).href, address)
      .replaceAll(folder, address),
  )

export const answersFrom = async (
  command: readonly [string, ...ReadonlyArray<string>],
): Promise<Answers> => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'loom-machine-')))
  keptOnDisk(folder, 'book', book)
  const [program, ...args] = command
  const child = spawn(program, args, { cwd: folder, stdio: ['pipe', 'pipe', 'inherit'] })
  const connection = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  )
  try {
    await greeted(connection, [{ uri: pathToFileURL(join(folder, 'book')).href, name: 'book' }])
    const greetingFile = pathToFileURL(join(folder, 'book', 'corpus', 'greeting.loom')).href
    return keptInMemory(await answersOf(connection, greetingFile), folder)
  } finally {
    connection.dispose()
    child.kill()
    rmSync(folder, { recursive: true, force: true })
  }
}

export const lspCommand: readonly [string, ...ReadonlyArray<string>] = [
  process.execPath,
  serverEntry,
  '--stdio',
]

export const machineAnswers = (): Promise<Answers> => answersFrom(lspCommand)

const machineHost = fileURLToPath(new URL('./machine-host.ts', import.meta.url))

export const stdioHostCommand: readonly [string, ...ReadonlyArray<string>] = [
  process.execPath,
  machineHost,
]

const rubyBook: Kept = { ...book, manifest: { corpus: 'corpus', languages: { ruby: {} } } }

const recordedInto = (stream: Ref.Ref<Buffer>): Transform =>
  new Transform({
    transform: (chunk: Buffer, _encoding, passed) => {
      Effect.runSync(Ref.update(stream, (bytes) => Buffer.concat([bytes, chunk])))
      passed(null, chunk)
    },
  })

const header = /^Content-Length: (\d+)\r\n\r\n/

const arriving = (text: string): boolean =>
  'Content-Length: '.startsWith(text) || /^Content-Length: \d+(\r(\n\r?)?)?$/.test(text)

const messageIn = Option.liftThrowable((body: string): unknown => JSON.parse(body))

export const framesIn = (stream: Buffer): Option.Option<ReadonlyArray<unknown>> =>
  Option.match(Option.fromNullishOr(header.exec(stream.toString('latin1'))), {
    onNone: () => (arriving(stream.toString('latin1')) ? Option.some([]) : Option.none()),
    onSome: ([head, length]) => framedFrom(stream, head.length, head.length + Number(length)),
  })

const framedFrom = (
  stream: Buffer,
  start: number,
  end: number,
): Option.Option<ReadonlyArray<unknown>> =>
  stream.length < end
    ? Option.some([])
    : Option.flatMap(messageIn(stream.subarray(start, end).toString()), (message) =>
        Option.map(framesIn(stream.subarray(end)), (rest) => [message, ...rest]),
      )

const LogLineSchema = Schema.Struct({ type: Schema.Number, message: Schema.String })

export type LogLine = typeof LogLineSchema.Type

const logMessageOf = Schema.decodeUnknownOption(
  Schema.Struct({ method: Schema.Literal('window/logMessage'), params: LogLineSchema }),
)

const logsIn = (messages: ReadonlyArray<unknown>): ReadonlyArray<LogLine> =>
  Array.getSomes(messages.map((message) => logMessageOf(message))).map(({ params }) => params)

const heardAll =
  (wanted: ReadonlyArray<LogLine>) =>
  (logs: ReadonlyArray<LogLine>): boolean =>
    wanted.every((line) =>
      logs.some((log) => log.type === line.type && log.message === line.message),
    )

const logsSoFar = (stream: Ref.Ref<Buffer>): Effect.Effect<ReadonlyArray<LogLine>> =>
  Ref.get(stream).pipe(
    Effect.map((bytes) => Option.match(framesIn(bytes), { onNone: () => [], onSome: logsIn })),
  )

const logsHeard = (
  stream: Ref.Ref<Buffer>,
  wanted: ReadonlyArray<LogLine>,
): Effect.Effect<ReadonlyArray<LogLine>> =>
  logsSoFar(stream).pipe(
    Effect.repeat({ until: heardAll(wanted), schedule: Schedule.spaced('50 millis') }),
    Effect.timeoutOption('15 seconds'),
    Effect.andThen(logsSoFar(stream)),
  )

export interface Heard {
  readonly parsed: boolean
  readonly logs: ReadonlyArray<LogLine>
}

export const heardFrom = (
  command: readonly [string, ...ReadonlyArray<string>],
  wanted: ReadonlyArray<LogLine>,
): Effect.Effect<Heard, never, Scope.Scope> =>
  Effect.gen(function* () {
    const folder = yield* Effect.acquireRelease(
      Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'loom-machine-')))),
      (folder) => Effect.sync(() => rmSync(folder, { recursive: true, force: true })),
    )
    yield* Effect.sync(() => keptOnDisk(folder, 'book', rubyBook))
    const [program, ...args] = command
    const child = yield* Effect.acquireRelease(
      Effect.sync(() => spawn(program, args, { cwd: folder, stdio: ['pipe', 'pipe', 'inherit'] })),
      (child) => Effect.sync(() => child.kill()),
    )
    const stream = yield* Ref.make<Buffer>(Buffer.alloc(0))
    const connection = yield* Effect.acquireRelease(
      Effect.sync(() =>
        createMessageConnection(
          new StreamMessageReader(child.stdout.pipe(recordedInto(stream))),
          new StreamMessageWriter(child.stdin),
        ),
      ),
      (connection) => Effect.sync(() => connection.dispose()),
    )
    yield* Effect.promise(() =>
      greeted(connection, [{ uri: pathToFileURL(join(folder, 'book')).href, name: 'book' }]),
    ).pipe(Effect.timeoutOption('15 seconds'))
    const logs = yield* logsHeard(stream, wanted)
    return { parsed: Option.isSome(framesIn(yield* Ref.get(stream))), logs }
  })
