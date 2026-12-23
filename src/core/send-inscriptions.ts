import type { Buffer } from 'node:buffer'
import type { OrdinalUtxoInfo } from './helpers'
import type { InscriptionHolder } from './mint'
import * as bitcoinjs from 'bitcoinjs-lib'
import { WalletInfo } from '../types/wallet'
import { assertRecipient, connectedWallets } from './brc20-send'
import { broadcastTxes, getCardinalUtxos, getInscriptionUtxo, validateTxes } from './helpers'
import {
  assertFeeRate,
  buildPsbtFromTx,
  buildTransactionMultiOutput,
  getDustValue,
  unsignedTxOnceSigned,
} from './mint'
import { assertActiveAccount, getSignFn } from './providers'

/** Most inscription UTXOs one `sendInscriptions` transaction spends. */
export const MAX_INSCRIPTION_UTXOS = 50

const INSCRIPTION_ID = /^[0-9a-f]{64}i\d+$/

export interface SendInscriptionsResult {
  /**
   * The transaction's id. On a dry run, the id the signed transaction takes when every input is
   * SegWit, nested SegWit or taproot, and the unsigned transaction's id otherwise.
   */
  txId: string
  /** Unsigned on a dry run. */
  txHex: string
  feeSats: number
  /**
   * One per spent inscription UTXO, in input order: the UTXO, every inscription it carries
   * (requested or not), and the output that receives them.
   */
  outputs: { utxo: string; inscriptionIds: string[]; vout: number; value: number }[]
}

/**
 * Sends inscriptions held at one connected address to `targetAddress` in one transaction. The
 * inscription UTXOs are inputs `0..n-1` in the order their first id appears in `inscriptionIds`,
 * and output `i` pays `targetAddress` exactly input `i`'s value, so every sat, and every
 * inscription on it, lands in the output at its input's position. Cardinal UTXOs of the payment
 * address follow them and pay the fee, and change returns to the payment address. Moving an
 * unused BRC-20 transfer inscription executes the transfer, so the tokens arrive as the target
 * address's available balance and the inscription becomes used.
 *
 * @param inscriptionIds - The inscriptions to send. Ids on one UTXO spend it once, and the UTXO
 *   moves whole, with any other inscription it carries.
 * @param targetAddress - The address that receives the inscriptions.
 * @param feeRate - Fee rate in sat/vB.
 * @param dryRun - Builds the transaction without signing or broadcasting it.
 * @param walletType - The connected address that holds the inscriptions: `'ordinals'` (default),
 *   or `'payment'` for a wallet with separate payment and ordinals addresses, whose payment key
 *   then signs every input.
 * @throws When `inscriptionIds` is empty or holds a malformed id, an id is not held at the
 *   source address, the wallet's active account is no longer the payment address
 *   (`WalletAccountChangedError`, checked before signing), the inscriptions sit on more than
 *   {@link MAX_INSCRIPTION_UTXOS} UTXOs, an inscription UTXO's value is below the target's dust
 *   limit, the payment address cannot pay the fee, or `walletType` is `'payment'` on a wallet that
 *   uses one address for both.
 */
export async function sendInscriptions(
  inscriptionIds: string[],
  targetAddress: string,
  feeRate: number,
  dryRun: boolean,
  walletType: InscriptionHolder = 'ordinals'
): Promise<SendInscriptionsResult> {
  assertInscriptionIds(inscriptionIds)
  if (walletType !== 'ordinals' && walletType !== 'payment')
    throw new Error("walletType must be 'ordinals' or 'payment'")
  if (typeof dryRun !== 'boolean') throw new Error('dryRun must be a boolean')
  assertFeeRate(feeRate)
  assertRecipient(targetAddress)

  const { provider, payerWallet, holderWallet } = connectedWallets(walletType)
  const sourceAddress = holderWallet.addr!
  const payerAddress = payerWallet.addr!
  const { psbt, feeSats, outputs } = await buildInscriptionSend(
    inscriptionIds,
    targetAddress,
    feeRate,
    payerWallet,
    holderWallet
  )

  if (dryRun) {
    const unsigned = unsignedTxOf(psbt)
    return {
      txId: (unsignedTxOnceSigned(psbt) ?? unsigned).getId(),
      txHex: unsigned.toHex(),
      feeSats,
      outputs,
    }
  }

  await assertActiveAccount(provider, payerAddress)
  const signed = await getSignFn(provider)(
    psbt.toHex(),
    payerAddress,
    sourceAddress,
    walletType === 'payment' ? [] : outputs.map((_, i) => i)
  )
  await validateAndBroadcast(signed.signedTxHex, 'Inscription send')

  return { txId: signed.txId, txHex: signed.signedTxHex, feeSats, outputs }
}

