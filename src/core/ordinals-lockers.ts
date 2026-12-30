import type { SignPsbtRequest, SignResponse } from '../provider/api'
import type { WalletInfo } from '../types/wallet'
import type { CardinalUtxoInfo, OrdinalUtxoInfo } from './helpers'
import type { SendInscriptionsResult } from './send-inscriptions'
import type { SignProgressOptions } from './sign-progress'
import { Buffer } from 'node:buffer'
import * as ecc from '@bitcoinerlab/secp256k1'
import * as bitcoinjs from 'bitcoinjs-lib'
import { getBitcoinNetwork } from '../lib/bitcoin'
import { connectedWallets } from './brc20-send'
import {
  getCardinalUtxos,
  getOrdinalUtxos,
  txHexByIdCache,
  utxoOutputTypeFromOutputScript,
} from './helpers'
import {
  assertFeeRate,
  buildPsbtFromTx,
  buildTransactionMultiOutput,
  unsignedTxOnceSigned,
} from './mint'
import { assertActiveAccount, getOrdinalsWallet, getSignFn, getSignManyFn } from './providers'
import {
  assertInscriptionIds,
  buildInscriptionSend,
  MAX_INSCRIPTION_UTXOS,
  unsignedTxOf,
  validateAndBroadcast,
} from './send-inscriptions'
import { SignProgress } from './sign-progress'
import { isInscribed } from './used-inscriptions'

/**
 * The lock periods, in blocks: 6 (about an hour, for testing), then 1, 3, 6 and 12 months at 144
 * blocks a day. Each address has one lock address per period, so these are also the places
 * {@link getInscriptionLocks} looks.
 */
export const INSCRIPTION_LOCK_BLOCKS = [6, 4320, 12960, 25920, 52560] as const

export type InscriptionLockBlocks = (typeof INSCRIPTION_LOCK_BLOCKS)[number]

/** The BIP-341 point with no known private key, so only the lock script can spend a lock. */
const UNSPENDABLE_KEY = Buffer.from(
  '50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0',
  'hex'
)
const LEAF_VERSION = 0xc0

/** Fee rate of the unlock check, which is never broadcast. */
const UNLOCK_CHECK_FEE_RATE = 1

interface LockScript {
  blocks: number
  address: string
  /** The lock address's output script. */
  output: Buffer
  leaf: { leafVersion: number; script: Buffer; controlBlock: Buffer }
  /** The x-only key that signs the unlock: the taproot output key of the owner's address. */
  ownerKey: Buffer
}

/** One output on a lock address. */
export interface InscriptionLock {
  /** The locked output, `txid:vout`. */
  utxo: string
  /** Every inscription on the output. */
  inscriptionIds: string[]
  value: number
  lockBlocks: InscriptionLockBlocks
  lockAddress: string
  /** The height of the block that confirmed the lock, or `null` while it is unconfirmed. */
  confirmedHeight: number | null
  /** The first block height that can include the unlock, or `null` while the lock is unconfirmed. */
  unlockHeight: number | null
}

export interface LockInscriptionsResult extends SendInscriptionsResult {
  lockAddress: string
  lockBlocks: InscriptionLockBlocks
}

function assertLockBlocks(blocks: number): asserts blocks is InscriptionLockBlocks {
  if (!(INSCRIPTION_LOCK_BLOCKS as readonly number[]).includes(blocks))
    throw new Error(`lockBlocks must be one of ${INSCRIPTION_LOCK_BLOCKS.join(', ')}`)
}

/**
 * The lock script `<blocks> OP_CHECKSEQUENCEVERIFY OP_DROP <owner key> OP_CHECKSIG` as the only
 * spending path of a taproot output, the same output BRC2.0's `getLockedPkscript` precompile gives.
 */
