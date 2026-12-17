import type { BISProvider } from '../../src/provider/api.ts'
import type { BISNetwork } from '../../src/types/common.ts'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getWallets,
  isSwitchingNetwork,
  registerProvider,
  subscribeToAccountChanges,
  subscribeToSessionChanges,
} from '../../src/core/providers.ts'
import { getNetwork, setNetwork } from '../../src/core/store-network.ts'
import { getWalletInfo, saveWalletInfo } from '../../src/core/store.ts'
import { UNISAT } from '../../src/provider/unisat.ts'

const MAINNET_ADDRESS = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'
const SIGNET_ADDRESS = 'tb1ql3e9pgs3mmwuwrh95fecme0s0qtn28804khrk8'

// A fake extension wallet that switches networks in place, like UniSat: the account it reports
// follows the network the kit selected once checkNetwork has run.
let walletNetwork: BISNetwork = 'mainnet'
let emitAccounts: ((accounts: string[]) => void) | undefined
const addressOn = (network: BISNetwork) =>
  network === 'mainnet' ? MAINNET_ADDRESS : SIGNET_ADDRESS

const fake = {
  checkNetwork: vi.fn(async () => {
    walletNetwork = getNetwork()
    // The extension announces the account of the network it moved to.
    emitAccounts?.([addressOn(walletNetwork)])
  }),
  getWallets: vi.fn(async () => [
    { address: addressOn(walletNetwork), pubkey: null, purpose: 'all' as const },
  ]),
  getAccounts: vi.fn(async () => [addressOn(walletNetwork)]),
  onAccountsChanged: vi.fn((handler: (accounts: string[]) => void) => {
    emitAccounts = handler
    return () => {
      emitAccounts = undefined
    }
  }),
  signMessage: vi.fn(),
  signMessageDeterministic: vi.fn(),
  sendBTC: vi.fn(),
  signPSBT: vi.fn(),
  sign: vi.fn(),
} satisfies BISProvider

beforeEach(async () => {
  registerProvider('unisat', fake)
  setNetwork('mainnet')
  await vi.waitFor(() => assert.isFalse(isSwitchingNetwork()))
  walletNetwork = 'mainnet'
  vi.clearAllMocks()
  await getWallets('unisat')
  // Arms the wallet's account-change listener, as an app's subscription does.
  subscribeToAccountChanges(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('setNetwork with a connected wallet that switches in place', () => {
  it('keeps the session, re-read under the address of the new network', async () => {
    const events: unknown[] = []
    const unsubscribe = subscribeToSessionChanges(e => events.push(e))

    setNetwork('signet')
    assert.isTrue(isSwitchingNetwork())
    await vi.waitFor(() => assert.isFalse(isSwitchingNetwork()))

    const session = getWalletInfo()
    assert.equal(session?.provider, 'unisat')
    assert.deepEqual(
      session?.wallets.map(w => w.address),
      [SIGNET_ADDRESS]
    )
    assert.equal(events.length, 2)
    expect(events[0]).toMatchObject({ switching: true })
    expect(events[1]).toEqual({ session, switching: false })
    unsubscribe()
  })

  it('does not report the switch as an account change', async () => {
    const listener = vi.fn()
    const unsubscribe = subscribeToAccountChanges(listener)

    setNetwork('signet')
    await vi.waitFor(() => assert.isFalse(isSwitchingNetwork()))

    expect(listener).not.toHaveBeenCalled()
    assert.ok(getWalletInfo())
    unsubscribe()
  })

  it('drops the session when the wallet refuses to switch', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    fake.checkNetwork.mockRejectedValueOnce(new Error('User rejected the request.'))
    const events: unknown[] = []
    const unsubscribe = subscribeToSessionChanges(e => events.push(e))

    setNetwork('signet')
    await vi.waitFor(() => assert.isFalse(isSwitchingNetwork()))

    assert.equal(getWalletInfo(), null)
    expect(events.at(-1)).toEqual({ session: null, switching: false })
    unsubscribe()
  })

  it('keeps the signature when the addresses stay the same', async () => {
    const session = getWalletInfo()!
    saveWalletInfo({ ...session, signature: 'sig' })
    fake.getWallets.mockResolvedValueOnce(session.wallets)

    setNetwork('signet')
    await vi.waitFor(() => assert.isFalse(isSwitchingNetwork()))

    assert.equal(getWalletInfo()?.signature, 'sig')
  })

  it('leaves the session of a provider that does not switch in place', async () => {
    registerProvider('unisat', { ...fake, checkNetwork: undefined })
    const listener = vi.fn()
    const unsubscribe = subscribeToSessionChanges(listener)

    setNetwork('signet')

    assert.isFalse(isSwitchingNetwork())
    expect(listener).not.toHaveBeenCalled()
    assert.deepEqual(
      getWalletInfo()?.wallets.map(w => w.address),
      [MAINNET_ADDRESS]
    )
    unsubscribe()
  })

  it('settles on the last network when switches overlap', async () => {
    setNetwork('signet')
    setNetwork('testnet')
    await vi.waitFor(() => assert.isFalse(isSwitchingNetwork()))

    assert.deepEqual(
      getWalletInfo()?.wallets.map(w => w.address),
      [SIGNET_ADDRESS]
    )
    assert.equal(walletNetwork, 'testnet')
  })
})

describe('checkNetwork of the UniSat provider', () => {
  function stubUnisat(chain: string, withChains = true) {
    const unisat = {
      getNetwork: vi.fn(async () => (chain === 'BITCOIN_MAINNET' ? 'livenet' : 'testnet')),
      switchNetwork: vi.fn(async () => {}),
      ...(withChains
        ? { getChain: vi.fn(async () => ({ enum: chain })), switchChain: vi.fn(async () => ({})) }
        : {}),
    }
    vi.stubGlobal('window', { unisat })
    return unisat
  }

  it('switches to the signet chain, not testnet, for signet', async () => {
    setNetwork('signet')
    const unisat = stubUnisat('BITCOIN_MAINNET')

    await UNISAT.checkNetwork!()

    expect(unisat.switchChain).toHaveBeenCalledWith('BITCOIN_SIGNET')
    expect(unisat.switchNetwork).not.toHaveBeenCalled()
  })

  it('leaves a wallet already on the selected chain alone', async () => {
    setNetwork('signet')
    const unisat = stubUnisat('BITCOIN_SIGNET')

    await UNISAT.checkNetwork!()

    expect(unisat.switchChain).not.toHaveBeenCalled()
  })

  it('falls back to switchNetwork on a UniSat without chains', async () => {
    setNetwork('signet')
    const unisat = stubUnisat('BITCOIN_MAINNET', false)

    await UNISAT.checkNetwork!()

    expect(unisat.switchNetwork).toHaveBeenCalledWith('testnet')
  })
})
