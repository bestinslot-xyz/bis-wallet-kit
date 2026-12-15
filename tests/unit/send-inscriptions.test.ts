import { Buffer } from 'node:buffer'
import * as bitcoin from 'bitcoinjs-lib'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROVIDERS, WalletAccountChangedError } from '../../src/core/providers.ts'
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
  SAME_ADDRESS,
  stubChain,
  WIF,
} from './helpers/split-wallet.ts'

vi.mock('../../src/core/providers.ts', async importOriginal => {
  const { mockSplitProviders } = await import('./helpers/split-wallet.ts')
  return mockSplitProviders(await importOriginal())
})

const CARDINAL = 'aa'.repeat(32)
const U1 = 'c1'.repeat(32)
const U2 = 'c2'.repeat(32)
const U3 = 'c3'.repeat(32)
const A = `${U1}i0`
const B = `${U1}i1`
const C = `${U2}i0`
const D = `${U3}i0`

let broadcasts: string[][] = []

/**
 * Serves `ordinal` and one cardinal UTXO at the payment address. A cardinal UTXO of another value
 * needs a txid of its own, since raw transactions stay cached by txid across tests.
 */
function stub(ordinal: ReturnType<typeof apiUtxo>[], cardinal = { txid: CARDINAL, value: 200000 }) {
  const prevTx: Record<string, string> = {
    [cardinal.txid]: prevTxHex(payerScript, cardinal.value),
  }
  for (const u of ordinal) prevTx[u.txid] = prevTxHex(payerScript, u.value)
  broadcasts = stubChain({
    cardinal: { [PAYER]: [apiUtxo(PAYER, cardinal.txid, cardinal.value)] },
    ordinal: { [PAYER]: ordinal },
    prevTx,
  })
}

const HOLDINGS = [
  apiUtxo(PAYER, U1, 600, [
    [A, 0],
    [B, 300],
  ]),
  apiUtxo(PAYER, U2, 546, [[C, 0]]),
  apiUtxo(PAYER, U3, 546, [[D, 0]]),
]

