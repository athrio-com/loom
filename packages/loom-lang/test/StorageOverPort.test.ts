import { describe, expect, it } from 'bun:test'
import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import type { ReadError } from '#ast/LoomCorpusAstBuilder'
import {
  type PortReply,
  type PortRequest,
  StorageReader,
  storageOverPort,
} from '../src/WorkspaceSource'

type Answer = (request: PortRequest) => ReadonlyArray<PortReply>

const pageAnswering = (answer: Answer): MessagePort => {
  const { port1, port2 } = new MessageChannel()
  port1.onmessage = (event) =>
    answer(event.data as PortRequest).forEach((reply) => port1.postMessage(reply))
  return port2
}

const readThrough = (answer: Answer, address: string): Effect.Effect<string, ReadError> =>
  Effect.acquireUseRelease(
    Effect.sync(() => pageAnswering(answer)),
    (port) =>
      Effect.gen(function* () {
        const reader = yield* StorageReader
        return yield* reader.read(address)
      }).pipe(Effect.provide(storageOverPort(port))),
    (port) => Effect.sync(() => port.close()),
  )

const loom = 'https://storage.example/books/42/corpus/book.loom'

describe('storage over a port', () => {
  it('gives the text of a reply that succeeds', async () => {
    const text = await Effect.runPromise(
      readThrough(({ id, address }) => [{ id, status: 200, text: `the text at ${address}` }], loom),
    )
    expect(text).toBe(`the text at ${loom}`)
  })

  it('fails a read the page refuses', async () => {
    const failure = await Effect.runPromise(
      Effect.flip(readThrough(({ id }) => [{ id, status: 404, text: '' }], loom)),
    )
    expect([failure.path, failure.cause]).toEqual([loom, 'the page answered with status 404'])
  })

  it('passes over a reply that names no request', async () => {
    const text = await Effect.runPromise(
      readThrough(
        ({ id }) => [
          { id: id + 1, status: 200, text: 'a reply for no request' },
          { id, status: 200, text: 'the reply' },
        ],
        loom,
      ),
    )
    expect(text).toBe('the reply')
  })

  it('fails a read the page never answers', async () => {
    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const reading = yield* Effect.forkChild(Effect.flip(readThrough(() => [], loom)))
        yield* TestClock.adjust('30 seconds')
        return yield* Fiber.join(reading)
      }).pipe(Effect.provide(TestClock.layer())),
    )
    expect(failure.cause).toBe('the page gave no answer within 30 seconds')
  })
})
