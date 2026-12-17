import type { BISProvider, SignFunction, SignManyFunction } from '../provider/api'
import type { BISSession, BISWallet, BISWalletProvider, BISWalletPurpose } from '../types/common'
import { hasBrc20Rpc } from './chain-providers'
import { verifySignature, verifySignatureLocal } from './helpers'
import { clearWalletInfo, getWalletInfo, saveWalletInfo } from './store'

/**
 * Thrown before signing when the account active in the wallet extension differs from the
 * connected session (the user switched accounts inside the wallet after connecting). The stored
 * session is cleared when this is thrown; the app should prompt the user to reconnect.
 */
export class WalletAccountChangedError extends Error {
  readonly code = 'WALLET_ACCOUNT_CHANGED'

  /**
   * @param expectedAddress The address of the connected session.
   * @param accounts The addresses the wallet reports as active.
   */
  constructor(
    readonly expectedAddress: string,
    readonly accounts: string[]
  ) {
    super('Connected wallet account changed. Please reconnect.')
    this.name = 'WalletAccountChangedError'
  }
}

/**
 * Emitted when the wallet's active account no longer matches the connected session. The stored
 * session has already been cleared when listeners run.
 */
export interface AccountChangeEvent {
  provider: BISWalletProvider
  previousAddresses: string[]
  accounts: string[]
}

const accountListeners = new Set<(event: AccountChangeEvent) => void>()
let accountWatch: { provider: BISWalletProvider; unsubscribe: () => void } | null = null

/**
 * Registry of wallet providers, populated per build via `registerProvider`. The
 * browser build registers the extension wallets; the server build registers only
 * the local wallet. Keeping this empty by default means the core no longer
 * statically imports every provider (so each flavour only bundles what it needs).
 */
export const PROVIDERS: Partial<Record<BISWalletProvider, BISProvider>> = {}

/**
 * Registers a wallet provider implementation under its key. Build entries call
 * this at startup to populate the registry for their environment.
 *
 * @param name The provider key (e.g. 'unisat', 'local').
 * @param provider The provider implementation.
 */
export function registerProvider(name: BISWalletProvider, provider: BISProvider) {
  PROVIDERS[name] = provider
}

function requireProvider(provider: BISWalletProvider | undefined): BISProvider {
  if (!provider || !PROVIDERS[provider]) {
    throw new Error('Provider not found')
  }
  return PROVIDERS[provider]!
}

/**
 * Gets the list of wallets from the specified provider. The function checks if the provider is supported and then calls the corresponding getWallets function from the provider module to retrieve the list of wallets. If the provider is not supported or if there is an error while fetching the wallets, it throws an error with an appropriate message.
 *
 * @param provider The wallet provider for which to fetch the wallets. This should be one of the registered providers.
 *
 * @returns A promise that resolves to a BISSession object containing the provider, the list of wallets, and a null signature. The function also saves the wallet information to local storage for later use.
 * @throws An error if the provider is not supported or if there is an error while fetching the wallets, with a message indicating the reason for the failure.
 */
export async function getWallets(provider: BISWalletProvider): Promise<BISSession> {
  // Get wallets
  const wallets = await requireProvider(provider)
    .getWallets()
    .catch((err: any) => {
      console.error('Failed to get wallets.', err)

      throw new Error(err?.message || 'Failed to get wallets.')
    })

  if (!wallets) throw new Error('Failed to get wallets.')

  const resp: BISSession = {
    provider,
    wallets,
    signature: null,
  }

  // Save local storage
  saveWalletInfo(resp)
  watchAccounts()

  return resp
}

/**
 * Subscribes to account switches made inside the connected wallet extension (supported by
 * Unisat and OKX). When the wallet's active account stops matching the session, the kit clears
 * the stored session and calls the listener so the app can prompt a reconnect.
 *
 * @param listener Called with the provider, the session's previous addresses and the wallet's new accounts.
 * @returns An unsubscribe function that removes the listener.
 */
export function subscribeToAccountChanges(
  listener: (event: AccountChangeEvent) => void
): () => void {
  accountListeners.add(listener)
  watchAccounts()
  return () => {
    accountListeners.delete(listener)
  }
}