describe('wallet.sendInscriptions', () => {
  beforeEach(async () => {
    stub(HOLDINGS)
    await wallet.connectLocalWallet(WIF, 'testnet', 'p2wpkh', 'unisat')
    enableSplit()
  })

  afterEach(() => {
    disableSplit()
    vi.unstubAllGlobals()
  })

  it('moves inscriptions on two UTXOs in one transaction', async () => {
    const res = await wallet.sendInscriptions([A, B, C], ORDINALS, 2, false, 'payment')

    const [tx] = onlyBroadcast(broadcasts)
    const ins = inputsOf(tx!)
    assert.equal(ins[0], `${U1}:0`)
    assert.equal(ins[1], `${U2}:0`)
    assert.deepEqual(ins.slice(2), [`${CARDINAL}:0`])
    assert.ok(tx!.outs[0]!.script.equals(ordinalsScript))
    assert.equal(tx!.outs[0]!.value, 600)
    assert.ok(tx!.outs[1]!.script.equals(ordinalsScript))
    assert.equal(tx!.outs[1]!.value, 546)
    assert.equal(tx!.outs.length, 3)
    assert.ok(tx!.outs[2]!.script.equals(payerScript))

    assert.equal(res.txId, tx!.getId())
    assert.equal(res.txHex, tx!.toHex())
    assert.deepEqual(res.outputs, [
      { utxo: `${U1}:0`, inscriptionIds: [A, B], vout: 0, value: 600 },
      { utxo: `${U2}:0`, inscriptionIds: [C], vout: 1, value: 546 },
    ])
    assert.equal(res.feeSats, 200000 + 600 + 546 - tx!.outs.reduce((s, o) => s + o.value, 0))
  })

  it('deduplicates ids on one UTXO', async () => {
    const res = await wallet.sendInscriptions([A, B], ORDINALS, 2, false, 'payment')

    const [tx] = onlyBroadcast(broadcasts)
    const ins = inputsOf(tx!)
    assert.equal(ins.filter(i => i === `${U1}:0`).length, 1)
    assert.equal(ins[0], `${U1}:0`)
    assert.deepEqual(res.outputs, [
      { utxo: `${U1}:0`, inscriptionIds: [A, B], vout: 0, value: 600 },
    ])
  })

  it('keeps the first-seen order of ids', async () => {
    await wallet.sendInscriptions([C, A], ORDINALS, 2, false, 'payment')

    const [tx] = onlyBroadcast(broadcasts)
    const ins = inputsOf(tx!)
    assert.equal(ins[0], `${U2}:0`)
    assert.equal(ins[1], `${U1}:0`)
    assert.equal(tx!.outs[0]!.value, 546)
    assert.equal(tx!.outs[1]!.value, 600)
  })

  it('refuses a payer without enough cardinal sats', async () => {
    stub(HOLDINGS, { txid: 'a1'.repeat(32), value: 1000 })
    await expect(
      wallet.sendInscriptions([A, B, C], ORDINALS, 20, false, 'payment')
    ).rejects.toThrow('Not enough funds')
    assert.equal(broadcasts.length, 0)
  })

  it('drops change below dust', async () => {
    const cardinal = { txid: 'a2'.repeat(32), value: 600 }
    stub(HOLDINGS, cardinal)
    const res = await wallet.sendInscriptions([C], ORDINALS, 2, false, 'payment')

    const [tx] = onlyBroadcast(broadcasts)
    assert.deepEqual(inputsOf(tx!), [`${U2}:0`, `${cardinal.txid}:0`])
    assert.equal(tx!.outs.length, 1)
    assert.equal(res.feeSats, 546 + cardinal.value - tx!.outs.reduce((s, o) => s + o.value, 0))
  })

  it('refuses an inscription UTXO below the target dust limit', async () => {
    const small = 'c5'.repeat(32)
    stub([apiUtxo(PAYER, small, 330, [[`${small}i0`, 0]])])
    const p2pkh = bitcoin.payments.p2pkh({
      hash: Buffer.alloc(20, 1),
      network: bitcoin.networks.testnet,
    }).address!
    await expect(
      wallet.sendInscriptions([`${small}i0`], p2pkh, 2, false, 'payment')
    ).rejects.toThrow(`Inscription UTXO ${small}:0 is below the dust limit of ${p2pkh}`)
    assert.equal(broadcasts.length, 0)
  })

  // Regression guard: passes by the provider contract (fee inputs come from the cardinal route
  // only) and fails if fee inputs are ever drawn from the ordinal route.
  it('never pays fees from an inscription UTXO', async () => {
    await wallet.sendInscriptions([A, C], ORDINALS, 2, false, 'payment')

    const [tx] = onlyBroadcast(broadcasts)
    assert.notInclude(inputsOf(tx!), `${U3}:0`)
  })

  it('refuses an id not held at the source address', async () => {
    const missing = `${'dd'.repeat(32)}i0`
    await expect(
      wallet.sendInscriptions([A, missing], ORDINALS, 2, false, 'payment')
    ).rejects.toThrow(`Inscription ${missing} is not held at ${PAYER}`)
    assert.equal(broadcasts.length, 0)
  })

  it('refuses more than 50 inscription UTXOs', async () => {
    const many = Array.from({ length: 60 }, (_, i) => {
      const txid = (i + 1).toString(16).padStart(64, '0')
      return apiUtxo(PAYER, txid, 546, [[`${txid}i0`, 0]])
    })
    stub(many)
    await expect(
      wallet.sendInscriptions(
        many.map(u => u.inscription_ids![0]!),
        ORDINALS,
        2,
        false,
        'payment'
      )
    ).rejects.toThrow('At most 50 inscription UTXOs per transaction')
    assert.equal(broadcasts.length, 0)
    // The lookups stop at the 51st UTXO.
    const lookups = vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).includes('/inscription_utxo/'))
    assert.equal(lookups.length, 51)
  })

  it('refuses a single-address wallet with walletType payment', async () => {
    disableSplit()
    await expect(wallet.sendInscriptions([A], ORDINALS, 2, false, 'payment')).rejects.toThrow(
      SAME_ADDRESS
    )
    assert.equal(broadcasts.length, 0)
  })

  it('walletType ordinals has the ordinals key sign the inscription inputs', async () => {
    // A txid of its own: raw transactions stay cached by txid across tests.
    const held = 'c4'.repeat(32)
    const id = `${held}i0`
    broadcasts = stubChain({
      cardinal: { [PAYER]: [apiUtxo(PAYER, CARDINAL, 200000)] },
      ordinal: { [ORDINALS]: [apiUtxo(ORDINALS, held, 600, [[id, 0]])] },
      prevTx: {
        [CARDINAL]: prevTxHex(payerScript, 200000),
        [held]: prevTxHex(ordinalsScript, 600),
      },
    })

    const res = await wallet.sendInscriptions([id], PAYER, 2, false)

    const [tx] = onlyBroadcast(broadcasts)
    assert.deepEqual(inputsOf(tx!), [`${held}:0`, `${CARDINAL}:0`])
    assert.ok(tx!.outs[0]!.script.equals(payerScript))
    assert.equal(tx!.outs[0]!.value, 600)
    assert.deepEqual(res.outputs, [
      { utxo: `${held}:0`, inscriptionIds: [id], vout: 0, value: 600 },
    ])
  })

  it('dry run signs and broadcasts nothing', async () => {
    const sign = vi.fn()
    enableSplit(sign)

    const res = await wallet.sendInscriptions([A, B, C], ORDINALS, 2, true, 'payment')

    assert.equal(sign.mock.calls.length, 0)
    assert.equal(broadcasts.length, 0)
    assert.ok(res.feeSats > 0)
    const tx = bitcoin.Transaction.fromHex(res.txHex)
    assert.equal(res.txId, tx.getId())
    assert.deepEqual(inputsOf(tx).slice(0, 2), [`${U1}:0`, `${U2}:0`])
  })

  it('refuses an empty id list before any network call', async () => {
    vi.mocked(fetch).mockClear()
    await expect(wallet.sendInscriptions([], ORDINALS, 2, false, 'payment')).rejects.toThrow(
      'inscriptionIds must not be empty'
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  it('refuses a malformed id before any network call', async () => {
    vi.mocked(fetch).mockClear()
    const bad = `${'C1'.repeat(32)}i0`
    await expect(wallet.sendInscriptions([A, bad], ORDINALS, 2, false, 'payment')).rejects.toThrow(
      `Invalid inscription id: ${bad}`
    )
    await expect(
      wallet.sendInscriptions([123 as unknown as string], ORDINALS, 2, false, 'payment')
    ).rejects.toThrow('Invalid inscription id: 123')
    expect(fetch).not.toHaveBeenCalled()
  })

  describe('account change', () => {
    // The local provider has no getAccounts; this one reports another account as active.
    const getAccounts = vi.fn(async () => [ORDINALS])

    beforeEach(() => {
      getAccounts.mockClear()
      PROVIDERS.local!.getAccounts = getAccounts
    })

    afterEach(() => {
      delete PROVIDERS.local!.getAccounts
    })

    it('refuses to sign when the active account is no longer the payment address', async () => {
      const sign = vi.fn()
      enableSplit(sign)

      await expect(
        wallet.sendInscriptions([A, C], ORDINALS, 2, false, 'payment')
      ).rejects.toBeInstanceOf(WalletAccountChangedError)
      expect(getAccounts).toHaveBeenCalled()
      assert.equal(sign.mock.calls.length, 0)
      assert.equal(broadcasts.length, 0)
    })

    it('does not check the account on a dry run', async () => {
      const res = await wallet.sendInscriptions([A, C], ORDINALS, 2, true, 'payment')
      assert.ok(res.feeSats > 0)
      expect(getAccounts).not.toHaveBeenCalled()
      assert.equal(broadcasts.length, 0)
    })
  })
})
