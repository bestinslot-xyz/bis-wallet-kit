import type { BISProvider } from '../../src/provider/api.ts'
import { Buffer } from 'node:buffer'
import * as bitcoin from 'bitcoinjs-lib'
import { ECPairFactory } from 'ecpair'
import * as tinysecp from 'tiny-secp256k1'
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest'
import { wallet } from '../../src/node.ts'
import { OKX } from '../../src/provider/okx.ts'
import { UNISAT } from '../../src/provider/unisat.ts'
import { apiUtxo, onlyBroadcast, prevTxHex, stubChain, WIF } from './helpers/split-wallet.ts'

/** The extension that signs for the connected local wallet. */
const extension = vi.hoisted(() => ({ current: null as unknown }))

vi.mock('../../src/core/providers.ts', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/core/providers.ts')>()
  return {
    ...actual,
    getSignFn: () => (extension.current as BISProvider).sign,
    getSignManyFn: () => (extension.current as BISProvider).getSignMany?.() ?? null,
  }
})

const net = bitcoin.networks.testnet
const key = ECPairFactory(tinysecp).fromWIF(WIF, net)
const xOnly = Buffer.from(tinysecp.xOnlyPointFromPoint(key.publicKey))
const tweakedKey = key.tweak(bitcoin.crypto.taggedHash('TapTweak', xOnly))

interface ToSignInput {
  index: number
  useTweakedSigner?: boolean
  tapLeafHashToSign?: string
}

const signerOf = (k: typeof key) => ({
  publicKey: Buffer.from(k.publicKey),
  sign: (hash: Buffer) => Buffer.from(k.sign(hash)),
  signSchnorr: (hash: Buffer) => Buffer.from(k.signSchnorr(hash)),
})

function signInput(psbt: bitcoin.Psbt, input: ToSignInput, tweak: boolean) {
  const leaf = input.tapLeafHashToSign && Buffer.from(input.tapLeafHashToSign, 'hex')
  psbt.signTaprootInput(input.index, signerOf(tweak ? tweakedKey : key), leaf || undefined)
  psbt.finalizeInput(input.index)
}

/** UniSat refuses a script-path input whose leaves lack the untweaked key, unless one is named. */
function unisatSign(psbtHex: string, options: { toSignInputs: ToSignInput[] }) {
  const psbt = bitcoin.Psbt.fromHex(psbtHex, { network: net })
  for (const input of options.toSignInputs) {
    const leaves = psbt.data.inputs[input.index]!.tapLeafScript
    if (leaves && !input.tapLeafHashToSign && !leaves.some(l => l.script.includes(xOnly)))
      throw new Error(
        `No Taproot leaf references the signing public key for input ${input.index}; ` +
          'specialized leaves require an explicit tapLeafHashToSign'
      )
    signInput(psbt, input, input.useTweakedSigner ?? true)
  }
  return psbt.toHex()
}

/** OKX signs a script-path input with the untweaked key, unless `useTweakedSigner` is given. */
function okxSign(psbtHex: string, options: { toSignInputs: ToSignInput[] }) {
  const psbt = bitcoin.Psbt.fromHex(psbtHex, { network: net })
  for (const input of options.toSignInputs)
    signInput(
      psbt,
      input,
      input.useTweakedSigner ?? !psbt.data.inputs[input.index]!.tapLeafScript?.length
    )
  return psbt.toHex()
}

const batch =
  (sign: typeof unisatSign) =>
  async (hexes: string[], options: Parameters<typeof unisatSign>[1][]) =>
    hexes.map((hex, i) => sign(hex, options[i]!))

const INSCRIPTION_TX = 'f1'.repeat(32)
const INSCRIPTION = `${INSCRIPTION_TX}i0`
const CARDINAL_TX = 'f2'.repeat(32)

describe.each([
  {
    name: 'UniSat',
    provider: UNISAT,
    install: (many: boolean) =>
      vi.stubGlobal('window', {
        unisat: {
          getChain: async () => ({ enum: 'BITCOIN_TESTNET' }),
          switchChain: async () => {},
          signPsbt: async (hex: string, o: any) => unisatSign(hex, o),
          ...(many && { signPsbts: batch(unisatSign) }),
        },
      }),
  },
  {
    name: 'OKX',
    provider: OKX,
    install: (many: boolean) =>
      vi.stubGlobal('window', {
        okxwallet: {
          bitcoinTestnet: {
            signPsbt: async (hex: string, o: any) => okxSign(hex, o),
            ...(many && { signPsbts: batch(okxSign) }),
          },
        },
      }),
  },
])('locking with $name', ({ provider, install }) => {
  let address: string
  let broadcasts: string[][]

  function stub(ordinal: Parameters<typeof stubChain>[0]['ordinal']) {
    const script = bitcoin.address.toOutputScript(address, net)
    broadcasts = stubChain({
      cardinal: { [address]: [apiUtxo(address, CARDINAL_TX, 90000)] },
      ordinal,
      prevTx: {
        [CARDINAL_TX]: prevTxHex(script, 90000),
        [INSCRIPTION_TX]: prevTxHex(script, 546),
      },
    })
  }

  beforeEach(async () => {
    await wallet.connectLocalWallet(WIF, 'testnet', 'p2tr', 'unisat')
    address = wallet.getOrdinalsWallet()!.address
    extension.current = provider
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.each([
    ['one batch prompt', true],
    ['two prompts', false],
  ])('signs a valid unlock check in %s', async (_, many) => {
    stub({ [address]: [apiUtxo(address, INSCRIPTION_TX, 546, [[INSCRIPTION, 0]])] })
    install(many)
    const res = await wallet.lockInscriptions([INSCRIPTION], 6, 2, false)
    assert.equal(res.txId, onlyBroadcast(broadcasts)[0]!.getId())
  })

  it('signs an unlock', async () => {
    const lockAddress = wallet.getInscriptionLockAddress(address, 6)
    stub({ [lockAddress]: [apiUtxo(lockAddress, INSCRIPTION_TX, 546, [[INSCRIPTION, 0]])] })
    install(false)
    const res = await wallet.unlockInscriptions([`${INSCRIPTION_TX}:0`], 2, false)
    const [tx] = onlyBroadcast(broadcasts)
    assert.equal(res.txId, tx!.getId())
    expect(tx!.ins[0]!.witness).toHaveLength(3)
  })
})
