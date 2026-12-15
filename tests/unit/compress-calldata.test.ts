import { Buffer } from 'node:buffer'
import { decode as nadaDecode } from '@bestinslot/nada'
import { decompress as zstdDecompress } from '@bokuweb/zstd-wasm'
import { afterEach, assert, describe, it, vi } from 'vitest'
import { compressSmartContractData } from '../../src/core/brc20.ts'

// How zstd compress misbehaves in a test: 'ok' compresses honestly, 'wrong' returns a valid frame of
// different bytes (it decompresses, to the wrong calldata), 'zeros' an all-zero buffer, 'throw' throws.
const zstdMode = vi.hoisted(() => ({ current: 'ok' as 'ok' | 'wrong' | 'zeros' | 'throw' }))

vi.mock('@bokuweb/zstd-wasm', async importOriginal => {
  const real = await importOriginal<typeof import('@bokuweb/zstd-wasm')>()
  return {
    ...real,
    compress: (buf: Uint8Array, level?: number) => {
      const out = real.compress(buf, level)
      if (zstdMode.current === 'ok') return out
      if (zstdMode.current === 'zeros') return new Uint8Array(out.length)
      if (zstdMode.current === 'throw') throw new Error('zstd failed')
      const wrong = Uint8Array.from(buf)
      wrong[0] ^= 0xff
      return real.compress(wrong, level)
    },
  }
})

// Decodes a `b` value as the BRC2.0 engine does: a method byte (0 raw, 1 nada, 2 zstd) and a payload.
function decodeB(b64: string): { method: number; hex: string } {
  const raw = Buffer.from(b64, 'base64')
  const payload = raw.subarray(1)
  const bytes =
    raw[0] === 0 ? payload : raw[0] === 1 ? nadaDecode(payload) : zstdDecompress(payload)
  return { method: raw[0], hex: Buffer.from(bytes).toString('hex') }
}

// A distributeFor-shaped calldata: a selector and repetitive words, which zstd compresses best.
const WORDS = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789'.repeat(12)
const CALLDATA = `0x9a1b2c3d${'0'.repeat(63)}2${'0'.repeat(62)}c8${'0'.repeat(24)}a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0${WORDS}`

describe('compressSmartContractData', () => {
  afterEach(() => {
    zstdMode.current = 'ok'
  })

  it('picks zstd when it is shortest, and the result decodes to the calldata', async () => {
    const out = decodeB(await compressSmartContractData(CALLDATA))
    assert.equal(out.method, 2)
    assert.equal(out.hex, CALLDATA.slice(2))
  })

  for (const mode of ['wrong', 'zeros', 'throw'] as const) {
    it(`drops a zstd result that does not decode to the calldata (${mode})`, async () => {
      zstdMode.current = mode
      const out = decodeB(await compressSmartContractData(CALLDATA))
      assert.notEqual(out.method, 2)
      assert.equal(out.hex, CALLDATA.slice(2))
    })
  }

  it('still picks zstd after many calls', async () => {
    // zstd-wasm breaks once it is initialised a second time; the new instance takes a moment to land.
    for (let i = 0; i < 5; i++) {
      await compressSmartContractData(CALLDATA)
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    const out = decodeB(await compressSmartContractData(CALLDATA))
    assert.equal(out.method, 2)
    assert.equal(out.hex, CALLDATA.slice(2))
  })

  it('encodes calldata without a 0x prefix the same way', async () => {
    assert.equal(
      await compressSmartContractData(CALLDATA.slice(2)),
      await compressSmartContractData(CALLDATA)
    )
  })
})
