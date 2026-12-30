import type { BISWalletPurpose } from '../types/common'
import type { SendInscriptionResult } from '../types/inscription'
import type { WalletInfo } from '../types/wallet'
import {
  sendInscriptionAll,
  sendInscriptionInPaymentWalletToOpReturnAll,
  sendInscriptionToOpReturnAll,
} from './mint'
import { getSignFn } from './providers'
import { getWalletInfo } from './store'

export { getProviders, setProviders } from './chain-providers'
export type { NetworkProviders, ProvidersConfig } from './chain-providers'
export { getAllBalanceDetails, getCardinalBalance, getCardinalBalances } from './helpers'
export type { CardinalBalances } from './helpers'
export {
  getInscriptionLockAddress,
  getInscriptionLocks,
  INSCRIPTION_LOCK_BLOCKS,
  lockInscriptions,
  unlockInscriptions,
} from './ordinals-lockers'
export type {
  InscriptionLock,
  InscriptionLockBlocks,
  LockInscriptionsOptions,
  LockInscriptionsResult,
} from './ordinals-lockers'
export {
  getOrdinalsWallet,
  getPaymentWallet,
  isSwitchingNetwork,
  sendBTC,
  signMessage,
  signMessageLocalVerify,
  signMessageLocalVerifyDeterministic,
  subscribeToAccountChanges,
  subscribeToSessionChanges,
  WalletAccountChangedError,
} from './providers'
export type { AccountChangeEvent, SessionChangeEvent } from './providers'
/**
 * Sends many inscriptions in one transaction. Sat order is preserved: each inscription UTXO is an
 * input, and the output at its position carries that input's exact value to the target, so every
 * inscription lands at the target on the same sat offset it had. See `sendInscriptions` in
 * `./send-inscriptions` for parameters.
 */
export { sendInscriptions } from './send-inscriptions'
export type { SendInscriptionsResult } from './send-inscriptions'
export { getWalletInfo as getSession } from './store'
export { getEndpoints, getNetwork, setEndpoints, setNetwork } from './store-network'
export type { Endpoints, EndpointsConfig } from './store-network'

/**
 * Sends an inscription to a target wallet with the specified postage, fee rate, and dry run option. The function determines the appropriate method for sending the inscription based on the target wallet's properties and the specified wallet type. It uses the provided signing function to sign the necessary transactions for sending the inscription.
 *
 * @param inscriptionId - The ID of the inscription to be sent.
 * @param targetWallet - An object containing information about the target wallet, including its address and whether it is an OP_RETURN wallet.
 * @param feeRate - The fee rate in satoshis per virtual byte to be used for the transaction.
 * @param postage - The amount of postage in satoshis to be included in the transaction for sending the inscription.
 * @param dryRun - A boolean indicating whether to perform a dry run of the transaction, which will return the transaction details without broadcasting it to the network.
 * @param walletType - An optional parameter specifying the type of wallet to use for sending the inscription, which can affect the method used for sending. If not provided, the function will determine the method based on the target wallet's properties.
 * @returns A promise that resolves with the result of the send operation, which may include transaction details or an error if the operation fails.
 * @throws Will throw an error if there is no wallet currently connected, if the target wallet type is unsupported, or if there is an issue with the signing function.
 * @remarks The function uses different methods for sending the inscription based on whether the target wallet is an OP_RETURN wallet and the specified wallet type. It also ensures that a wallet is currently connected before attempting to send the inscription.
 */
export async function sendInscription(
  inscriptionId: string,
  targetWallet: WalletInfo,
  feeRate: number,
  postage: number | null,
  dryRun: boolean,
  walletType?: BISWalletPurpose
): Promise<SendInscriptionResult> {
  const currentWalletInfo = getWalletInfo()
  if (!currentWalletInfo) {
    throw new Error('No wallet connected')
  }

  const signFn = getSignFn(currentWalletInfo.provider)

  if (targetWallet.isOpReturn) {
    if (!walletType || walletType === 'ordinals') {
      return await sendInscriptionToOpReturnAll(
        inscriptionId,
        targetWallet,
        postage,
        feeRate,
        dryRun,
        signFn
      )
    } else if (walletType === 'payment') {
      return await sendInscriptionInPaymentWalletToOpReturnAll(
        inscriptionId,
        targetWallet,
        postage,
        feeRate,
        dryRun,
        signFn
      )
    }
  }
  if (!walletType || walletType === 'ordinals') {
    return await sendInscriptionAll(inscriptionId, targetWallet, postage, feeRate, dryRun, signFn)
  } else {
    throw new Error(`Unsupported wallet type: ${walletType}`)
  }
}
