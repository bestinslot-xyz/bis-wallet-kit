import type { SignFunction } from '../../src/provider/api.ts'
import { Buffer } from 'node:buffer'
import * as bitcoin from 'bitcoinjs-lib'
import { ECPairFactory } from 'ecpair'
import * as tinysecp from 'tiny-secp256k1'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'
import { compressSmartContractData, evmEncodeFunctionCall } from '../../src/core/brc20.ts'
import { brc20, getEvmAddressFromBitcoinAddress, wallet } from '../../src/node.ts'

// A split-address wallet: payments on a p2wpkh key, ordinals on a p2tr key, both signable here.
const split = vi.hoisted(() => ({
  on: false,
  payment: null as any,
  ordinals: null as any,
  sign: null as any,
}))

vi.mock('../../src/core/providers.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/core/providers.ts')>()
  return {
    ...actual,
    getPaymentWallet: () => (split.on ? split.payment : actual.getPaymentWallet()),
    getOrdinalsWallet: () => (split.on ? split.ordinals : actual.getOrdinalsWallet()),
    getSignFn: (provider: Parameters<typeof actual.getSignFn>[0]) =>
      split.on ? split.sign : actual.getSignFn(provider),
  }
})

// Fixed testnet keys (see local-wallet.test.ts). Never use for real funds.
const WIF = 'cN9spWsvaxA8taS7DFMxnk1yJD2gaF2PX1npuTpy3vuZFJdwavaw'
const PAYER = 'tb1ql3e9pgs3mmwuwrh95fecme0s0qtn28804khrk8'
const CONTRACT = '0x1111111111111111111111111111111111111111'

const net = bitcoin.networks.testnet
const ecpair = ECPairFactory(tinysecp)
const paymentKey = ecpair.fromWIF(WIF, net)
const ordinalsKey = ecpair.fromPrivateKey(Buffer.alloc(32, 7), { network: net })
const ordinalsXOnly = Buffer.from(tinysecp.xOnlyPointFromPoint(ordinalsKey.publicKey))
const ordinalsTweaked = ordinalsKey.tweak(bitcoin.crypto.taggedHash('TapTweak', ordinalsXOnly))
const ORDINALS = bitcoin.payments.p2tr({ internalPubkey: ordinalsXOnly, network: net }).address!

const payerScript = bitcoin.address.toOutputScript(PAYER, net)
const ordinalsScript = bitcoin.address.toOutputScript(ORDINALS, net)
const opReturnScript = bitcoin.script.compile([
  bitcoin.opcodes.OP_RETURN!,
  Buffer.from('BRC20PROG'),
])

/** Signs every input with the payment key, except `ordAddrIdxes`, which the ordinals key signs. */
const splitSign: SignFunction = async (psbtHex, _paymentAddr, _ordAddr, ordAddrIdxes) => {
  const psbt = bitcoin.Psbt.fromHex(psbtHex, { network: net })
  for (let i = 0; i < psbt.inputCount; i++) {
    if (ordAddrIdxes.includes(i)) {
      psbt.signInput(i, {
        publicKey: Buffer.from(ordinalsTweaked.publicKey),
        signSchnorr: (hash: Buffer) => Buffer.from(ordinalsTweaked.signSchnorr!(hash)),
        sign: (hash: Buffer) => Buffer.from(ordinalsTweaked.signSchnorr!(hash)),
      })
    } else {
      psbt.signInput(i, {
        publicKey: Buffer.from(paymentKey.publicKey),
        sign: (hash: Buffer) => Buffer.from(paymentKey.sign(hash)),
      })
    }
  }
  psbt.finalizeAllInputs()
  const tx = psbt.extractTransaction()
  return { txId: tx.getId(), signedTxHex: tx.toHex() }
}

const CARDINAL_TXID = 'aa'.repeat(32)
const INSCRIBED_TXID = 'bb'.repeat(32)
const INSCRIBED_OUTPOINT = `${INSCRIBED_TXID}:0`

