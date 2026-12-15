import { Buffer } from 'node:buffer'
import * as bitcoin from 'bitcoinjs-lib'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'
import { compressSmartContractData, evmEncodeFunctionCall } from '../../src/core/brc20.ts'
import { PROVIDERS, WalletAccountChangedError } from '../../src/core/providers.ts'
import { brc20, getEvmAddressFromBitcoinAddress, wallet } from '../../src/node.ts'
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
  witnessHex,
} from './helpers/split-wallet.ts'

vi.mock('../../src/core/providers.ts', async importOriginal => {
  const { mockSplitProviders } = await import('./helpers/split-wallet.ts')
  return mockSplitProviders(await importOriginal())
})

const CONTRACT = '0x1111111111111111111111111111111111111111'

const opReturnScript = bitcoin.script.compile([
  bitcoin.opcodes.OP_RETURN!,
  Buffer.from('BRC20PROG'),
])

const CARDINAL_TXID = 'aa'.repeat(32)
const INSCRIBED_TXID = 'bb'.repeat(32)
const INSCRIBED_OUTPOINT = `${INSCRIBED_TXID}:0`

let broadcastBodies: string[][] = []

function broadcastTxes(): bitcoin.Transaction[] {
  return onlyBroadcast(broadcastBodies)
}

const ONE_BALANCE = "from: 'payment' sends one balance only"

