import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'

// A withdraw whose target is a raw 0x EVM address, such as a contract vault, against a stubbed
// backend. The funds stay in BRC2.0, so the body carries no brc20_withdraw.

const TOKEN = '0x2222222222222222222222222222222222222222'
const PUBKEY = 'ab'.repeat(256)
const BLS_PRIVKEY = `0x${'11'.repeat(32)}`
const OWN = 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'
const CHECKSUMMED = '0x52908400098527886E0F7030069857D2E4169EE7'
const LOWER = CHECKSUMMED.toLowerCase()

const signMessage = vi.fn(async (_msg: string, _kind: string) => 'bip322sig')

vi.mock('../../src/core/providers.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/core/providers.ts')>()),
  getOrdinalsWallet: () => ({ address: OWN }),
  signMessageLocalVerify: (msg: string, kind: string) => signMessage(msg, kind),
}))

vi.mock('../../src/core/store.ts', async importOriginal => ({
  ...(await importOriginal<typeof import('../../src/core/store.ts')>()),
  readSwapWalletInfo: async () => ({
    bitcoinAddress: OWN,
    swapPubkey: `0x${PUBKEY}`,
    swapPrivkey: BLS_PRIVKEY,
  }),
}))

const SWAP_BASE = 'https://sa-proxy.bestinslot.xyz'
let withdrawBodies: any[]
let fetchMock: ReturnType<typeof vi.fn>
let minerFee: string

function serveBackend() {
  withdrawBodies = []
  minerFee = '330'
  const reply = (body: unknown) => ({
    ok: true,
    status: 200,
    statusText: '',
    json: async () => body,
    text: async () => JSON.stringify(body),
  })
  fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const route = String(url).slice(SWAP_BASE.length + 1)
    switch (route) {
      case 'get_swap_info':
        return reply({
          success: true,
          result: {
            factory_address: '0x0000000000000000000000000000000000001234',
            wbtc_address: '0x00000000000000000000000000000000000000aa',
            wbtc_handler_address: 'bc1qhandler',
            fee_policy: { swap_fee_bps: 25, priority_tokens: [], min_btc_exposure_sats: '0' },
          },
        })
      case 'get_swap_wallet_nonce':
        return reply({ success: true, result: '7' })
      case 'get_miner_fee':
        return reply({ success: true, result: minerFee })
      case 'withdraw':
        withdrawBodies.push(JSON.parse(String(init?.body)))
        return reply({ success: true })
      default:
        return { ...reply({ error: `unexpected ${route}` }), ok: false, status: 404 }
    }
  })
  vi.stubGlobal('fetch', fetchMock)
}

async function freshSwapModule() {
  vi.resetModules()
  return await import('../../src/core/bis_swap.ts')
}

beforeEach(() => {
  signMessage.mockClear()
  serveBackend()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('withdraw to an EVM address', () => {
  it('sends target_addr equal to the given 0x address', async () => {
    const { prepareAndSendWithdrawOrderToEvmAddress } = await freshSwapModule()
    const res = await prepareAndSendWithdrawOrderToEvmAddress(TOKEN, LOWER, 5n)
    assert.equal(res.success, true)
    assert.equal(withdrawBodies.length, 1)
    const body = withdrawBodies[0]
    assert.equal(body.target_addr, LOWER)
    assert.equal(body.token_addr, TOKEN)
    assert.equal(body.amt, '5')
    assert.equal(body.btc_fee, '330')
    assert.equal('brc20_withdraw' in body, false)
    assert.equal(signMessage.mock.calls.length, 1)
    assert.include(signMessage.mock.calls[0]![0], `Target Address: ${LOWER}`)
  })

  it('lowercases the target', async () => {
    const swap = await freshSwapModule()
    await swap.prepareAndSendWithdrawOrderToEvmAddress(TOKEN, CHECKSUMMED, 5n)
    await swap.prepareAndSendWithdrawOrderToEvmAddress(TOKEN, LOWER, 5n)
    assert.equal(withdrawBodies.length, 2)
    assert.deepEqual(withdrawBodies[0], withdrawBodies[1])
    assert.equal(withdrawBodies[0].target_addr, LOWER)
    assert.equal(signMessage.mock.calls[0]![0], signMessage.mock.calls[1]![0])
  })

  it('rejects a non-0x target', async () => {
    const swap = await freshSwapModule()
    for (const bad of [OWN, '0x1234', `${LOWER}00`, `0x${'g'.repeat(40)}`, '']) {
      await expect(swap.prepareAndSendWithdrawOrderToEvmAddress(TOKEN, bad, 5n)).rejects.toThrow(
        /EVM address/
      )
    }
    assert.equal(signMessage.mock.calls.length, 0)
    assert.equal(fetchMock.mock.calls.length, 0)
    assert.equal(withdrawBodies.length, 0)
  })

  it('is exposed as swap.withdrawToEvmAddress', async () => {
    vi.resetModules()
    const api = await import('../../src/api/swap.ts')
    assert.equal(await api.withdrawToEvmAddress(TOKEN, CHECKSUMMED, 5n), true)
    assert.equal(withdrawBodies[0].target_addr, LOWER)
  })
})

describe('withdraw to an EVM address with a caller btcFee', () => {
  const minerFeeCalls = () =>
    fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/get_miner_fee')).length

  it('signs and sends the given fee without fetching the miner fee', async () => {
    const swap = await freshSwapModule()
    await swap.prepareAndSendWithdrawOrderToEvmAddress(TOKEN, LOWER, 5n, { btcFee: 1330n })
    assert.equal(minerFeeCalls(), 0)
    assert.equal(withdrawBodies.length, 1)
    assert.equal(withdrawBodies[0].btc_fee, '1330')
    assert.include(signMessage.mock.calls[0]![0], 'BTC Fee: 1330')
  })

  it('signs the BLS message over the given fee', async () => {
    const swap = await freshSwapModule()
    await swap.prepareAndSendWithdrawOrderToEvmAddress(TOKEN, LOWER, 5n, { btcFee: 1330n })
    minerFee = '1330'
    await swap.prepareAndSendWithdrawOrderToEvmAddress(TOKEN, LOWER, 5n)
    assert.equal(withdrawBodies.length, 2)
    assert.deepEqual(withdrawBodies[0], withdrawBodies[1])
  })

  it('fetches the withdraw miner fee when opts has no btcFee', async () => {
    const swap = await freshSwapModule()
    await swap.prepareAndSendWithdrawOrderToEvmAddress(TOKEN, LOWER, 5n, {})
    assert.equal(minerFeeCalls(), 1)
    assert.equal(withdrawBodies[0].btc_fee, '330')
  })

  it('rejects a btcFee that is not a positive bigint', async () => {
    const swap = await freshSwapModule()
    for (const bad of [0n, -1n, 330 as unknown as bigint, '330' as unknown as bigint]) {
      await expect(
        swap.prepareAndSendWithdrawOrderToEvmAddress(TOKEN, LOWER, 5n, { btcFee: bad })
      ).rejects.toThrow(/btcFee must be a positive bigint/)
    }
    assert.equal(signMessage.mock.calls.length, 0)
    assert.equal(fetchMock.mock.calls.length, 0)
    assert.equal(withdrawBodies.length, 0)
  })

  it('passes opts through swap.withdrawToEvmAddress', async () => {
    vi.resetModules()
    const api = await import('../../src/api/swap.ts')
    assert.equal(await api.withdrawToEvmAddress(TOKEN, LOWER, 5n, { btcFee: 2000n }), true)
    assert.equal(withdrawBodies[0].btc_fee, '2000')
    assert.equal(minerFeeCalls(), 0)
  })
})
