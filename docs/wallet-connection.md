# Wallet connection

The `modal` and `wallet` namespaces cover connecting, reading the session, switching networks,
signing, and sending.

## The modal

```ts
import { modal } from '@bestinslot/wallet-kit'

modal.init() // create + mount the modal (call once)
const session = await modal.connect() // show picker, resolve on connect
modal.disconnect() // hide modal and clear the stored session
modal.setTheme('dark') // 'light' | 'dark' | 'system' (default 'system')
modal.setLegalLinks({ terms: '/legal/terms', privacy: '/legal/privacy', owner: 'Acme' })
```

The modal's footer reads "By connecting your wallet, you agree to `owner`'s Terms of Service and
Privacy Policy". `setLegalLinks` points it at your own pages; fields left out keep the defaults
(`https://bisdex.io/legal/terms`, `https://bisdex.io/legal/privacy`, owner `Best in Slot`). URLs are
http(s) or a path on your origin; anything else keeps the default. It can be called before
`modal.init()`.

Lower-level modal controls are also exported: `modal.create`, `modal.showConnect`,
`modal.showConnectConfirmation`, `modal.showError`, `modal.hide`.

Supported providers: `okx`, `unisat`, `xverse`, `metamask`, and `local` (Node only — see below).

MetaMask is reached through the Bitcoin Wallet Standard (`bitcoin:connect`,
`bitcoin:signTransaction`, `bitcoin:signMessage`). It gives a single payment address, so it connects
as a single-address wallet (`purpose: 'all'`); it reports no public key, so connecting asks for one
message signature to read it. Its Bitcoin chains are mainnet, testnet and regtest: on signet it
refuses to connect.

## Sessions

A session describes the connected wallet:

```ts
interface BISSession {
  provider: 'okx' | 'unisat' | 'xverse' | 'metamask' | 'local'
  wallets: BISWallet[]
  signature: string | null
}

interface BISWallet {
  address: string
  pubkey: string | null
  purpose: 'ordinals' | 'payment' | 'all'
}
```

Read it back at any time:

```ts
const session = wallet.getSession()
const ordinals = wallet.getOrdinalsWallet() // BISWallet | undefined
const payment = wallet.getPaymentWallet() // BISWallet | undefined
```

Single-address wallets (OKX, Unisat, local) expose one wallet with `purpose: 'all'`; both
`getOrdinalsWallet()` and `getPaymentWallet()` return it.

## Networks

```ts
wallet.setNetwork('mainnet') // 'mainnet' | 'testnet' | 'signet', default 'mainnet'
const current = wallet.getNetwork() // the currently selected network
```

Bitcoin-level params follow the network: `mainnet` → bitcoin, `testnet`/`signet` → testnet
parameters.

### Switching networks while connected

Unisat switches networks in place (signet is its own chain, `BITCOIN_SIGNET`). When a Unisat session
is connected, `setNetwork` asks the wallet to switch, reads its accounts again and saves the session
under the address of the new network, so the user stays connected. A wallet that refuses the switch
has its session dropped. Other wallets keep their session as it is; their addresses belong to the
network they connected on.

The switch is asynchronous. `isSwitchingNetwork()` is true until it settles, and
`subscribeToSessionChanges` reports both ends:

```ts
const unsubscribe = wallet.subscribeToSessionChanges(({ session, switching }) => {
  if (switching) {
    showSwitchingState() // the session still holds the old network's addresses
  } else {
    showSession(session) // the session on the new network, or null when the wallet refused
  }
})
```

The switch is not an account change: `subscribeToAccountChanges` listeners are not called for it.

### Backend endpoints

Every network has its own set of backend base URLs. `wallet.setEndpoints` overrides any of them, per
network; keys you leave out keep their defaults:

```ts
wallet.setEndpoints({
  mainnet: { rpc: 'https://my-brc20-rpc.example' },
  signet: {
    indexer: 'https://signet-api.example/v1/data',
    sequencerRead: 'https://signet-api.example/v1/data',
  },
})

wallet.getEndpoints() // effective URLs for the selected network
wallet.getEndpoints('signet') // ...or for a given one
```

Each call replaces the previous overrides, so `wallet.setEndpoints({})` restores the defaults.
Unknown keys and non-http(s) URLs throw.

