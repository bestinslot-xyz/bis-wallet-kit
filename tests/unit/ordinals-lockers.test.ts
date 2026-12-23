import type { SignFunction } from '../../src/provider/api.ts'
import { Buffer } from 'node:buffer'
import * as bitcoin from 'bitcoinjs-lib'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'
import { wallet } from '../../src/node.ts'
import {
  apiUtxo,
  disableSplit,
  enableSplit,
  inputsOf,
  onlyBroadcast,
  ORDINALS,
  ordinalsScript,
  PAYER,
  payerScript,
  prevTxHex,
  split,
  stubChain,
  WIF,
} from './helpers/split-wallet.ts'

vi.mock('../../src/core/providers.ts', async importOriginal => {
  const { mockSplitProviders, split } = await import('./helpers/split-wallet.ts')
  const actual = await importOriginal<typeof import('../../src/core/providers.ts')>()
  return {
    ...mockSplitProviders(actual),
    getSignManyFn: (p: Parameters<typeof actual.getSignManyFn>[0]) =>
      split.on ? null : actual.getSignManyFn(p),
  }
})

const net = bitcoin.networks.testnet
const scriptOf = (address: string) => bitcoin.address.toOutputScript(address, net)

const CARDINAL = 'ba'.repeat(32)
const U1 = 'd1'.repeat(32)
const U2 = 'd2'.repeat(32)
const A = `${U1}i0`
const B = `${U1}i1`
const C = `${U2}i0`

let broadcasts: string[][] = []

function stub(
  ordinal: Record<string, ReturnType<typeof apiUtxo>[]>,
  payer = PAYER,
  cardinal = { txid: CARDINAL, value: 200000 }
) {
  const prevTx: Record<string, string> = {
    [cardinal.txid]: prevTxHex(scriptOf(payer), cardinal.value),
  }
  for (const [address, utxos] of Object.entries(ordinal))
    for (const u of utxos) prevTx[u.txid] = prevTxHex(scriptOf(address), u.value)
  broadcasts = stubChain({
    cardinal: { [payer]: [apiUtxo(payer, cardinal.txid, cardinal.value)] },
    ordinal,
    prevTx,
  })
}

const holdings = (address: string) => ({
  [address]: [
    apiUtxo(address, U1, 600, [
      [A, 0],
      [B, 300],
    ]),
    apiUtxo(address, U2, 546, [[C, 0]]),
  ],
})

afterEach(() => {
  disableSplit()
  vi.unstubAllGlobals()
})

describe('wallet.getInscriptionLockAddress', () => {
  // Owner and locked pkscripts from the getLockedPkscript precompile tests in
  // brc20-programmable-module.
  const OWNER = bitcoin.address.fromOutputScript(
    Buffer.from('5120e0e224cd541454519b62047aa0891ea7b81a16598556aeb83a412a0b06a20aab', 'hex'),
    net
  )

  beforeEach(() => wallet.setNetwork('signet'))

  it.each([
    [6, '51206ec7460e24bdaeba7384e2d5ff54a4645e0b53854594d225c52a4195eba194ca'],
    [52560, '512015f5761f81118dddccfe8a25ed99a2b8c6f3a0782efd76f0871b45c6737b1f7e'],
  ])('matches the BRC2.0 precompile for %i blocks', (blocks, expected) => {
    const address = wallet.getInscriptionLockAddress(OWNER, blocks)
    assert.equal(scriptOf(address).toString('hex'), expected)
  })

  it('refuses other periods and non-taproot owners', () => {
    expect(() => wallet.getInscriptionLockAddress(OWNER, 7)).toThrow('lockBlocks must be one of')
    expect(() => wallet.getInscriptionLockAddress(PAYER, 6)).toThrow('taproot')
  })
})

