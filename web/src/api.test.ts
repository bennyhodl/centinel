import { afterEach, describe, expect, it, vi } from 'vitest'
import { npubEncode as nostrNpubEncode } from 'nostr-tools/nip19'

import { api } from './api'
import { npubEncode } from './ui'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('npubEncode', () => {
  it('matches nostr-tools/nip19 for 32-byte hex public keys', () => {
    for (const hex of [
      '0000000000000000000000000000000000000000000000000000000000000000',
      '3bf0c63fcb93463407af97a5e5ee64fa883d107ef9e558472c4eb9aaaefa459d',
      'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
    ]) {
      expect(npubEncode(hex)).toBe(nostrNpubEncode(hex))
    }
  })
})

describe('API response validation', () => {
  it('rejects a non-JSON response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<!doctype html>', {
      headers: { 'content-type': 'text/html' },
    })))

    await expect(api.questions()).rejects.toThrow('The Centinel API is unavailable')
  })

  it('rejects JSON with an invalid shape', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ questions: {} }), {
      headers: { 'content-type': 'application/json' },
    })))

    await expect(api.questions()).rejects.toThrow('/workspace/questions returned an invalid response')
  })
})