// Arms the account-change listener of the session's provider. Idempotent per
// provider, so it also runs before each signature to cover sessions restored
// from storage after a page reload.
function watchAccounts() {
  const providerName = getWalletInfo()?.provider
  if (accountWatch && accountWatch.provider === providerName) return

  accountWatch?.unsubscribe()
  accountWatch = null

  const impl = providerName ? PROVIDERS[providerName] : undefined
  if (!providerName || !impl?.onAccountsChanged) return

  accountWatch = {
    provider: providerName,
    unsubscribe: impl.onAccountsChanged(accounts => handleAccountsChanged(providerName, accounts)),
  }
}

/**
 * Emitted when the kit replaces or drops the session on its own around a network switch.
 * `switching` is true from the moment `setNetwork` asks the wallet to switch until the session
 * is settled; `session` is then the session on the new network, or null when the wallet could
 * not switch and the session was dropped.
 */
export interface SessionChangeEvent {
  session: BISSession | null
  switching: boolean
}

const sessionListeners = new Set<(event: SessionChangeEvent) => void>()
// Id of the network switch in progress, 0 when none; a newer switch supersedes an older one.
let switchSeq = 0
let activeSwitch = 0

/**
 * Subscribes to the session changes the kit makes on its own when the network changes: a wallet
 * that switches networks in place (Unisat) keeps its session, re-read under its address on the new
 * network.
 *
 * @param listener Called when a switch starts (`switching: true`) and when it settles.
 * @returns An unsubscribe function that removes the listener.
 */
export function subscribeToSessionChanges(
  listener: (event: SessionChangeEvent) => void
): () => void {
  sessionListeners.add(listener)
  return () => {
    sessionListeners.delete(listener)
  }
}

/**
 * True while the kit is moving the connected session to a newly selected network. The session
 * still holds the previous network's addresses until the switch settles.
 */
export function isSwitchingNetwork(): boolean {
  return activeSwitch !== 0
}

function notifySession(event: SessionChangeEvent) {
  for (const listener of sessionListeners) {
    try {
      listener(event)
    } catch (err) {
      console.error('Session change listener failed.', err)
    }
  }
}

/**
 * Moves the connected session to the selected network. For a provider that switches its network
 * in place (one with `checkNetwork`), the wallet is asked to switch and its accounts are read
 * again, and the session is saved with them. A wallet that refuses to switch has its session
 * dropped. Other providers are left as they are. `setNetwork` runs this; it is exported for tests.
 */
export async function refreshSessionForNetwork(): Promise<void> {
  const session = getWalletInfo()
  const impl = session ? PROVIDERS[session.provider] : undefined
  if (!session || !impl?.checkNetwork) return

  const id = ++switchSeq
  activeSwitch = id
  notifySession({ session, switching: true })
  const current = () => switchSeq === id && getWalletInfo()?.provider === session.provider

  try {
    await impl.checkNetwork()
    const wallets = await impl.getWallets()
    if (!current()) return
    const sameAddresses =
      wallets.length === session.wallets.length &&
      wallets.every((w, i) => w.address === session.wallets[i]?.address)
    const next: BISSession = {
      provider: session.provider,
      wallets,
      signature: sameAddresses ? session.signature : null,
    }
    saveWalletInfo(next)
    activeSwitch = 0
    notifySession({ session: next, switching: false })
  } catch (err) {
    if (!current()) return
    console.error('Wallet network switch failed.', err)
    clearWalletInfo()
    accountWatch?.unsubscribe()
    accountWatch = null
    activeSwitch = 0
    notifySession({ session: null, switching: false })
  } finally {
    // Settled without saving (the session was disconnected meanwhile): report what is stored.
    if (activeSwitch === id) {
      activeSwitch = 0
      notifySession({ session: getWalletInfo(), switching: false })
    }
  }
}

