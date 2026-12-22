# BRC-2.0 programmable

The `brc20` namespace covers the BRC-2.0 programmable module: moving base BRC-20 balances in and out
of the programmable layer, and calling smart contracts. It also exposes a set of pure builders that
**generate base BRC-20 inscription payloads** — see
[Base BRC-20 inscriptions](#base-brc-20-inscriptions) below.

The top-level helpers map a Bitcoin identity to its EVM-style address used by the programmable
layer:

```ts
import {
  compressSmartContractData,
  getEvmAddressFromBitcoinAddress,
  getEvmAddressFromPkScript,
} from '@bestinslot/wallet-kit'

const evm = getEvmAddressFromBitcoinAddress('bc1p…') // 0x… (last 20 bytes of keccak256(pkscript))
const evm2 = getEvmAddressFromPkScript('5120…')
const b = await compressSmartContractData(calldata) // the `b` value of a call inscription, for sizing it before sending
```

`compressSmartContractData` returns the unpadded base64 that a `brc20-prog` call inscription carries
in `b`, so you can size the inscription before sending it.

> These derive from the **current network** (`wallet.setNetwork(...)`), since the address → pkscript
> step is network-specific.

## Deposit base BRC-20 into the programmable layer

```ts
import { brc20 } from '@bestinslot/wallet-kit'

const result = await brc20.depositToBrc20Prog(
  'atat', // ticker
  '1', // amount (string)
  2, // feeRate, sats/vByte
  null, // postage or null
  true // dryRun
)
// result includes commitTxId, revealTxId, signed hexes, and sendToOpReturnTxId
```

## Withdraw back to a Bitcoin address

```ts
const result = await brc20.withdrawFromBrc20Prog(
  'atat',
  '1',
  targetBitcoinAddress,
  2, // feeRate
  null, // postage
  true // dryRun
)
```

### Held withdraw for a relay

A DEX withdraw can pay a BRC-20 token out as plain BRC-20 instead of a BRC2.0 balance. The wallet
signs a withdraw inscription chain up front and hands it to the backend with the withdraw order. The
backend broadcasts the commit at once, then holds the reveal and the send and broadcasts them
together when the withdraw settles, so no revealed inscription waits at the user's address.

```ts
import { brc20, swap } from '@bestinslot/wallet-kit'

if (brc20.canPrepareBrc20ProgWithdraw()) {
  const args = {
    tick: 'ordi',
    amount: '1.5', // decimal string, as inscribed; must be above zero
    targetAddress: ordinalsAddress, // the connected ordinals address
    feeRate: 4, // sats/vB for the commit, reveal and send
  }
  const feeSats = await brc20.getBrc20ProgWithdrawFee(args) // signs nothing

  const chain = await brc20.prepareBrc20ProgWithdraw({
    ...args,
    onSignRequest: ({ step, total }) => console.log(`sign ${step}/${total}`), // total is 2
  })
  // Nothing is broadcast yet. The order's own signature is the third prompt.
  await swap.withdraw(tokenAddress, amount, undefined, { brc20Withdraw: chain })
}

// "Send now": the relay's send is stuck, so return the inscription to the ordinals address.
const { txId } = await brc20.sendBrc20ProgWithdrawToSelf({ inscriptionId, feeRate: 12 })
```

- **Two sign prompts.** `prepareBrc20ProgWithdraw` asks the wallet to sign the commit, then the
  send. The reveal is signed by the kit. The three transactions are tested for mempool acceptance as
  one package and **nothing is broadcast**.
- **The send pays its own fee.** The reveal output carries the target's dust plus the send's fee,
  and the send spends only `<revealTxId>:0`, so no other wallet UTXO is needed when the relay
  broadcasts it.
- **`feeSats` is what the user pays miners.** It is the commit, reveal and send fees together, and
  excludes the dust the user keeps on the returned inscription output.
- **One target.** Prepare the chain with `targetAddress` set to the connected ordinals address, and
  pass the same target to `swap.withdraw` (omit `targetAddress` there). `withdraw` refuses a chain
  whose send pays another address before asking for any signature.
- **Supported wallets.** Any wallet whose ordinals address is `p2tr` or `p2wpkh`, including a
  single-address wallet whose payment and ordinals addresses are the same. The reveal is not
  broadcast until the withdraw settles, so no revealed inscription sits among the wallet's spendable
  outputs, and the commit and the send's fee inputs are cardinal UTXOs only.
  `canPrepareBrc20ProgWithdraw()` answers this without prompting, so an app can hide the option.
- **Confirmed inputs only.** The relay holds only the three signed transactions, so both calls
  refuse while unbroadcast extra transactions are saved (outputs of a chain this session has not
  broadcast).
- **Send now is the recovery path.** It applies to a withdraw whose reveal was broadcast, such as a
  stuck relayed send. `sendBrc20ProgWithdrawToSelf` spends `<revealTxId>:0` directly and sends the
  inscription back to the ordinals address at dust, paying the fee from cardinal UTXOs with every
  input signalling RBF. At a fee rate above the stuck send's, it replaces it. One sign prompt; the
  transaction is broadcast.

## Send to another address

A sender can hold a ticker in two places: the base BRC-20 balance and the BRC2.0 balance. The two
composite sends fill a payment from both and deliver it in the form the recipient asks for. Each one
signs its steps as a single chain, where every step's commit spends an output of the previous step's
send, and broadcasts the chain at the end. The steps never compete for a UTXO, and on-chain they
confirm and index in order.

### Recipient receives BRC-20

```ts
const res = await brc20.sendAsBrc20({
  tick: 'ordi',
  fromBrc20Amount: '5', // from the base BRC-20 balance, decimal string, may be '0'
  fromProgAmount: '2.5', // from the BRC2.0 balance, decimal string, may be '0'
  recipient: 'bc1p…',
  feeRate: 2,
  dryRun: false,
  onSignRequest: ({ step, total }) => showProgress(`Sign ${step} of ${total}`),
})
// res.brc20Transfer / res.progWithdraw: { commitTxId, revealTxId, sendTxId, inscriptionId } or null
// res.txIds: every txid in chain order
```

- To another address, `fromProgAmount` is first a `brc20-module` withdraw inscription sent to the
  sender's own ordinals address, which moves it into the sender's base balance. Then one BRC-20
  transfer inscription of `fromBrc20Amount + fromProgAmount` goes to `recipient`. Exchanges and
  wallets credit incoming BRC-20 only from transfer inscriptions, so the recipient never receives
  the withdraw itself.
- To the sender's own ordinals address, the withdraw goes straight to it and the transfer carries
  only `fromBrc20Amount`.

### Recipient receives BRC2.0

```ts
const res = await brc20.sendAsBrc20Prog({
  tick: 'ordi',
  contractAddress: '0x…', // the token's BRC2.0 contract
  topUpFromBrc20: '1', // deposited from the base balance first, decimal string, may be '0'
  amount: 3n * 10n ** 18n, // total the recipient receives, bigint in 18 decimals (as in swap.deposit)
  recipient: 'bc1p…',
  feeRate: 2,
  dryRun: false,
})
// res.progDeposit (or null) and res.progTransfer: { commitTxId, revealTxId, sendTxId, inscriptionId }
```

- `topUpFromBrc20` is deposited into the **sender's** BRC2.0 balance (a transfer inscription sent to
  `OP_RETURN "BRC20PROG"`). It must not exceed `amount`.