| Key             | Serves                                                                                                                                                             | Default (mainnet / signet)                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `indexer`       | UTXOs, balances, raw transactions                                                                                                                                  | `https://ts-proxy.bestinslot.xyz/v3/<network>`                         |
| `tx`            | `testmempoolaccept`, `sendrawtransactions`                                                                                                                         | `https://ts-proxy.bestinslot.xyz/v3/<network>`                         |
| `sequencerRead` | Swap display reads: tokens, pairs table, volume, klines, TVL, pair / recent / wallet activity, token decimals                                                      | `https://sa-proxy.bestinslot.xyz` / `https://sas-proxy.bestinslot.xyz` |
| `sequencer`     | Every other swap route: status, swap info, miner fee, nonce, balances, reserves, referrer info, allowance checks, deposit, wrap, liquidity, swap, withdraw, unwrap | `https://sa-proxy.bestinslot.xyz` / `https://sas-proxy.bestinslot.xyz` |
| `rpc`           | BRC2.0 JSON-RPC (`eth_call`), BIP-322 verification                                                                                                                 | `https://rpc.brc20.build` / `https://rpc-signet.brc20.build`           |

The `indexer`, `tx` and `rpc` endpoints serve the default chain data providers. To read chain data
from your own node or API instead, see [Chain data providers](./chain-providers.md).

Requests go to `<base>/<route>`; a trailing slash on the base is ignored. `testnet` has `indexer`
and `tx` (under `/v3/testnet`) and no swap sequencer or RPC unless you configure them.

When a base URL's path starts with `/v1`, the kit reads `<origin>/v1/info` once per origin before
the first request to it and checks that the `network` it reports matches `wallet.getNetwork()`. On a
mismatch the request throws (`Endpoint … serves 'mainnet', but the selected network is 'signet'`)
instead of reaching the wrong network's service.

### Backend errors

A failed backend request throws `BackendError` (exported at the top level). It carries the HTTP
`status` (`undefined` when no response arrived), the backend's `code` when the body has one, the
backend's own text as `detail`, the requested `url`, and the backend's request ID as `ref` (its logs
carry the same ID, so quote it when reporting a failure). `message` is
`API Request Failed: <detail>`. Branch on `code`: the swap sequencer sends stable codes such as
`WALLET_KEY_MISMATCH`, `FEES_INSUFFICIENT`, `ORDER_REJECTED`, `TX_MISMATCH`, `BROADCAST_FAILED`,
`SEQUENCER_HALTED` and `SEQUENCER_BUSY`, and a status-based default (`INVALID_REQUEST`, `NOT_FOUND`,
`INTERNAL_ERROR`, ...) for every other error.

```ts
try {
  await swap.deposit(/* ... */)
} catch (e) {
  if (e instanceof BackendError && e.code === 'WALLET_KEY_MISMATCH') {
    // Ask the user to sign in with the wallet app they first deposited with.
  }
}
```

## Signing

```ts
// Sign and verify (BIP-322) with the BRC2.0 chain's own verifier, through the BRC2.0 RPC provider
// (locally on a network with no BRC2.0 RPC; see chain-providers.md):
const sig = await wallet.signMessage('hello', 'payment')

// Sign and verify locally (offline BIP-322), no backend call:
const sigLocal = await wallet.signMessageLocalVerify('hello', 'payment')

// Deterministic (ECDSA) variant, verified locally:
const sigDet = await wallet.signMessageLocalVerifyDeterministic('hello')
```

`walletType` is `'ordinals' | 'payment' | 'all'`.

### Account switches inside the wallet

