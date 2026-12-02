import { describe, expect, it } from 'bun:test'
import { sha256Hex as onMachine } from '../src/platform/node/digest'
import { sha256Hex as inPage } from '../src/platform/browser/digest'

describe('the hash on either platform', () => {
  it('gives the same digits for the same text', () => {
    const texts = [
      '',
      'An overdraft is a balance below zero.',
      'a long dash — here',
      'a letter 𝔏 beyond the plane',
      'x'.repeat(1000),
    ]
    expect(texts.map(inPage)).toEqual(texts.map(onMachine))
  })
})