- Then an ERC-20 `transfer(recipientEvm, amount)` call on `contractAddress` moves `amount` to
  `getEvmAddressFromBitcoinAddress(recipient)`. The call is inscribed from the ordinals identity,
  which owns the sender's BRC2.0 balance, and its commit spends the deposit's output, so the deposit
  is indexed first.
- BRC2.0 grants each call `content bytes × 12000` gas. The transfer inscription is about 150 bytes,
  which covers the 100,000-gas ceiling the kit reserves for an ERC-20 transfer many times over.

The caller sizes the split from the sender's balances (`balances.getBaseBRC20BalanceOfAddress`,
`balances.getBRC20ProgBalanceOfAddress`).

### Send from the payment address

Both composite sends take an optional `from: 'ordinals' | 'payment'` (default `'ordinals'`). A
wallet with separate payment and ordinals addresses (Xverse, Leather) can hold BRC-20 at its payment
address; `from: 'payment'` sends that balance:

```ts
const res = await brc20.sendAsBrc20({
  tick: 'ordi',
  fromBrc20Amount: '5', // the payment address's base BRC-20 balance
  fromProgAmount: '0', // must be '0' with from: 'payment'
  recipient: 'bc1p…',
  feeRate: 2,
  dryRun: false,
  from: 'payment',
})
```