Unisat and OKX let the user switch accounts inside the extension after connecting. Before each
signature the kit asks the wallet for its active account. If it no longer matches the session, the
kit clears the session and throws `WalletAccountChangedError` ("Connected wallet account changed.
Please reconnect.") without prompting for a signature.

To react as soon as the switch happens, subscribe:

```ts
const unsubscribe = wallet.subscribeToAccountChanges(
  ({ provider, previousAddresses, accounts }) => {
    // The session is already cleared: prompt the user to reconnect.
  }
)

try {
  await wallet.signMessageLocalVerify('hello', 'payment')
} catch (e) {
  if (e instanceof wallet.WalletAccountChangedError) {
    // prompt reconnect
  }
}
```

## Sending

```ts
const txid = await wallet.sendBTC(10000, 'bc1q…') // amount in sats (number)

const result = await wallet.sendInscription(
  inscriptionId,
  targetWallet, // WalletInfo — build with addressWalletInfo / opReturnWalletInfo
  feeRate, // sats/vByte
  postage, // sats or null for the default dust value
  dryRun // true returns tx details without broadcasting
)
```

Build a `WalletInfo` target with the top-level helpers:

```ts
import { addressWalletInfo, opReturnWalletInfo } from '@bestinslot/wallet-kit'

const toAddress = addressWalletInfo('bc1p…')
const toOpReturn = opReturnWalletInfo(outputScriptBuffer)
```

`wallet.sendInscriptions` moves many inscriptions to one address in a single transaction:

```ts
const res = await wallet.sendInscriptions(
  [idA, idB, idC], // inscription ids
  'bc1p…', // target address
  feeRate, // sats/vByte
  false, // dryRun: true builds the transaction without signing or broadcasting
  'ordinals' // address holding the inscriptions: 'ordinals' (default) or 'payment'
)
// res.txId, res.txHex, res.feeSats (on a dry run, res.txHex is unsigned and res.txId predicted)
// res.outputs: [{ utxo, inscriptionIds, vout, value }], one per spent inscription UTXO
```

- Each inscription UTXO is an input and the output at its position pays the target that UTXO's exact
  value, so every inscription lands at the target on the sat offset it had.
- Ids that share a UTXO spend it once, and the UTXO moves whole with any other inscription it
  carries (listed in `outputs[].inscriptionIds`).
- Moving an unused BRC-20 transfer inscription executes the transfer, so the tokens arrive as the
  target address's available balance and the inscription becomes used.
- Fees come from the payment address's cardinal UTXOs, and change returns to the payment address.
- `'payment'` moves inscriptions held at the payment address of a split-address wallet, and is
  refused on a wallet that uses one address.
- At most 50 inscription UTXOs per call. A UTXO below the target's dust limit is refused.

## Locking inscriptions

`wallet.lockInscriptions` moves inscriptions from the connected taproot ordinals address to a
time-locked address only that wallet can spend from, after a fixed number of blocks:

```ts
wallet.INSCRIPTION_LOCK_BLOCKS // [6, 4320, 12960, 25920, 52560]: 1 hour, then 1, 3, 6, 12 months

const lock = await wallet.lockInscriptions([idA, idB], 4320, feeRate, false)
// lock.txId, lock.lockAddress, lock.feeSats, lock.outputs (as sendInscriptions)

const locks = await wallet.getInscriptionLocks() // or pass any taproot address
// [{ utxo, inscriptionIds, value, lockBlocks, lockAddress, confirmedHeight, unlockHeight }]

await wallet.unlockInscriptions([locks[0].utxo], feeRate, false)
```

- The period counts from the block that confirms the lock, and nobody can shorten it. A block at
  `unlockHeight` or later can include the unlock.
- The wallet also signs an unlock of the new lock, and the lock is broadcast only if that signature
  is valid. This takes one prompt on wallets that sign batches and two on others (`onSignRequest` in
  the last argument reports each). The payment address needs some BTC left after the lock.
- UniSat shows an "Unverified signing script" warning on both the lock and the unlock. The lock
  script holds the key of the owner's taproot address, and UniSat's check looks for the untweaked
  key behind it. Tell users to expect it.
- **Check for unused BRC-20 transfer inscriptions first.** Locking one executes the transfer to the
  lock address, and unlocking the inscription does not bring the tokens back. Pass the outputs you
  checked as `{ utxos: ['txid:vout'] }` in the last argument, and the lock is refused if an
  inscription has moved since.
- An unconfirmed inscription UTXO is refused, and so is one that also holds runes, when the chain
  provider reports them (`block_height: null`, `rune_ids`).
- The lock address is the one BRC2.0's `getLockedPkscript` precompile returns for the same owner and
  block count (`wallet.getInscriptionLockAddress`).

## The local wallet (Node only)

For tests, scripts, and backends, connect a wallet from a WIF private key. This path is **only
available outside the browser** and signs in-process — never use a real-funds key where it could
leak.

```ts
import { wallet } from '@bestinslot/wallet-kit'

const w = await wallet.connectLocalWallet(
  process.env.PRIVATE_KEY_WIF!,
  'signet', // BISNetwork
  'p2tr', // 'p2wpkh' | 'p2tr' (default 'p2wpkh')
  'unisat' // source wallet: 'unisat' | 'okx' (default 'unisat')
)
console.log(w.address)
```

After this, the whole `wallet` / `mint` / `brc20` / `swap` API works against the local key exactly
as it would against an extension wallet. `sendBTC` is the one operation the local provider does not
implement.
