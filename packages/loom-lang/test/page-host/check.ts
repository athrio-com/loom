import { BunRuntime } from '@effect/platform-bun'
import { Array, Console, Data, Deferred, Effect, Option, Schema } from 'effect'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundledForPage, type EntryNotBuilt } from '../../src/EntryBuild'
import { servedBy } from './HostedServers'
import { address, lines, type Report, scenario } from './scenario'

const here = import.meta.dir

const mermaid = readFileSync(
  join(here, '..', '..', '..', '..', 'corpus', '14-mermaid-diagrams', '01-mermaid.loom'),
  'utf8',
)

class ReportsDiffer extends Data.TaggedError('ReportsDiffer')<{
  readonly agent: string
  readonly parts: ReadonlyArray<string>
}> {}

interface Posted {
  readonly agent: string
  readonly parts: ReadonlyArray<string>
}

const bundleOf = (module: string): Effect.Effect<string, EntryNotBuilt> =>
  bundledForPage([join(here, module)], false, []).pipe(
    Effect.flatMap((built) =>
      Effect.promise(() => Promise.all(built.outputs.map((output) => output.text()))),
    ),
    Effect.map((texts) => texts.join('\n')),
  )

const PostedReport = Schema.Record(Schema.String, Schema.Unknown)

const differing = (theirs: Readonly<Record<string, unknown>>, ours: Report): ReadonlyArray<string> =>
  (['answers', 'links', 'boxFaults', 'apart'] as const).filter(
    (part) => !Bun.deepEquals(theirs[part], ours[part]),
  )

const verdictOf = ({ agent, parts }: Posted): string =>
  Array.match(parts, {
    onEmpty: () => `${agent} gives the report the Bun Worker gives.`,
    onNonEmpty: (differ) => `${agent} differs in: ${differ.join(', ')}.`,
  })

const page = lines(
  '<!doctype html>',
  '<meta charset="utf-8">',
  '<title>The reference page host</title>',
  '<body>The scenario is running.</body>',
  '<script type="module" src="/page.js"></script>',
)

const javaScript = { headers: { 'content-type': 'text/javascript' } }

const checking = Effect.gen(function* () {
  const host = yield* bundleOf('host.ts')
  const script = yield* bundleOf('page.ts')
  const ours = yield* Effect.acquireUseRelease(
    Effect.sync(() => {
      const file = join(mkdtempSync(join(tmpdir(), 'loom-page-host-')), 'host.js')
      writeFileSync(file, host)
      return new Worker(file)
    }),
    (worker) => Effect.promise(() => scenario(servedBy(worker, address), mermaid)),
    (worker) => Effect.sync(() => worker.terminate()),
  )
  const posted = yield* Deferred.make<Posted>()
  const answered = (posting: Posted): Response => {
    Deferred.doneUnsafe(posted, Effect.succeed(posting))
    return new Response(verdictOf(posting))
  }
  const agentOf = (request: Request): string =>
    Option.getOrElse(Option.fromNullishOr(request.headers.get('user-agent')), () => 'A browser')
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        routes: {
          '/': new Response(page, { headers: { 'content-type': 'text/html' } }),
          '/host.js': new Response(host, javaScript),
          '/page.js': new Response(script, javaScript),
          '/mermaid.loom': new Response(mermaid),
          '/report': {
            POST: (request) =>
              request.json().then((report) =>
                answered({
                  agent: agentOf(request),
                  parts: differing(Schema.decodeUnknownSync(PostedReport)(report), ours),
                }),
              ),
          },
          '/failure': {
            POST: (request) =>
              request
                .text()
                .then((failure) => answered({ agent: agentOf(request), parts: [failure] })),
          },
        },
      }),
    ),
    (server) => Effect.sync(() => server.stop(true)),
  )
  yield* Console.log(`browsers' check: open ${server.url} in a browser`)
  const posting = yield* Deferred.await(posted).pipe(Effect.timeout('2 minutes'))
  yield* Console.log(verdictOf(posting))
  yield* Array.match(posting.parts, {
    onEmpty: () => Effect.void,
    onNonEmpty: (parts) => Effect.fail(new ReportsDiffer({ agent: posting.agent, parts })),
  })
}).pipe(Effect.scoped)

BunRuntime.runMain(checking)