- The transfer inscription is created at the payment address and sent from there, so the payment key
  signs the whole chain.
- `sendAsBrc20` carries `fromBrc20Amount` alone: `fromProgAmount` must be `"0"`.
- `sendAsBrc20Prog` inscribes its `transfer` call at the payment address and sends the BRC2.0
  balance of the payment address's EVM address, with no top-up: `topUpFromBrc20` must be `"0"`.
- A single-address wallet is refused with "Payment and ordinals addresses are the same; nothing to
  move".

### Fee quote

`dryRun: true` builds the same chain without signing or broadcasting and returns a quote for a
review screen:

```ts
const quote = await brc20.sendAsBrc20({ ...args, dryRun: true })
// {
//   totalSats,      // minerFeeSats + postageSats + paymentSats
//   minerFeeSats,   // commit + reveal + send fees of every step
//   postageSats,    // sats left on target outputs: recipient dust, or 1 per OP_RETURN
//   paymentSats,    // sats paid to extra outputs (the frBTC signer below; 0 for these sends)
//   walletPrompts,  // 2 per step
//   feeRate,
//   steps: [{ step: 'brc20Transfer' | 'progWithdraw' | 'progDeposit' | 'progTransfer'
//                 | 'frBtcWrap' | 'frBtcUnwrap' | 'progTransact',
//             minerFeeSats, postageSats, paymentSats, walletPrompts }],
// }
```

`onSignRequest` fires before each wallet prompt of a real send with `{ step, total }`; `total`
matches the quote's `walletPrompts` (2 per step).

## Wrap and unwrap BTC on the BRC2.0 address

frBTC is Subfrost's wrapped BTC on BRC2.0, an ERC-20 with 8 decimals (1 frBTC unit = 1 sat). The
wallet's BRC2.0 address can hold it directly and wrap or unwrap it with no smart wallet involved.
This is separate from `swap.wrapBtc` / `swap.unwrapBtc`, which move BTC in and out of the swap smart
wallet.

```ts
brc20.getFrBtcAddress() // frBTC contract on the selected network (mainnet, signet)

const ordinals = wallet.getOrdinalsWallet()!.address!
const held = await balances.getFrBtcBalanceOfAddress(ordinals) // bigint sats

// BTC → frBTC held by the ordinals address's BRC2.0 address
await brc20.wrapBtcToBrc20Prog({ amount: 10_000n, feeRate: 2, dryRun: false })

// frBTC → BTC paid to any Bitcoin address
await brc20.unwrapBtcFromBrc20Prog({
  amount: 10_000n,
  recipient: 'bc1p…',
  feeRate: 2,
  dryRun: false,
})
// both return { call: { commitTxId, revealTxId, sendTxId, inscriptionId }, txIds }
```

Each is one call inscription on the frBTC contract, sent to `OP_RETURN "BRC20PROG"` from the
ordinals identity. The send transaction also pays the frBTC signer (read from the contract's
`getSignerAddress()`) at vout 1:

- **Wrap** calls `wrap()` and pays `amount` sats to the signer. The contract mints the frBTC to the
  caller, less its fee (`premium()` on the contract: 0 on signet, non-zero on mainnet). The quote's
  `paymentSats` is the BTC sent. `amount` is at least 546 sats.