function prevTxHex(script: Buffer, value: number) {
  const tx = new bitcoin.Transaction()
  tx.addInput(Buffer.alloc(32, 9), 0)
  tx.addOutput(script, value)
  return tx.toHex()
}

function paymentUtxo(txid: string, value: number, inscriptionId: string | null) {
  return {
    utxo: `${txid}:0`,
    txid,
    vout: 0,
    value,
    script_type: 'witness_v0_keyhash',
    script: payerScript.toString('hex'),
    address: PAYER,
    amounts: null,
    block_height: 1,
    inscription_ids: inscriptionId ? [inscriptionId] : null,
    rune_ids: null,
    satpoints: inscriptionId ? [`${txid}:0:0`] : null,
    txfee: null,
    vsize: null,
  }
}

const prevHexByTxid: Record<string, string> = {
  [CARDINAL_TXID]: prevTxHex(payerScript, 200000),
  [INSCRIBED_TXID]: prevTxHex(payerScript, 546),
}
const broadcastBodies: string[][] = []

function jsonResponse(data: unknown) {
  return { ok: true, status: 200, statusText: 'OK', json: async () => data }
}

function notFound() {
  return { ok: false, status: 404, statusText: 'Not Found', json: async () => ({}) }
}

function inputsOf(tx: bitcoin.Transaction): string[] {
  return tx.ins.map(i => `${Buffer.from(i.hash).reverse().toString('hex')}:${i.index}`)
}

function witnessHex(tx: bitcoin.Transaction): string {
  return tx.ins.flatMap(i => i.witness.map(w => w.toString('hex'))).join('')
}

function broadcastTxes(): bitcoin.Transaction[] {
  assert.equal(broadcastBodies.length, 1)
  return broadcastBodies[0]!.map(h => bitcoin.Transaction.fromHex(h))
}

const SAME_ADDRESS = 'Payment and ordinals addresses are the same; nothing to move'
const ONE_BALANCE = "from: 'payment' sends one balance only"

describe('brc20 composite sends from the payment address', () => {
  beforeEach(async () => {
    broadcastBodies.length = 0
    // The provider serves cardinal UTXOs and inscription-bearing UTXOs from separate routes.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, opts?: any) => {
        const u = String(url)
        if (u.includes(`/cardinal_utxos/${PAYER}`))
          return jsonResponse({ data: [paymentUtxo(CARDINAL_TXID, 200000, null)] })
        if (u.includes('/cardinal_utxos/')) return jsonResponse({ data: [] })
        if (u.includes(`/ordinal_utxos/${PAYER}`))
          return jsonResponse({ data: [paymentUtxo(INSCRIBED_TXID, 546, `${INSCRIBED_TXID}i0`)] })
        if (u.includes('/ordinal_utxos/')) return jsonResponse({ data: [] })
        if (u.includes('/inscription_utxo/')) return notFound()
        if (u.includes('/gettxhex/'))
          return jsonResponse(prevHexByTxid[u.split('/gettxhex/')[1]!] ?? '')
        if (u.includes('/testmempoolaccept')) {
          const n = JSON.parse(opts.body).txhexes?.length ?? 1
          return jsonResponse(Array.from({ length: n }, () => ({ allowed: true })))
        }
        if (u.includes('/sendrawtransactions')) {
          const txhexes: string[] = JSON.parse(opts.body).txhexes
          broadcastBodies.push(txhexes)
          return jsonResponse(txhexes.map(hex => bitcoin.Transaction.fromHex(hex).getId()))
        }
        return notFound()
      })
    )

    await wallet.connectLocalWallet(WIF, 'testnet', 'p2wpkh', 'unisat')
    split.on = true
    split.payment = {
      address: PAYER,
      pubkey: Buffer.from(paymentKey.publicKey).toString('hex'),
      purpose: 'payment',
    }
    split.ordinals = {
      address: ORDINALS,
      pubkey: Buffer.from(ordinalsKey.publicKey).toString('hex'),
      purpose: 'ordinals',
    }
    split.sign = splitSign
  })

  afterEach(() => {
    split.on = false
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
    split.on = false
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
})