// An empty account list means the wallet cannot tell (e.g. it is locked), which is not a switch.
// During a network switch the wallet reports its account on the new network; the switch itself
// re-reads the session, so that is not an account switch either.
function handleAccountsChanged(provider: BISWalletProvider, accounts: string[]) {
  if (activeSwitch !== 0) return
  const session = getWalletInfo()
  if (!session || session.provider !== provider || accounts.length === 0) return
  if (session.wallets.some(wallet => accounts.includes(wallet.address))) return

  clearWalletInfo()
  accountWatch?.unsubscribe()
  accountWatch = null

  const event: AccountChangeEvent = {
    provider,
    previousAddresses: session.wallets.map(wallet => wallet.address),
    accounts,
  }
  for (const listener of accountListeners) {
    try {
      listener(event)
    } catch (err) {
      console.error('Account change listener failed.', err)
    }
  }
}

/**
 * Throws a WalletAccountChangedError when the wallet's active account differs from `address`.
 * Providers without a silent `getAccounts` are not checked. A failing `getAccounts` is left to
 * the signing call that follows, which reports the provider's own error.
 */
export async function assertActiveAccount(providerName: BISWalletProvider, address: string) {
  watchAccounts()

  const impl = requireProvider(providerName)
  if (!impl.getAccounts) return

  let accounts: string[]
  try {
    accounts = await impl.getAccounts()
  } catch {
    return
  }

  if (accounts.length > 0 && !accounts.includes(address)) {
    handleAccountsChanged(providerName, accounts)
    throw new WalletAccountChangedError(address, accounts)
  }
}

function getWallet(walletType: BISWalletPurpose): BISWallet | undefined {
  const walletInfo = getWalletInfo()

  if (!walletInfo) {
    console.error('Wallet not found.')

    return undefined
  }

  // A single-address session (any provider that connected with `purpose: 'all'`) serves every role.
  const wallets = walletInfo.wallets
  const wallet =
    wallets.find(wallet => wallet.purpose === 'all') ??
    wallets.find(wallet => wallet.purpose === walletType)

  if (!wallet) {
    console.error(`${walletType} wallet not found. Provider: ${walletInfo.provider}`)

    return undefined
  }

  return wallet
}

/**
 * Returns the currently connected ordinals wallet, or undefined if no ordinals wallet is connected. The function retrieves the wallet information from local storage and checks for a wallet with the purpose of 'ordinals'. If such a wallet is found, it is returned; otherwise, the function returns undefined.
 *
 * @returns The currently connected ordinals wallet, or undefined if no ordinals wallet is connected.
 */
export function getOrdinalsWallet(): BISWallet | undefined {
  return getWallet('ordinals')
}

/**
 * Returns the currently connected payment wallet, or undefined if no payment wallet is connected. The function retrieves the wallet information from local storage and checks for a wallet with the purpose of 'payment'. If such a wallet is found, it is returned; otherwise, the function returns undefined.
 *
 * @returns The currently connected payment wallet, or undefined if no payment wallet is connected.
 */
export function getPaymentWallet(): BISWallet | undefined {
  return getWallet('payment')
}

/**
 * Returns the sign function for the specified wallet provider from the registry.
 *
 * @param provider The wallet provider for which to get the sign function.
 * @returns The provider's sign function.
 * @throws An error if the provider is not registered.
 */
export function getSignFn(provider: BISWalletProvider): SignFunction {
  const impl = PROVIDERS[provider]
  if (!impl) {
    throw new Error('Unknown provider')
  }

  return impl.sign
}

/**
 * Returns the specified provider's function for signing several PSBTs in one wallet prompt, or
 * null when the provider or its installed wallet has none.
 *
 * @param provider The wallet provider.
 * @returns The provider's batch sign function, or null.
 */
export function getSignManyFn(provider: BISWalletProvider): SignManyFunction | null {
  return PROVIDERS[provider]?.getSignMany?.() ?? null
}

/**
 * Verifies a wallet's BIP-322 signature with the BRC2.0 chain's own verifier, through the network's
 * BRC2.0 RPC provider, so a signature that passes is one the chain accepts. On a network with no
 * BRC2.0 RPC, nothing on-chain checks the signature, and the bundled bip322-js verifier decides.
 *
 * @param message The signed message.
 * @param signatureHex The signature, hex encoded.
 * @param address The address that signed.
 * @returns Whether the signature is valid.
 */