- **Unwrap** calls `unwrap2(amount, 1, recipientScript)` and pays a 546-sat marker to the signer.
  The contract burns the frBTC at once and queues the payment, which the signer pays out to
  `recipient` in a later Bitcoin transaction. The kit reads the BRC2.0 balance first and refuses an
  `amount` above it, so a quote or send fails before anything is signed.
- The signer pays its own miner fee out of each payout, so `recipient` receives `amount` minus that
  fee. The fee follows the network fee rate (recent signet payouts paid about 15,000 sats), so an
  unwrap that small leaves little or nothing to pay out. Unwrap well above it.

Both calls read their own send transaction through the BRC2.0 tx-details precompile, which charges
400,000 gas plus 400,000 per input. The kit pads each call inscription to cover a send of up to 8
inputs (about 4M gas, roughly 85 vB of padding) and refuses a send that would spend more, before
broadcast. A call short of gas reverts on BRC2.0 while its Bitcoin transactions still confirm, so
the BTC paid to the signer would not be credited.

## Transact a pre-signed EVM transaction

`transact` inscribes a signed EVM transaction as a BRC2.0 `transact` op. The transaction's `from` is
the EVM key that signed it, not the Bitcoin wallet: the wallet only pays for the inscription, and
the EVM signer owns the nonce, the gas and the resulting state changes.

```ts
const quote = await brc20.transact({ rawTx, feeRate: 2, dryRun: true })
// Brc20SendQuote with steps: [{ step: 'progTransact', ... }]

const { transact, txHash, txIds } = await brc20.transact({ rawTx, feeRate: 2, dryRun: false })
// transact: { commitTxId, revealTxId, sendTxId, inscriptionId }
// txHash:   keccak256(rawTx), the BRC2.0 transaction hash
// txIds:    commit, reveal and send transaction ids, in chain order
```

- Only legacy (type 0) transactions are accepted, signed with the EIP-155 chain ID of the selected
  network: `0x4252433230` (284847977008) on mainnet, `0x425243323073` (72921082114163) on signet and
  testnet. `rawTx` is hex with or without `0x`. An unsigned, typed or wrong-chain transaction is
  refused before anything is signed, as is one with non-canonical RLP or a high-s signature, which
  the BRC2.0 module cannot decode.
- `value` must be 0, since BRC2.0 has no native value transfer, and `to` must not be the zero
  address, which BRC2.0 runs as a contract creation. Omit `to` to create a contract.
- The kit reads the signer's account nonce with `eth_getTransactionCount` and accepts a `nonce` from
  that value to 9 above it. A transaction with a used nonce, or one 10 or more ahead, still spends
  the BTC for its inscription while BRC2.0 drops it and nothing executes, so the kit refuses both,
  as it does a non-zero `value`. A nonce above the account nonce is held for up to 10 blocks for the
  transactions that fill the gap; BRC2.0 drops it if the gap is still open after that.
- BRC2.0 grants each inscription `content bytes × 12000` gas. The kit pads the content with spaces
  until it covers the transaction's gas limit, and refuses a gas limit that needs more than 350,000
  content bytes.
- `txHash` is `keccak256(rawTx)`, so it can be looked up on the BRC2.0 RPC once the send transaction
  confirms.
