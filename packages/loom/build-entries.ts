import { Console, Effect } from 'effect'
import { NodeRuntime } from '@effect/platform-node'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inWords } from '@athrio/loom-lang/ast/LoomFailure'
import { NotWritten } from '@athrio/loom-lang/LoomTangler'
import { entriesShipped, type ShippedFile } from '@athrio/loom-lang/EntryBuild'

const dist = join(dirname(fileURLToPath(import.meta.url)), 'dist')

const written = (file: ShippedFile): Effect.Effect<string, NotWritten> => {
  const path = join(dist, file.name)
  return Effect.tryPromise({
    try: () => Bun.write(path, file.contents),
    catch: (cause) => new NotWritten({ path, cause }),
  }).pipe(Effect.as(path))
}

NodeRuntime.runMain(
  entriesShipped.pipe(
    Effect.flatMap((files) => Effect.forEach(files, written)),
    Effect.flatMap((paths) => Console.log(`build-entries: wrote ${paths.join(', ')}`)),
    Effect.mapError(inWords),
  ),
)