function lockScript(address: string, blocks: number): LockScript {
  const network = getBitcoinNetwork()
  let owner: Buffer
  try {
    owner = bitcoinjs.address.toOutputScript(address, network)
  } catch {
    throw new Error(`Not a valid address on the current network: ${address}`)
  }
  if (utxoOutputTypeFromOutputScript(owner, network) !== 'witness_v1_taproot')
    throw new Error('Locking inscriptions needs a taproot address')
  const ownerKey = owner.subarray(2)
  const script = bitcoinjs.script.compile([
    bitcoinjs.script.number.encode(blocks),
    bitcoinjs.opcodes.OP_CHECKSEQUENCEVERIFY!,
    bitcoinjs.opcodes.OP_DROP!,
    ownerKey,
    bitcoinjs.opcodes.OP_CHECKSIG!,
  ])
  const payment = bitcoinjs.payments.p2tr({
    internalPubkey: UNSPENDABLE_KEY,
    scriptTree: { output: script },
    redeem: { output: script, redeemVersion: LEAF_VERSION },
    network,
  })
  return {
    blocks,
    address: payment.address!,
    output: payment.output!,
    leaf: {
      leafVersion: LEAF_VERSION,
      script,
      controlBlock: payment.witness![payment.witness!.length - 1]!,
    },
    ownerKey,
  }
}

/**
 * The address inscriptions of `address` are locked at for `lockBlocks`. An output there can be
 * spent only by `address`'s key, `lockBlocks` blocks after it confirms.
 *
 * @param address - A taproot address on the current network.
 * @param lockBlocks - One of {@link INSCRIPTION_LOCK_BLOCKS}.
 */
export function getInscriptionLockAddress(address: string, lockBlocks: number): string {
  assertLockBlocks(lockBlocks)
  return lockScript(address, lockBlocks).address
}

/**
 * Lists the inscriptions locked by an address, over every period in
 * {@link INSCRIPTION_LOCK_BLOCKS}, soonest unlock first and unconfirmed locks last. It reads the
 * lock addresses from the chain provider, so it finds locks made anywhere with the same script.
 *
 * @param address - The taproot address that owns the locks; the connected ordinals address when
 *   left out.
 */
export async function getInscriptionLocks(address?: string): Promise<InscriptionLock[]> {
  const owner = address ?? getOrdinalsWallet()?.address
  if (!owner) throw new Error('Ordinals wallet not found')
  const perPeriod = await Promise.all(
    INSCRIPTION_LOCK_BLOCKS.map(async lockBlocks => {
      const lockAddress = lockScript(owner, lockBlocks).address
      return (await getOrdinalUtxos(lockAddress)).map((u): InscriptionLock => {
        const confirmedHeight = u.block_height ?? null
        return {
          utxo: u.utxo,
          inscriptionIds: [...u.inscription_ids],
          value: u.value,
          lockBlocks,
          lockAddress,
          confirmedHeight,
          unlockHeight: confirmedHeight === null ? null : confirmedHeight + lockBlocks,
        }
      })
    })
  )
  return perPeriod
    .flat()
    .sort(
      (a, b) =>
        (a.unlockHeight ?? Number.MAX_SAFE_INTEGER) - (b.unlockHeight ?? Number.MAX_SAFE_INTEGER)
    )
}

interface LockedSpend {
  utxo: string
  value: number
  lock: LockScript
}

/** Builds the transaction that returns each locked output, at its exact value, to its owner. */
async function buildUnlock(
  spends: LockedSpend[],
  cardinalUtxos: CardinalUtxoInfo[],
  payerWallet: WalletInfo,
  holderWallet: WalletInfo,
  feeRate: number
) {
  const lockedUtxos = spends.map(s => ({
    utxo: s.utxo,
    value: s.value,
    script_type: 'witness_v1_taproot' as const,
    wallet: holderWallet,
    tapLeafScript: [s.lock.leaf],
    witnessUtxoScript: s.lock.output,
    sequence: s.lock.blocks,
  }))
  const built = buildTransactionMultiOutput(
    cardinalUtxos,
    lockedUtxos,
    payerWallet,
    spends.map(() => holderWallet),
    spends.map(s => s.value),
    payerWallet,
    feeRate
  )
  const psbt = await buildPsbtFromTx(built.tx, cardinalUtxos, payerWallet, lockedUtxos)
  const request: SignPsbtRequest = {
    unsignedPsbtHex: psbt.toHex(),
    paymentAddr: payerWallet.addr!,
    ordAddr: holderWallet.addr!,
    ordAddrIdxes: spends.map((_, i) => i),
    // The lock script holds the owner's tweaked key. Naming any input here turns tweaking off for
    // the unnamed ones, so taproot payment inputs are named too.
    useTweakSignerIdxes: psbt.data.inputs.flatMap((input, i) =>
      input.tapLeafScript || input.tapInternalKey ? [i] : []
    ),
  }
  return { psbt, request, feeSats: built.tx_fee, vouts: built.output_index }
}

