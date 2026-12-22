import { assert, describe, it } from 'vitest'
import * as node from '../../src/node.ts'

describe('compressSmartContractData', () => {
  it('is exported, returns unpadded base64 and ignores a 0x prefix', async () => {
    assert.equal(typeof (node as any).compressSmartContractData, 'function')
    const compress = (node as any).compressSmartContractData as (hex: string) => Promise<string>

    const input = `0x${'ab'.repeat(64)}`
    const out = await compress(input)
    assert.isString(out)
    assert.isNotEmpty(out)
    assert.match(out, /^[A-Za-z0-9+/]+$/)
    assert.equal(await compress(input.slice(2)), out)
  })
})