describe('locking from a split-address wallet', () => {
  let lockAddress: string
  let signed: string[]

  /** Signs with the split wallet's keys and keeps every signed tx, broadcast or not. */
  function recordSigning(alter?: (hex: string, call: number) => string) {
    enableSplit()
    const inner: SignFunction = split.sign
    split.sign = (async (...args: Parameters<SignFunction>) => {
      const res = await inner(...args)
      const signedTxHex = alter ? alter(res.signedTxHex, signed.length) : res.signedTxHex
      signed.push(signedTxHex)
      return { ...res, signedTxHex }
    }) as SignFunction
  }

  beforeEach(async () => {
    signed = []
    stub(holdings(ORDINALS))
    await wallet.connectLocalWallet(WIF, 'testnet', 'p2wpkh', 'unisat')
    recordSigning()
    lockAddress = wallet.getInscriptionLockAddress(ORDINALS, 6)
  })

  it('locks whole UTXOs after a signed unlock check that is never broadcast', async () => {
    const steps: unknown[] = []
    const res = await wallet.lockInscriptions([A, C], 6, 2, false, {
      onSignRequest: s => steps.push(s),
    })

    const [tx] = onlyBroadcast(broadcasts)
    assert.deepEqual(inputsOf(tx!).slice(0, 2), [`${U1}:0`, `${U2}:0`])
    assert.ok(tx!.outs[0]!.script.equals(scriptOf(lockAddress)))
    assert.ok(tx!.outs[1]!.script.equals(scriptOf(lockAddress)))
    assert.deepEqual(
      tx!.outs.slice(0, 2).map(o => o.value),
      [600, 546]
    )
    assert.ok(tx!.outs[2]!.script.equals(payerScript))
    assert.equal(res.txId, tx!.getId())
    assert.equal(res.lockAddress, lockAddress)
    assert.deepEqual(res.outputs[0]!.inscriptionIds, [A, B])
    assert.deepEqual(steps, [
      { step: 1, total: 2 },
      { step: 2, total: 2 },
    ])

    assert.equal(signed.length, 2)
    const check = bitcoin.Transaction.fromHex(signed[1]!)
    assert.equal(inputsOf(check)[0], `${tx!.getId()}:0`)
    assert.equal(check.ins[0]!.sequence, 6)
    assert.ok(check.outs[0]!.script.equals(ordinalsScript))
  })

  it('broadcasts nothing when the unlock signature is invalid', async () => {
    recordSigning((hex, call) => {
      if (call === 0) return hex
      const tx = bitcoin.Transaction.fromHex(hex)
      tx.ins[0]!.witness[0]![5]! ^= 1
      return tx.toHex()
    })
    await expect(wallet.lockInscriptions([C], 6, 2, false)).rejects.toThrow(
      'did not produce a valid unlock signature'
    )
    assert.equal(broadcasts.length, 0)
  })

  it('broadcasts nothing when the wallet refuses the unlock check', async () => {
    recordSigning((hex, call) => {
      if (call === 1) throw new Error('User rejected')
      return hex
    })
    await expect(wallet.lockInscriptions([C], 6, 2, false)).rejects.toThrow('User rejected')
    assert.equal(broadcasts.length, 0)
  })

  it('refuses a UTXO that holds runes', async () => {
    const utxo = { ...apiUtxo(ORDINALS, U2, 546, [[C, 0]]), rune_ids: ['840000:1'] }
    stub({ [ORDINALS]: [utxo as unknown as ReturnType<typeof apiUtxo>] })
    await expect(wallet.lockInscriptions([C], 6, 2, true)).rejects.toThrow('also holds runes')
  })

  it('refuses an unconfirmed UTXO', async () => {
    const utxo = { ...apiUtxo(ORDINALS, U2, 546, [[C, 0]]), block_height: null }
    stub({ [ORDINALS]: [utxo as unknown as ReturnType<typeof apiUtxo>] })
    await expect(wallet.lockInscriptions([C], 6, 2, true)).rejects.toThrow('not confirmed')
  })

  it('refuses an inscription that is not on a pinned UTXO', async () => {
    await expect(
      wallet.lockInscriptions([A, C], 6, 2, false, { utxos: [`${U1}:0`] })
    ).rejects.toThrow(`moved to ${U2}:0`)
    assert.equal(signed.length, 0)
    const res = await wallet.lockInscriptions([A], 6, 2, true, { utxos: [`${U1}:0`] })
    assert.equal(res.outputs[0]!.utxo, `${U1}:0`)
  })

  it('reports every requested inscription when a lookup lists only one', async () => {
    const served = globalThis.fetch
    vi.stubGlobal('fetch', async (url: string | URL, opts?: RequestInit) => {
      const id = String(url).split(`/inscription_utxo/${ORDINALS}/`)[1]
      if (!id) return served(url, opts)
      return {
        ok: true,
        status: 200,
        json: async () => ({ data: apiUtxo(ORDINALS, U1, 600, [[id, 0]]) }),
      }
    })
    const res = await wallet.lockInscriptions([A, B], 6, 2, true)
    assert.deepEqual(
      res.outputs.map(o => o.inscriptionIds),
      [[A, B]]
    )
  })

  it('asks for BTC left over for the unlock check before any prompt', async () => {
    stub(holdings(ORDINALS), PAYER, { txid: 'b1'.repeat(32), value: 500 })
    await expect(wallet.lockInscriptions([C], 6, 2, false)).rejects.toThrow('left after the lock')
    assert.equal(signed.length, 0)
  })

  it('prices a lock without signing on a dry run', async () => {
    const dry = await wallet.lockInscriptions([A], 6, 2, true)
    assert.equal(signed.length, 0)
    const res = await wallet.lockInscriptions([A], 6, 2, false)
    assert.equal(dry.txId, res.txId)
    assert.equal(dry.feeSats, res.feeSats)
  })

  it('lists locks of every period by unlock height, unconfirmed last', async () => {
    const month = wallet.getInscriptionLockAddress(ORDINALS, 4320)
    stub({
      [month]: [{ ...apiUtxo(month, U1, 600, [[A, 0]]), block_height: 100 }],
      [lockAddress]: [
        {
          ...apiUtxo(lockAddress, U2, 546, [[C, 0]]),
          block_height: null as unknown as number,
        },
        { ...apiUtxo(lockAddress, 'd3'.repeat(32), 546, [[B, 0]]), block_height: 200 },
      ],
    })
    const locks = await wallet.getInscriptionLocks()
    assert.deepEqual(
      locks.map(l => [l.inscriptionIds[0], l.lockBlocks, l.confirmedHeight, l.unlockHeight]),
      [
        [B, 6, 200, 206],
        [A, 4320, 100, 4420],
        [C, 6, null, null],
      ]
    )
  })

  it('unlocks locks of different periods together, back to the owner', async () => {
    const month = wallet.getInscriptionLockAddress(ORDINALS, 4320)
    // Each lock pays its own address, so the prevout txids differ from the holdings fixtures.
    const L1 = 'e1'.repeat(32)
    const L2 = 'e2'.repeat(32)
    stub({
      [month]: [apiUtxo(month, L1, 600, [[A, 0]])],
      [lockAddress]: [apiUtxo(lockAddress, L2, 546, [[C, 0]])],
    })
    const res = await wallet.unlockInscriptions([`${L1}:0`, `${L2}:0`], 2, false)

    const [tx] = onlyBroadcast(broadcasts)
    assert.equal(tx!.version, 2)
    // bitcoinjs checks that the witness script and control block commit to the lock's output key.
    bitcoin.payments.p2tr({
      output: scriptOf(month),
      witness: tx!.ins[0]!.witness,
      network: net,
    })
    assert.deepEqual(
      tx!.ins.slice(0, 2).map(i => i.sequence),
      [4320, 6]
    )
    assert.deepEqual(
      tx!.outs.slice(0, 2).map(o => [o.script.equals(ordinalsScript), o.value]),
      [
        [true, 600],
        [true, 546],
      ]
    )
    assert.equal(res.outputs[0]!.vout, 0)
    assert.ok(res.feeSats >= tx!.virtualSize() * 2)
  })

  it('refuses to unlock an output that is not a lock', async () => {
    await expect(wallet.unlockInscriptions([`${U1}:0`], 2, false)).rejects.toThrow('is not locked')
  })
})

describe('locking from a single-address taproot wallet', () => {
  it('signs the lock and the unlock check in one prompt', async () => {
    await wallet.connectLocalWallet(WIF, 'testnet', 'p2tr', 'unisat')
    const address = wallet.getOrdinalsWallet()!.address
    const T = 'f1'.repeat(32)
    const id = `${T}i0`
    stub({ [address]: [apiUtxo(address, T, 546, [[id, 0]])] }, address, {
      txid: 'f2'.repeat(32),
      value: 90000,
    })
    const steps: unknown[] = []
    const res = await wallet.lockInscriptions([id], 52560, 3, false, {
      onSignRequest: s => steps.push(s),
    })
    const [tx] = onlyBroadcast(broadcasts)
    assert.equal(res.txId, tx!.getId())
    assert.deepEqual(steps, [{ step: 1, total: 1 }])
  })
})