function leafHash(script: Buffer): Buffer {
  return bitcoinjs.crypto.taggedHash(
    'TapLeaf',
    Buffer.concat([Buffer.from([LEAF_VERSION, script.length]), script])
  )
}

/**
 * Whether input 0 of `signedTx` spends the lock output through its script, with the lock's
 * relative timelock and a valid signature by the owner.
 */
function isUnlockSigned(
  signedTx: bitcoinjs.Transaction,
  unlockPsbt: bitcoinjs.Psbt,
  lock: LockScript
): boolean {
  if (signedTx.getId() !== (unsignedTxOnceSigned(unlockPsbt) ?? signedTx).getId()) return false
  const input = signedTx.ins[0]
  if (!input || input.sequence !== lock.blocks || signedTx.version < 2) return false
  const [signature, script, controlBlock] = input.witness
  if (input.witness.length !== 3 || !signature || !script || !controlBlock) return false
  if (!script.equals(lock.leaf.script) || !controlBlock.equals(lock.leaf.controlBlock)) return false
  if (signature.length !== 64 && signature.length !== 65) return false
  const prevouts = unlockPsbt.data.inputs.map((prev, i) => {
    if (prev.witnessUtxo) return prev.witnessUtxo
    const tx = bitcoinjs.Transaction.fromBuffer(prev.nonWitnessUtxo!)
    return tx.outs[signedTx.ins[i]!.index]!
  })
  const hashType = signature.length === 65 ? signature[64]! : bitcoinjs.Transaction.SIGHASH_DEFAULT
  const hash = signedTx.hashForWitnessV1(
    0,
    prevouts.map(o => o.script),
    prevouts.map(o => o.value),
    hashType,
    leafHash(lock.leaf.script)
  )
  return ecc.verifySchnorr(hash, lock.ownerKey, signature.subarray(0, 64))
}

/**
 * Builds the unlock check: an unlock of the lock transaction's first output, paid from the BTC the
 * lock leaves at the payment address.
 */
async function buildUnlockCheck(
  lockTx: bitcoinjs.Transaction,
  lockValue: number,
  lock: LockScript,
  cardinalUtxos: CardinalUtxoInfo[],
  payerWallet: WalletInfo,
  holderWallet: WalletInfo
) {
  const lockTxId = lockTx.getId()
  txHexByIdCache[lockTxId] = lockTx.toHex()
  const spent = new Set(
    lockTx.ins.map(i => `${Buffer.from(i.hash).reverse().toString('hex')}:${i.index}`)
  )
  const change = lockTx.outs.flatMap((o, vout): CardinalUtxoInfo[] =>
    o.script.equals(payerWallet.outputScript)
      ? [
          {
            txid: lockTxId,
            vout,
            value: o.value,
            utxo: `${lockTxId}:${vout}`,
            script_type: utxoOutputTypeFromOutputScript(o.script, getBitcoinNetwork()),
          },
        ]
      : []
  )
  const funds = [...cardinalUtxos.filter(u => !spent.has(u.utxo) && !isInscribed(u)), ...change]
  try {
    return await buildUnlock(
      [{ utxo: `${lockTxId}:0`, value: lockValue, lock }],
      funds,
      payerWallet,
      holderWallet,
      UNLOCK_CHECK_FEE_RATE
    )
  } catch (e) {
    if (e instanceof Error && /^Not enough funds|cannot pay the fee/.test(e.message))
      throw new Error(
        'Not enough funds: the payment address needs some BTC left after the lock to check that the wallet can sign the unlock'
      )
    throw e
  }
}

export interface LockInscriptionsOptions extends SignProgressOptions {
  /**
   * The outputs (`txid:vout`) the inscriptions were checked on. The lock is refused when an
   * inscription sits on any other output, so what was checked is exactly what gets locked.
   */
  utxos?: string[]
}

/**
 * Refuses outputs outside `expected`, unconfirmed ones, whose other contents the chain provider
 * may not know yet, and ones whose lock would take runes along with the inscriptions.
 */