async function verifyWalletSignature(
  message: string,
  signatureHex: string,
  address: string
): Promise<boolean> {
  if (hasBrc20Rpc()) {
    return verifySignature(message, signatureHex, address)
  }
  try {
    return verifySignatureLocal(message, signatureHex, address)
  } catch {
    return false
  }
}

/**
 * Signs a message using the currently connected wallet provider, then verifies its BIP-322
 * signature. Returns the signature, or throws if signing or verification fails.
 *
 * @param message The message to sign.
 * @param walletType The wallet purpose to sign with ('payment' | 'ordinals' | 'all').
 * @returns The signature as a hex string.
 */
export async function signMessage(message: string, walletType: BISWalletPurpose): Promise<string> {
  const wallet = getWallet(walletType)
  if (!wallet) {
    console.error('Wallet not found.')
    throw new Error('Wallet not found.')
  }

  const providerName = getWalletInfo()!.provider
  await assertActiveAccount(providerName, wallet.address)

  const provider = requireProvider(providerName)
  const signature = await provider.signMessage(message, walletType, wallet.address)

  if (!(await verifyWalletSignature(message, signature, wallet.address))) {
    console.error('Signature verification failed.')
    throw new Error('Signature verification failed.')
  }

  return signature
}

/**
 * Signs a message using the currently connected wallet provider, then verifies it
 * locally (offline). Returns the signature, or throws if signing or verification fails.
 *
 * @param message The message to sign.
 * @param walletType The wallet purpose to sign with ('payment' | 'ordinals' | 'all').
 * @returns The signature as a hex string.
 */
export async function signMessageLocalVerify(
  message: string,
  walletType: BISWalletPurpose
): Promise<string> {
  const wallet = getWallet(walletType)
  if (!wallet) {
    console.error('Wallet not found.')
    throw new Error('Wallet not found.')
  }

  const providerName = getWalletInfo()!.provider
  await assertActiveAccount(providerName, wallet.address)

  const provider = requireProvider(providerName)
  const signature = await provider.signMessage(message, walletType, wallet.address)

  if (!verifySignatureLocal(message, signature, wallet.address)) {
    console.error('Signature verification failed.')
    throw new Error('Signature verification failed.')
  }

  return signature
}

/**
 * Signs a message deterministically using the currently connected wallet provider,
 * then verifies it locally. Returns the signature, or throws on failure.
 *
 * @param message The message to sign.
 * @returns The signature as a hex string.
 */
export async function signMessageLocalVerifyDeterministic(message: string): Promise<string> {
  const providerName = getWalletInfo()?.provider
  const paymentWallet = getWallet('payment')
  if (providerName && paymentWallet) await assertActiveAccount(providerName, paymentWallet.address)

  const provider = requireProvider(providerName)
  const signatureRes = await provider.signMessageDeterministic(message)

  if (!signatureRes) {
    console.error('Signature result not found.')
    throw new Error('Signature result not found.')
  }

  if (!verifySignatureLocal(message, signatureRes.signature, signatureRes.address)) {
    console.error('Signature verification failed.')
    throw new Error('Signature verification failed.')
  }

  return signatureRes.signature
}

/**
 * Sends Bitcoin using the currently connected wallet provider.
 *
 * @param amountSats The amount to send, in satoshis.
 * @param toAddress The destination address.
 * @param feeRate Optional fee rate in sat/vB. Extension providers estimate the fee themselves and ignore this; the local (WIF) provider requires it.
 * @returns The transaction ID of the sent transaction.
 */
export async function sendBTC(
  amountSats: number,
  toAddress: string,
  feeRate?: number
): Promise<string> {
  if (!Number.isInteger(amountSats) || amountSats <= 0) {
    throw new Error('amountSats must be a positive integer (satoshis).')
  }

  const provider = requireProvider(getWalletInfo()?.provider)
  const txid = await provider.sendBTC(amountSats, toAddress, feeRate)

  if (!txid) {
    console.error('Send BTC result not found.')
    throw new Error('Send BTC error.')
  }

  return txid
}