describe('brc20 composite sends from the payment address', () => {
  beforeEach(async () => {
    // The provider serves cardinal UTXOs and inscription-bearing UTXOs from separate routes.
    broadcastBodies = stubChain({
      cardinal: { [PAYER]: [apiUtxo(PAYER, CARDINAL_TXID, 200000)] },
      ordinal: {
        [PAYER]: [apiUtxo(PAYER, INSCRIBED_TXID, 546, [[`${INSCRIBED_TXID}i0`, 0]])],
      },
      prevTx: {
        [CARDINAL_TXID]: prevTxHex(payerScript, 200000),
        [INSCRIBED_TXID]: prevTxHex(payerScript, 546),
      },
    })

    await wallet.connectLocalWallet(WIF, 'testnet', 'p2wpkh', 'unisat')
    enableSplit()
  })

  afterEach(() => {
    disableSplit()
    vi.unstubAllGlobals()
  })

  it('sendAsBrc20 from payment reveals at the payment address and sends to the ordinals address', async () => {
    await brc20.sendAsBrc20({
      from: 'payment',
      tick: 'ordi',
      fromBrc20Amount: '5',
      fromProgAmount: '0',
      recipient: ORDINALS,
      feeRate: 2,
      dryRun: false,
    })

    const txes = broadcastTxes()
    assert.equal(txes.length, 3)
    const [, reveal, send] = txes
    assert.ok(reveal!.outs[0]!.script.equals(payerScript))
    assert.equal(inputsOf(send!)[0], `${reveal!.getId()}:0`)
    assert.ok(send!.outs[0]!.script.equals(ordinalsScript))
    assert.include(
      witnessHex(reveal!),
      Buffer.from('{"p":"brc-20","op":"transfer","tick":"ordi","amt":"5"}').toString('hex')
    )
  })

  it('sendAsBrc20 from payment dry run quotes without broadcasting', async () => {
    const quote = await brc20.sendAsBrc20({
      from: 'payment',
      tick: 'ordi',
      fromBrc20Amount: '5',
      fromProgAmount: '0',
      recipient: ORDINALS,
      feeRate: 2,
      dryRun: true,
    })

    assert.ok('walletPrompts' in quote)
    assert.equal(quote.walletPrompts, 2)
    assert.ok(quote.minerFeeSats > 0)
    assert.equal(broadcastBodies.length, 0)
  })

  it('sendAsBrc20Prog from payment inscribes the transfer call from the payment address to the ordinals EVM address', async () => {
    const amount = 5n * 10n ** 18n
    await brc20.sendAsBrc20Prog({
      from: 'payment',
      tick: 'ordi',
      contractAddress: CONTRACT,
      topUpFromBrc20: '0',
      amount,
      recipient: ORDINALS,
      feeRate: 2,
      dryRun: false,
    })

    const txes = broadcastTxes()
    assert.equal(txes.length, 3)
    const [, reveal, send] = txes
    assert.ok(reveal!.outs[0]!.script.equals(payerScript))
    const calldata = evmEncodeFunctionCall(
      [
        {
          name: 'transfer',
          type: 'function',
          inputs: [
            { name: 'to', type: 'address' },
            { name: 'value', type: 'uint256' },
          ],
          outputs: [{ name: '', type: 'bool' }],
        },
      ],
      'transfer',
      [getEvmAddressFromBitcoinAddress(ORDINALS), amount.toString()]
    )
    const call = `{"p":"brc20-prog","op":"c","c":"${CONTRACT}","b":"${await compressSmartContractData(calldata)}"}`
    assert.include(witnessHex(reveal!), Buffer.from(call).toString('hex'))
    assert.ok(send!.outs[0]!.script.equals(opReturnScript))
  })

  it('from payment refuses a single-address wallet', async () => {
    disableSplit()
    await expect(
      brc20.sendAsBrc20({
        from: 'payment',
        tick: 'ordi',
        fromBrc20Amount: '5',
        fromProgAmount: '0',
        recipient: PAYER,
        feeRate: 2,
        dryRun: false,
      })
    ).rejects.toThrow(SAME_ADDRESS)
    await expect(
      brc20.sendAsBrc20Prog({
        from: 'payment',
        tick: 'ordi',
        contractAddress: CONTRACT,
        topUpFromBrc20: '0',
        amount: 10n ** 18n,
        recipient: PAYER,
        feeRate: 2,
        dryRun: false,
      })
    ).rejects.toThrow(SAME_ADDRESS)
    assert.equal(broadcastBodies.length, 0)
  })

  it('from payment refuses a BRC2.0 part', async () => {
    await expect(
      brc20.sendAsBrc20({
        from: 'payment',
        tick: 'ordi',
        fromBrc20Amount: '5',
        fromProgAmount: '1',
        recipient: ORDINALS,
        feeRate: 2,
        dryRun: false,
      })
    ).rejects.toThrow(ONE_BALANCE)
    await expect(
      brc20.sendAsBrc20Prog({
        from: 'payment',
        tick: 'ordi',
        contractAddress: CONTRACT,
        topUpFromBrc20: '1',
        amount: 10n ** 18n,
        recipient: ORDINALS,
        feeRate: 2,
        dryRun: false,
      })
    ).rejects.toThrow(ONE_BALANCE)
    assert.equal(broadcastBodies.length, 0)
  })

  // Regression guard: passes by the provider contract (fee inputs come from the cardinal route
  // only) and fails if fee inputs are ever drawn from the ordinal route.
  it('no fee input carries an inscription', async () => {
    await brc20.sendAsBrc20({
      from: 'payment',
      tick: 'ordi',
      fromBrc20Amount: '5',
      fromProgAmount: '0',
      recipient: ORDINALS,
      feeRate: 2,
      dryRun: false,
    })
    await brc20.sendAsBrc20Prog({
      from: 'payment',
      tick: 'ordi',
      contractAddress: CONTRACT,
      topUpFromBrc20: '0',
      amount: 10n ** 18n,
      recipient: ORDINALS,
      feeRate: 2,
      dryRun: false,
    })

    assert.equal(broadcastBodies.length, 2)
    const spent = broadcastBodies.flat().flatMap(h => inputsOf(bitcoin.Transaction.fromHex(h)))
    assert.notInclude(spent, INSCRIBED_OUTPOINT)
    assert.include(spent, `${CARDINAL_TXID}:0`)
  })

  describe('account change', () => {
    const send = (from: 'ordinals' | 'payment', dryRun: boolean) =>
      brc20.sendAsBrc20({
        from,
        tick: 'ordi',
        fromBrc20Amount: '5',
        fromProgAmount: '0',
        recipient: ORDINALS,
        feeRate: 2,
        dryRun,
      })

    // The local provider has no getAccounts; this one reports another account as active.
    const getAccounts = vi.fn(async () => [ORDINALS])

    beforeEach(() => {
      getAccounts.mockClear()
      PROVIDERS.local!.getAccounts = getAccounts
    })

    afterEach(() => {
      delete PROVIDERS.local!.getAccounts
    })

    it('from payment refuses to sign when the active account is no longer the payment address', async () => {
      const sign = vi.fn()
      enableSplit(sign)

      await expect(send('payment', false)).rejects.toBeInstanceOf(WalletAccountChangedError)
      // The refusal clears the session, so reconnect before the next send.
      await wallet.connectLocalWallet(WIF, 'testnet', 'p2wpkh', 'unisat')
      await expect(
        brc20.sendAsBrc20Prog({
          from: 'payment',
          tick: 'ordi',
          contractAddress: CONTRACT,
          topUpFromBrc20: '0',
          amount: 10n ** 18n,
          recipient: ORDINALS,
          feeRate: 2,
          dryRun: false,
        })
      ).rejects.toBeInstanceOf(WalletAccountChangedError)
      expect(getAccounts).toHaveBeenCalledTimes(2)
      assert.equal(sign.mock.calls.length, 0)
      assert.equal(broadcastBodies.length, 0)
    })

    it('from payment does not check the account on a dry run', async () => {
      const quote = await send('payment', true)
      assert.ok('walletPrompts' in quote)
      expect(getAccounts).not.toHaveBeenCalled()
      assert.equal(broadcastBodies.length, 0)
    })

    it('from ordinals does not check the account', async () => {
      await send('ordinals', false)
      expect(getAccounts).not.toHaveBeenCalled()
      assert.equal(broadcastTxes().length, 3)
    })
  })
})
