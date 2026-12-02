import { Console, Effect } from 'effect'
import { NodeRuntime } from '@effect/platform-node'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inWords } from '@athrio/loom-lang/ast/LoomFailure'
import { NotWritten } from '@athrio/loom-lang/LoomTangler'
import { workerBuilt } from '@athrio/loom-lang/WorkerBuild'

const dist = join(dirname(fileURLToPath(import.meta.url)), 'dist')

const written = (output: Bun.BuildArtifact): Effect.Effect<string, NotWritten> => {
  const path = join(dist, output.path)
  return Effect.tryPromise({
    try: () => Bun.write(path, output),
    catch: (cause) => new NotWritten({ path, cause }),
  }).pipe(Effect.as(path))
}

NodeRuntime.runMain(
  workerBuilt(true).pipe(
    Effect.flatMap((built) => Effect.forEach(built.outputs, written)),
    Effect.flatMap((paths) => Console.log(`build-worker: wrote ${paths.join(', ')}`)),
    Effect.mapError(inWords),
  ),
)