- The send goes to `OP_RETURN "BRC20PROG"` from the ordinals identity, so the quote and
  `onSignRequest` behave as in [Fee quote](#fee-quote) with one step and 2 wallet prompts.

## Deploy a smart contract

```ts
await brc20.deploySmartContract(
  bytecodeHex, // creation bytecode, constructor arguments already appended
  estimatedGas,
  feeRate, // integer sats/vB
  postage, // or null
  dryRun,
  paymentOpts // optional
)
```

Or by ABI and constructor parameters (the kit encodes the arguments and appends them to the
bytecode):

```ts
await brc20.deploySmartContractAbi(
  bytecode,
  abi,
  [constructorArg1, constructorArg2],
  estimatedGas,
  feeRate, // integer sats/vB
  postage,
  dryRun
)
```

Each is one deploy inscription sent to `OP_RETURN "BRC20PROG"` from the ordinals identity. The
deployer, and so `from` of the creation, is `getEvmAddressFromBitcoinAddress(ordinalsAddress)`, and
the contract address derives from that address and its nonce. The result carries the commit, reveal
and send transaction ids and signed hexes, the inscription id, the postage and the secret. With
`dryRun: true` nothing is broadcast.

- BRC2.0 grants each inscription `content bytes × 12000` gas. The kit pads the deploy inscription
  with spaces until that covers `estimatedGas`.
- `feeRate` must be an integer.
- A failed broadcast request throws.

## Call a smart contract

By raw calldata:

```ts
await brc20.callSmartContract(
  contractAddress,
  calldataHex,
  estimatedGas,
  feeRate, // integer sats/vB
  postage, // or null
  dryRun,
  paymentOpts, // optional
  walletType, // optional 'ordinals' | 'payment' | 'all'
  commitOpts // optional { inputs, minCommitFee }, see below
)
```

Or by ABI + function name (calldata is encoded for you):

```ts
await brc20.callSmartContractAbi(
  contractAddress,
  abi,
  'transfer',
  [recipient, amount],
  estimatedGas,
  feeRate, // integer sats/vB
  postage,
  dryRun
)
```

The kit pads the call inscription with spaces until its `content bytes × 12000` gas covers
`estimatedGas`.

Every function takes a final optional `paymentOpts` (`{ paymentAddress, paymentAmount }`); the
contract-call functions also take an optional `walletType` and `commitOpts`. Use `dryRun: true` to
assemble transactions without broadcasting.

### Replace an earlier call package

A call is a package of three transactions: commit, reveal and send-to-OP_RETURN. The commit is
funded from the payment address's cardinal UTXOs. `commitOpts` (type `CommitOpts`) lets the commit
spend given outputs and pay a fee floor, so a new call can replace an earlier one that is still
unconfirmed, or that mempools dropped, by spending its inputs:

- `inputs`: `{ outpoint: 'txid:vout', value }[]`, outputs of the payment address the commit spends.
  Coin selection adds more funding when they fall short. The kit reads each output's transaction and
  rejects one that does not pay the payment address or holds a different value, and one its chain
  provider lists with inscriptions. While the earlier package is unconfirmed, its inputs are spent
  in the mempool, so the provider no longer lists them and the kit cannot see their inscriptions:
  pass only the earlier commit's own inputs, which the caller guarantees carry no inscription, and
  never an output of the earlier package.
- `minCommitFee`: the least absolute fee in sats the commit pays. When the fee rate gives less, the
  commit's change gives up the difference. A floor at or below the fee-rate fee changes nothing. A
  replacement pays at least the fees of every transaction it evicts (BIP125 rule 3), plus the
  incremental relay fee for its own size (rule 4). While the earlier package is in mempools, set
  this to the earlier commit, reveal and send fees combined, plus that relay fee.

```ts
await brc20.callSmartContractAbi(
  contractAddress,
  abi,
  'transfer',
  [recipient, amount],
  estimatedGas,
  feeRate,
  null,
  false,
  undefined,
  'payment',
  {
    inputs: earlierCommitInputs, // [{ outpoint: 'txid:vout', value }]
    minCommitFee: earlierPackageFees + relayFee,
  }
)
```

Without `commitOpts`, coin selection alone funds the commit, at the fee rate.

Non-empty `inputs` put the call in replacement mode, with or without `dryRun`:

- **Funding.** Coin selection for the commit and for the send skips provider outputs reported
  unconfirmed (`block_height: null`), since they may be outputs of the earlier package, such as its
  commit or send change. The new commit's own change still funds the send. A provider that does not
  report `block_height` gets no such filter: with it, run the call with `dryRun: true` first and
  check that no new transaction spends an output of the earlier package.
- **Mempool test.** A multi-transaction `testmempoolaccept` refuses any transaction that conflicts
  with the mempool, so the kit tests the new commit alone, where Bitcoin Core applies the
  replacement rules against `minCommitFee`. The reveal and send, which spend it, go untested.
- **Broadcast.** The default `BisChainProvider` posts commit, reveal and send in one request to the
  `sendrawtransactions` route, which relays them one at a time in that order (`sendrawtransaction`
  each, not a package). The commit replaces the earlier package on its own fee; the reveal and send
  follow as its descendants. A custom provider broadcasts the list in order, as the
  [chain provider contract](./chain-providers.md) asks.

## Base BRC-20 inscriptions

These helpers are **pure builders**: they return an `InscriptionDetails` (like `jsonInscription` /
`textInscription`) that you inscribe with the [`mint` namespace](./inscriptions.md) helpers
(`inscribe`, `inscribeWithParent`). They never broadcast and never wait for blocks — you drive that.

Ticker sizing follows the BRC-20 rules:

- **4 bytes** — free to mint for all (no `self_mint`).
- **5 bytes** — self-issuance; `self_mint: "true"` is set automatically.
- **6 bytes** — namespaced
  ([proposal](https://github.com/bestinslot-xyz/brc20-proposals/blob/main/001-6-byte-namespace/index.md));
  requires a salted predeploy/reveal (see below). The ticker must match `^[A-Za-z0-9-]{6}$`.
  Self-mint by default; pass `selfMint: false` to make it free to mint for all.

A mint of a self-mint ticker counts only when it is inscribed as a **child of the ticker's deploy
inscription**, so only the wallet holding that inscription can mint:

```ts
await mint.inscribeWithParent(mintOp, deployInscriptionId, 2, null, false)
```

### Deploy / mint / transfer (4- and 5-byte)

```ts
import { brc20, mint } from '@bestinslot/wallet-kit'

const deploy = brc20.deployBrc20Inscription({ tick: 'ordi', max: '21000000', lim: '1000' })
const mintOp = brc20.mintBrc20Inscription({ tick: 'ordi', amt: '1000' })
const xfer = brc20.transferBrc20Inscription({ tick: 'ordi', amt: '5' })

// Inscribe with the existing helpers:
await mint.inscribe(deploy, 2 /* feeRate */, null /* postage */, true /* dryRun */)
```

`deployBrc20Inscription` accepts `{ tick, max, lim?, dec?, selfMint? }`. A 5-byte `tick` always
emits `self_mint: "true"`; a 4-byte `tick` omits it unless you pass `selfMint: true`, and indexers
treat 4-byte tickers as free to mint either way.

### 6-byte namespace: predeploy → deploy

`predeployInscriptions` returns **both** payloads (with a shared salt, generated for you unless you
pass one) so the flow works out of the box. Inscribe the predeploy, wait the required block delay (≥
3 blocks), then inscribe the deploy as a **child** of the predeploy inscription:

```ts
const { salt, hash, predeploy, deploy } = brc20.predeployInscriptions({
  tick: 'sixbyt', // 6 bytes, [A-Za-z0-9-]
  address: myOrdinalsAddress, // pkscript is derived on the current network and bound into the hash
  max: '21000000',
  lim: '1000',
  // selfMint: false, // free to mint for all; self-mint when omitted
})

// 1. Inscribe the predeploy commitment.
const pre = await mint.inscribe(predeploy, 2, null, false)

// 2. Wait ≥ 3 blocks for the predeploy to confirm and be indexed.

// 3. Inscribe the deploy as a child of the predeploy (parent goes on the 2nd input).
await mint.inscribeWithParent(deploy, pre.inscriptionId, 2, null, false)
```

`address` must be the address that will receive the deploy reveal — the commitment hash binds the
predeploy to its output script to prevent cross-wallet replay. Keep `salt` if you build the payloads
separately; the deploy must reuse the exact salt the predeploy committed to.

Lower-level helpers are also exported: `generateBrc20Salt(byteLength?)` for a random hex salt, and
`computeBrc20PredeployHash(tick, salt, pkscript)` for the raw
`double_sha256(tick + salt + pkscript)` commitment.
