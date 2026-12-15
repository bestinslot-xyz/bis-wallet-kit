import type { SignFunction } from '../../../src/provider/api.ts'
import { Buffer } from 'node:buffer'
import * as bitcoin from 'bitcoinjs-lib'
import { ECPairFactory } from 'ecpair'
import * as tinysecp from 'tiny-secp256k1'
import { assert, vi } from 'vitest'

/**
 * A split-address wallet: payments on a p2wpkh key, ordinals on a p2tr key, both signable here.
 * A test file routes the connected wallets through it with
 *
 * ```ts
 * vi.mock('../../src/core/providers.ts', async importOriginal => {
 *   const { mockSplitProviders } = await import('./helpers/split-wallet.ts')
 *   return mockSplitProviders(await importOriginal())
 * })
 * ```
 *
 * then connects a local wallet with {@link WIF} and calls {@link enableSplit}.
 */
export const split = {
  on: false,
  payment: null as any,
  ordinals: null as any,
  sign: null as any,
}

export function mockSplitProviders<
  T extends {
    getPaymentWallet: () => unknown
    getOrdinalsWallet: () => unknown
    getSignFn: (provider: any) => unknown
  },
>(actual: T): T {
  return {
    ...actual,
    getPaymentWallet: () => (split.on ? split.payment : actual.getPaymentWallet()),
    getOrdinalsWallet: () => (split.on ? split.ordinals : actual.getOrdinalsWallet()),
    getSignFn: (provider: Parameters<T['getSignFn']>[0]) =>
      split.on ? split.sign : actual.getSignFn(provider),
  }
}

// Fixed testnet keys (see local-wallet.test.ts). Never use for real funds.
export const WIF = 'cN9spWsvaxA8taS7DFMxnk1yJD2gaF2PX1npuTpy3vuZFJdwavaw'
export const PAYER = 'tb1ql3e9pgs3mmwuwrh95fecme0s0qtn28804khrk8'

// The mock factory loads this module before the kit, so it sets up the ECC library itself.
bitcoin.initEccLib(tinysecp)
const net = bitcoin.networks.testnet
const ecpair = ECPairFactory(tinysecp)
const paymentKey = ecpair.fromWIF(WIF, net)
const ordinalsKey = ecpair.fromPrivateKey(Buffer.alloc(32, 7), { network: net })
const ordinalsXOnly = Buffer.from(tinysecp.xOnlyPointFromPoint(ordinalsKey.publicKey))
const ordinalsTweaked = ordinalsKey.tweak(bitcoin.crypto.taggedHash('TapTweak', ordinalsXOnly))
export const ORDINALS = bitcoin.payments.p2tr({
  internalPubkey: ordinalsXOnly,
  network: net,
}).address!

export const payerScript = bitcoin.address.toOutputScript(PAYER, net)
export const ordinalsScript = bitcoin.address.toOutputScript(ORDINALS, net)

export const SAME_ADDRESS = 'Payment and ordinals addresses are the same; nothing to move'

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

/** Splits the connected wallet into the payment and ordinals keys above. */
export function enableSplit(sign: SignFunction = splitSign): void {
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
  split.sign = sign
}

export function disableSplit(): void {
  split.on = false
}

/** A previous transaction whose output 0 pays `value` to `script`. */
export function prevTxHex(script: Buffer, value: number): string {
  const tx = new bitcoin.Transaction()
  tx.addInput(Buffer.alloc(32, 9), 0)
  tx.addOutput(script, value)
  return tx.toHex()
}

/** An indexer UTXO at output 0 of `txid` on `address`, carrying `inscriptions` as `[id, offset]`. */
export function apiUtxo(
  address: string,
  txid: string,
  value: number,
  inscriptions: [id: string, offset: number][] = []
) {
  const script = bitcoin.address.toOutputScript(address, net)
  return {
    utxo: `${txid}:0`,
    txid,
    vout: 0,
    value,
    script_type: script.length === 22 ? 'witness_v0_keyhash' : 'witness_v1_taproot',
    script: script.toString('hex'),
    address,
    amounts: null,
    block_height: 1,
    inscription_ids: inscriptions.length ? inscriptions.map(([id]) => id) : null,
    rune_ids: null,
    satpoints: inscriptions.length ? inscriptions.map(([, o]) => `${txid}:0:${o}`) : null,
    txfee: null,
    vsize: null,
  }
}

export interface ChainFixture {
  /** Cardinal UTXOs per address; the cardinal route serves these only. */
  cardinal: Record<string, unknown[]>
  /** Inscription-bearing UTXOs per address; the ordinal route serves these only. */
  ordinal: Record<string, unknown[]>
  /** Raw previous transactions by txid. */
  prevTx: Record<string, string>
}

/**
 * Stubs `fetch` with an indexer that serves `fixture`, accepts every transaction in the mempool
 * test and records each broadcast's transaction hexes in the returned array.
 */
export function stubChain(fixture: ChainFixture): string[][] {
  const broadcasts: string[][] = []
  const json = (data: unknown) => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => data,
  })
  const notFound = () => ({
    ok: false,
    status: 404,
    statusText: 'Not Found',
    json: async () => ({}),
    text: async () => '',
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string | URL, opts?: any) => {
      const u = String(url)
      const tail = (route: string) => u.split(route)[1]!.split(/[?/]/)[0]!
      if (u.includes('/cardinal_utxos/'))
        return json({ data: fixture.cardinal[tail('/cardinal_utxos/')] ?? [] })
      if (u.includes('/ordinal_utxos/'))
        return json({ data: fixture.ordinal[tail('/ordinal_utxos/')] ?? [] })
      if (u.includes('/inscription_utxo/')) return notFound()
      if (u.includes('/gettxhex/')) return json(fixture.prevTx[tail('/gettxhex/')] ?? '')
      if (u.includes('/testmempoolaccept')) {
        const n = JSON.parse(opts.body).txhexes?.length ?? 1
        return json(Array.from({ length: n }, () => ({ allowed: true })))
      }
      if (u.includes('/sendrawtransactions')) {
        const txhexes: string[] = JSON.parse(opts.body).txhexes
        broadcasts.push(txhexes)
        return json(txhexes.map(hex => bitcoin.Transaction.fromHex(hex).getId()))
      }
      return notFound()
    })
  )
  return broadcasts
}

export function inputsOf(tx: bitcoin.Transaction): string[] {
  return tx.ins.map(i => `${Buffer.from(i.hash).reverse().toString('hex')}:${i.index}`)
}

export function witnessHex(tx: bitcoin.Transaction): string {
  return tx.ins.flatMap(i => i.witness.map(w => w.toString('hex'))).join('')
}

/** The transactions of the single broadcast in `broadcasts`. */
export function onlyBroadcast(broadcasts: string[][]): bitcoin.Transaction[] {
  assert.equal(broadcasts.length, 1)
  return broadcasts[0]!.map(h => bitcoin.Transaction.fromHex(h))
}
