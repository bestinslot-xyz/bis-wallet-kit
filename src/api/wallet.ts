import type { WalletInfo } from '../types/wallet'

// Shared wallet surface, present in both the browser and server builds. The
// connection method differs per flavour and is added by the entry-specific
// wallet modules: `wallet.browser.ts` adds the modal connect/disconnect,
// `wallet.node.ts` adds connectLocalWallet.
export {
  getAllBalanceDetails,
  getCardinalBalance,
  getCardinalBalances,
  getEndpoints,
  // Time-locked inscriptions: only the owner's taproot key can spend a lock, and only once its
  // period has passed since it confirmed.
  getInscriptionLockAddress,
  getInscriptionLocks,
  getOrdinalsWallet,
  getPaymentWallet,
  getProviders,
  getSession,
  INSCRIPTION_LOCK_BLOCKS,
  isSwitchingNetwork,
  lockInscriptions,
  sendBTC,
  sendInscription,
  // Many inscriptions in one transaction; sat order is preserved because each output carries its
  // input's exact value in the same position. Moving an unused BRC-20 transfer inscription executes
  // the transfer, so the tokens arrive as the target address's available balance and the
  // inscription becomes used.
  sendInscriptions,
  setEndpoints,
  setNetwork,
  setProviders,
  signMessage,
  signMessageLocalVerify,
  signMessageLocalVerifyDeterministic,
  subscribeToAccountChanges,
  subscribeToSessionChanges,
  unlockInscriptions,
  WalletAccountChangedError,
} from '../core/bis' // Export all wallet-related functions from the core BIS module
export type {
  AccountChangeEvent,
  CardinalBalances,
  Endpoints,
  EndpointsConfig,
  InscriptionLock,
  InscriptionLockBlocks,
  LockInscriptionsOptions,
  LockInscriptionsResult,
  NetworkProviders,
  ProvidersConfig,
  SendInscriptionsResult,
  SessionChangeEvent,
} from '../core/bis'

// Re-export wallet-related types
export type { WalletInfo }
export { getNetwork } from '../core/store-network' // Read the currently selected network (mirror of setNetwork)
export type {
  BISNetwork,
  BISSession,
  BISWallet,
  BISWalletProvider,
  BISWalletPurpose,
} from '../types/common'
export type { SendInscriptionResult } from '../types/inscription'
