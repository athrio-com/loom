import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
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

export const machineAnswers = (): Promise<Answers> =>
  answersFrom([process.execPath, serverEntry, '--stdio'])