function assertLockable(utxo: OrdinalUtxoInfo, expected?: string[]): void {
  if (expected && !expected.includes(utxo.utxo))
    throw new Error(`An inscription has moved to ${utxo.utxo}; check it again before locking`)
  if (utxo.block_height === null)
    throw new Error(`Inscription UTXO ${utxo.utxo} is not confirmed yet`)
  if (utxo.rune_ids && utxo.rune_ids.length > 0)
    throw new Error(`Inscription UTXO ${utxo.utxo} also holds runes; move them out first`)
}

/**
 * Locks inscriptions held at the connected taproot ordinals address for `lockBlocks` blocks from
 * the block that confirms the lock. Nobody, the owner included, can move them before then. Each
 * inscription UTXO moves whole to an output of the same value on the owner's lock address, and
 * cardinal UTXOs of the payment address pay the fee.
 *
 * The lock is broadcast only after the wallet has also signed an unlock of it and that signature
 * verifies, so a wallet that cannot sign the unlock never locks anything. The unlock is discarded.
 * Both are signed in one wallet prompt when the wallet signs batches, and in two otherwise.
 *
 * Moving an unused BRC-20 transfer inscription executes the transfer, so locking one sends its
 * tokens to the lock address, and unlocking the inscription does not return them. Check the
 * inscriptions for unused transfers before calling this.
 *
 * @param inscriptionIds - The inscriptions to lock, on at most {@link MAX_INSCRIPTION_UTXOS} UTXOs.
 * @param lockBlocks - One of {@link INSCRIPTION_LOCK_BLOCKS}.
 * @param feeRate - Fee rate in sat/vB.
 * @param dryRun - Builds the lock and its unlock check without signing or broadcasting.
 * @param options - `utxos` pins the outputs the lock may spend, and `onSignRequest` is called before
 *   each wallet prompt.
 * @throws When the ordinals address is not taproot, an inscription UTXO is unconfirmed, holds runes
 *   or is not in `options.utxos`, the wallet's unlock signature does not verify, no BTC is left to
 *   build the unlock check, or for the reasons `sendInscriptions` gives.
 */
export async function lockInscriptions(
  inscriptionIds: string[],
  lockBlocks: number,
  feeRate: number,
  dryRun: boolean,
  options: LockInscriptionsOptions = {}
): Promise<LockInscriptionsResult> {
  assertInscriptionIds(inscriptionIds)
  assertLockBlocks(lockBlocks)
  if (typeof dryRun !== 'boolean') throw new Error('dryRun must be a boolean')
  assertFeeRate(feeRate)

  const { provider, payerWallet, holderWallet } = connectedWallets()
  const payerAddress = payerWallet.addr!
  const ordinalsAddress = holderWallet.addr!
  const lock = lockScript(ordinalsAddress, lockBlocks)
  const { psbt, feeSats, outputs, cardinalUtxos } = await buildInscriptionSend(
    inscriptionIds,
    lock.address,
    feeRate,
    payerWallet,
    holderWallet,
    utxo => assertLockable(utxo, options.utxos)
  )
  const buildCheck = (lockTx: bitcoinjs.Transaction) =>
    buildUnlockCheck(lockTx, outputs[0]!.value, lock, cardinalUtxos, payerWallet, holderWallet)
  const result = { feeSats, outputs, lockAddress: lock.address, lockBlocks }

  // The lock with the txid signing gives it, or null when signing changes the txid.
  const predicted = unsignedTxOnceSigned(psbt)
  if (dryRun) {
    if (predicted) await buildCheck(predicted)
    const unsigned = unsignedTxOf(psbt)
    return { txId: (predicted ?? unsigned).getId(), txHex: unsigned.toHex(), ...result }
  }

  await assertActiveAccount(provider, payerAddress)
  const lockRequest: SignPsbtRequest = {
    unsignedPsbtHex: psbt.toHex(),
    paymentAddr: payerAddress,
    ordAddr: ordinalsAddress,
    ordAddrIdxes: outputs.map((_, i) => i),
  }
  const signMany = predicted ? getSignManyFn(provider) : null
  const progress = new SignProgress(options, signMany ? 1 : 2)

  let signedLock: SignResponse | undefined
  let signedCheck: SignResponse | undefined
  let check: Awaited<ReturnType<typeof buildCheck>>
  if (signMany) {
    check = await buildCheck(predicted!)
    ;[signedLock, signedCheck] = await progress.wrapMany(signMany)([lockRequest, check.request])
  } else {
    // Building the check first refuses a lock that leaves no BTC for it before any prompt.
    if (predicted) await buildCheck(predicted)
    const sign = progress.wrap(getSignFn(provider))
    signedLock = await sign(
      lockRequest.unsignedPsbtHex,
      payerAddress,
      ordinalsAddress,
      lockRequest.ordAddrIdxes
    )
    check = await buildCheck(bitcoinjs.Transaction.fromHex(signedLock.signedTxHex))
    signedCheck = await sign(
      check.request.unsignedPsbtHex,
      payerAddress,
      ordinalsAddress,
      check.request.ordAddrIdxes,
      check.request.useTweakSignerIdxes
    )
  }
  if (!signedLock || !signedCheck) throw new Error('The wallet returned too few signed txs.')

  if (predicted && signedLock.txId !== predicted.getId())
    throw new Error('The wallet changed the lock tx while signing; nothing was broadcast.')
  if (!isUnlockSigned(bitcoinjs.Transaction.fromHex(signedCheck.signedTxHex), check.psbt, lock))
    throw new Error(
      'This wallet did not produce a valid unlock signature, so nothing was locked or broadcast.'
    )

  await validateAndBroadcast(signedLock.signedTxHex, 'Inscription lock')
  return { txId: signedLock.txId, txHex: signedLock.signedTxHex, ...result }
}