export function assertInscriptionIds(inscriptionIds: string[]): void {
  if (!Array.isArray(inscriptionIds)) throw new Error('inscriptionIds must be an array')
  if (inscriptionIds.length === 0) throw new Error('inscriptionIds must not be empty')
  for (const id of inscriptionIds) {
    if (typeof id !== 'string' || !INSCRIPTION_ID.test(id))
      throw new Error(`Invalid inscription id: ${id}`)
  }
}

/** The PSBT's transaction, with the input sequences signing keeps. */
export function unsignedTxOf(psbt: bitcoinjs.Psbt): bitcoinjs.Transaction {
  return bitcoinjs.Transaction.fromBuffer(
    (psbt.data.globalMap.unsignedTx as unknown as { toBuffer: () => Buffer }).toBuffer()
  )
}

/** Broadcasts a signed transaction once `testmempoolaccept` allows it. */
export async function validateAndBroadcast(txHex: string, label: string): Promise<void> {
  const verdicts = await validateTxes([txHex])
  if (verdicts == null)
    throw new Error(`${label} validation failed (testmempoolaccept request failed)`)
  for (const verdict of verdicts) {
    if (!verdict.allowed) throw new Error(verdict['reject-reason'])
  }
  if ((await broadcastTxes([txHex])) == null) throw new Error('Broadcast request failed')
}

/**
 * Builds the unsigned transaction of {@link sendInscriptions}. `checkUtxo` sees every inscription
 * UTXO before the build and throws to refuse one.
 */
export async function buildInscriptionSend(
  inscriptionIds: string[],
  targetAddress: string,
  feeRate: number,
  payerWallet: WalletInfo,
  holderWallet: WalletInfo,
  checkUtxo?: (utxo: OrdinalUtxoInfo) => void
) {
  const sourceAddress = holderWallet.addr!
  const target = new WalletInfo(false, null, targetAddress, null, null)
  const dust = getDustValue(target)

  // The inscription UTXOs, keyed by outpoint in the order their first id appears. The cap is
  // checked as each new UTXO arrives, so an oversized call stops before looking up the rest.
  const holdings = new Map<string, OrdinalUtxoInfo>()
  for (const id of inscriptionIds) {
    const utxo = await getInscriptionUtxo(sourceAddress, id)
    if (!utxo) throw new Error(`Inscription ${id} is not held at ${sourceAddress}`)
    const held = holdings.get(utxo.utxo)
    if (held) {
      // A provider's lookup may list only the inscription asked for.
      if (!held.inscription_ids.includes(id)) held.inscription_ids = [...held.inscription_ids, id]
      continue
    }
    holdings.set(utxo.utxo, utxo)
    if (holdings.size > MAX_INSCRIPTION_UTXOS)
      throw new Error(`At most ${MAX_INSCRIPTION_UTXOS} inscription UTXOs per transaction`)
  }
  // Each output carries its input's exact value, so that value must be spendable at the target.
  for (const u of holdings.values()) {
    if (u.value < dust)
      throw new Error(`Inscription UTXO ${u.utxo} is below the dust limit of ${targetAddress}`)
    checkUtxo?.(u)
  }

  const inscriptionUtxos = [...holdings.values()].map(u => ({
    utxo: u.utxo,
    value: u.value,
    script_type: u.script_type,
    wallet: holderWallet,
  }))
  const cardinalUtxos = (await getCardinalUtxos(payerWallet.addr!)).filter(
    u => !holdings.has(u.utxo)
  )

  const built = buildTransactionMultiOutput(
    cardinalUtxos,
    inscriptionUtxos,
    payerWallet,
    inscriptionUtxos.map(() => target),
    inscriptionUtxos.map(u => u.value),
    payerWallet,
    feeRate
  )
  const psbt = await buildPsbtFromTx(built.tx, cardinalUtxos, payerWallet, inscriptionUtxos)
  const outputs = [...holdings.values()].map((u, i) => ({
    utxo: u.utxo,
    inscriptionIds: [...u.inscription_ids],
    vout: built.output_index[i]!,
    value: u.value,
  }))

  return { psbt, feeSats: built.tx_fee, outputs, cardinalUtxos }
}