/**
 * Returns expired locks of the connected taproot ordinals address to that address, in one
 * transaction. Each locked output becomes an output of the same value, so every inscription keeps
 * its sat offset, and cardinal UTXOs of the payment address pay the fee. Locks of different periods
 * can be unlocked together.
 *
 * @param utxos - The `utxo` of each {@link InscriptionLock} to unlock, at most
 *   {@link MAX_INSCRIPTION_UTXOS}.
 * @param feeRate - Fee rate in sat/vB.
 * @param dryRun - Builds the transaction without signing or broadcasting it. It does not check that
 *   the locks have expired.
 * @throws When a UTXO is not one of the address's locks, a lock has not expired, or the payment
 *   address cannot pay the fee.
 */
export async function unlockInscriptions(
  utxos: string[],
  feeRate: number,
  dryRun: boolean
): Promise<SendInscriptionsResult> {
  if (!Array.isArray(utxos) || utxos.length === 0) throw new Error('utxos must not be empty')
  if (typeof dryRun !== 'boolean') throw new Error('dryRun must be a boolean')
  assertFeeRate(feeRate)
  const wanted = [...new Set(utxos)]
  if (wanted.length > MAX_INSCRIPTION_UTXOS)
    throw new Error(`At most ${MAX_INSCRIPTION_UTXOS} inscription UTXOs per transaction`)

  const { provider, payerWallet, holderWallet } = connectedWallets()
  const payerAddress = payerWallet.addr!
  const ordinalsAddress = holderWallet.addr!
  const locks = await getInscriptionLocks(ordinalsAddress)
  const selected = wanted.map(utxo => {
    const lock = locks.find(l => l.utxo === utxo)
    if (!lock) throw new Error(`${utxo} is not locked by ${ordinalsAddress}`)
    return lock
  })

  const { psbt, request, feeSats, vouts } = await buildUnlock(
    selected.map(l => ({
      utxo: l.utxo,
      value: l.value,
      lock: lockScript(ordinalsAddress, l.lockBlocks),
    })),
    await getCardinalUtxos(payerAddress),
    payerWallet,
    holderWallet,
    feeRate
  )
  const outputs = selected.map((l, i) => ({
    utxo: l.utxo,
    inscriptionIds: l.inscriptionIds,
    vout: vouts[i]!,
    value: l.value,
  }))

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
    request.unsignedPsbtHex,
    payerAddress,
    ordinalsAddress,
    request.ordAddrIdxes,
    request.useTweakSignerIdxes
  )
  try {
    await validateAndBroadcast(signed.signedTxHex, 'Inscription unlock')
  } catch (e) {
    if (e instanceof Error && e.message.includes('non-BIP68-final'))
      throw new Error('A selected lock has not expired yet')
    throw e
  }
  return { txId: signed.txId, txHex: signed.signedTxHex, feeSats, outputs }
}
