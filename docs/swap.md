# Swap

The `swap` namespace wraps the Best in Slot swap/AMM: a dedicated swap wallet, liquidity, swaps,
withdrawals, quotes, and market data. Amounts are `bigint` in the token's base units.

## Swap wallet and status

```ts
import { bitcoinjs, swap, wallet } from '@bestinslot/wallet-kit'

const swapWallet = await swap.createSwapWallet() // generate + store the swap wallet
const status = await swap.getSwapStatus() // { reorg_handler_running, emergency_stop, … }
```

## Balances and pricing

```ts
const balances = await swap.getSwapBalances(ordinalsAddress) // SwapBalance[]; price_sats may be null
const one = await swap.getSwapBalance(tokenAddress) // bigint
const decimals = await swap.getTokenDecimals(tokenAddress) // number
const reserves = await swap.getPairReserves(pairAddress) // PairReserves
const pair = swap.getPairAddress(tokenA, tokenB) // deterministic, order-independent
const fee = await swap.getMinerFee('swap') // bigint (per order type)
```

## Trade

There are two swap directions, mirroring Uniswap's two router modes:

| Function          | Mode         | You fix                    | Bounded by              |
| ----------------- | ------------ | -------------------------- | ----------------------- |
| `swapExactInput`  | exact input  | the amount you **spend**   | minimum amount received |
| `swapExactOutput` | exact output | the amount you **receive** | maximum amount spent    |

```ts
// Exact input: spend exactly amountIn, receive at least amountOutMin.
await swap.swapExactInput(
  tokenInAddress,
  tokenOutAddress,
  amountIn, // bigint — exact amount spent
  amountOutMin, // bigint — expected/quoted output; slippage is applied to derive the enforced minimum
  slippageBPS // bigint, basis points
)

// Exact output: receive exactly amountOut, spend at most the quoted input + slippage.
await swap.swapExactOutput(
  tokenInAddress,
  tokenOutAddress,
  amountIn, // bigint — expected/quoted input (slippage applied to derive the max spent)
  amountOut, // bigint — exact amount received
  slippageBPS
)
```

Quote before sending with `getSwapExactInputResult` (for `swapExactInput`) and
`getSwapExactOutputResult` (for `swapExactOutput`).

Any two tokens with a pool between them can be swapped, including token/token pairs with no WBTC
side (e.g. `ORDI` → `NUTKIN`). Where the swap backend allows multi-hop routes, two tokens without a
pool of their own can also swap through a middle token they both pool with (see [Routes](#routes)).
A swap without a `path` uses the direct pool, and it and its quotes fail fast with a clear
`No swap pool with liquidity for …` error when the two tokens have no pool of their own. The miner
fee is always debited in WBTC, so a token/token trader still needs a little WBTC in the smart
wallet.

The quotes' `quoted_price` is sats per whole token when either side is WBTC. For a token/token swap
it is the output token's **base units** per whole input token (not scaled by the output's decimals:
1 XYZ in for 2 ABC out, both 18 decimals, quotes `2e18`).

## Routes

`getSwapRoute` asks the swap backend for the best route at current reserves: the most output for an
exact input, or the least input for an exact output. A route is the direct pool or, where the
backend allows it, two hops through a middle token (`A -> X -> B`). A path lists at most 3 tokens,
because a swap op carries at most three token indexes.

```ts
const route = await swap.getSwapRoute(tokenIn, tokenOut, amountIn)
// or, for an exact output: swap.getSwapRoute(tokenIn, tokenOut, amountOut, { exactOut: true })
route
// {
//   path: ['0xa…', '0xx…', '0xb…'],      // lowercased, input first
//   amounts: [1000n, 498n, 247n],        // the amount at each token of path
//   hops: [
//     { pair_address, token_in, token_out, amount_in, amount_out, lp_fee_bps: 30n },
//     { pair_address, token_in, token_out, amount_in, amount_out, lp_fee_bps: 30n },
//   ],
//   lp_fee_bps_total: 60n,               // every hop's LP fee added up
//   token1FeeBps: 25n,                   // protocol fee on the input token
//   token2FeeBps: 0n,                    // protocol fee on the output token
// }

// Execute it by passing the path as the swap's last argument:
const amountOut = route.amounts[route.amounts.length - 1]
await swap.swapExactInput(
  tokenIn,
  tokenOut,
  amountIn,
  amountOut,
  slippageBPS,
  referrerId,
  route.path
)
```

Fees on a routed swap:

- **LP fee:** each hop pays its pool's fee (30 bps), already reflected in `amounts`, like
  `pool_fee_bps` on a direct quote. `lp_fee_bps_total` adds them up for display.
- **Protocol fee:** charged once, on the endpoints only, as on a direct swap between the same two
  tokens: `token1FeeBps` in the input token, `token2FeeBps` in the output token. The middle token
  pays none.
- **Miner fee:** the same flat `getMinerFee('swap')` amount for any path length.

Multi-hop routing is a backend switch. `getSwapInfo().allow_multi_hop_routes` reports it; while it
is off, `getSwapRoute` returns the direct pool (or `PAIR_NOT_FOUND`) and the swap functions refuse a
3-token `path` before asking for a signature. `getSwapRoute` throws a `BackendError` with code
`PAIR_NOT_FOUND` when no route can fill the amount.

What the wallet signs: a routed swap adds a `Route: a -> x -> b` line after `Token 2 Address` in the
BIP322 text, and its BLS message lists every path address in order. A direct swap (no `path`, or a
2-token one) signs exactly the messages it always has and sends no `path`.

## Quote fees

Both quote functions return a `fees` breakdown (`SwapFees`) alongside the amount, so a UI can show
the real cost instead of assuming a flat rate:

```ts
const quote = await swap.getSwapExactInputResult(tokenInAddress, tokenOutAddress, amountIn)
quote.fees
// {
//   pool_fee_bps: 30n,       // constant-product pool fee
//   token_in_fee_bps: 0n,    // protocol fee on the input leg
//   token_in_fee: 0n,        //   ↳ in input-token units
//   token_out_fee_bps: 25n,  // protocol fee on the output leg
//   token_out_fee: 2490n,    //   ↳ in output-token units
//   miner_fee_sats: 330n,    // flat miner fee, in WBTC sats
// }
```

**Only `pool_fee_bps` is already reflected in the quoted amount.** The pool takes it on the way
through, so `amount_out` is net of it — don't subtract it again. The other three are charged _on
top_ of the quoted amounts:

```ts
// What the swap really costs and really pays out:
const totalIn = amountIn + quote.fees.token_in_fee
const totalOut = quote.amount_out - quote.fees.token_out_fee
// plus quote.fees.miner_fee_sats, debited in WBTC regardless of which leg it's on
```

The protocol fee's rate and placement are set by the swap backend, which serves them as `fee_policy`
from `getSwapInfo()`; the kit reads them from there and hard-codes neither:

- The rate depends on the pair. A swap where either side is WBTC pays `fee_policy.swap_fee_bps`; a
  token/token swap (neither side WBTC) pays `fee_policy.token_pair_swap_fee_bps`. A backend that
  serves no separate token-pair rate charges `swap_fee_bps` on every pair, and the kit fills
  `token_pair_swap_fee_bps` with that value.
- If either side is a priority token (WBTC first, then any the backend lists), the higher-priority
  side pays the whole rate. So a WBTC pair charges it on the WBTC leg, in `token_in_fee_bps` when
  you spend WBTC and in `token_out_fee_bps` when you receive it, and an `ORDI`/`NUTKIN` pair charges
  it on `ORDI` if the backend ranks `ORDI` higher.
- Otherwise it is split, with the odd bp on the input leg: at 25 bps, 13 on the input and 12 on the
  output.

Read the values from the quote rather than hard-coding them. A backend too old to serve `fee_policy`
makes swaps and swap quotes fail with an error saying so; everything else keeps working.

`miner_fee_sats` is a flat sat amount, not a rate. It can't be folded into a bps figure and stays
meaningful only as an absolute number; use `satsToBtc`/`satsToUsd` to display it.

`getSwapExactOutputResult` returns the same breakdown, with the fees priced off the required
`amount_in` and the output you requested.

## Referrals

Both swap functions take an optional `referrerId` (before the optional `path`). When a valid
referral ID is supplied, a share of the swap fee is credited to the referrer's smart wallet (and,
where the referrer has configured a return rate, part of that is rebated back to the swapper). An
unknown or expired referral is ignored — the swap still goes through as a normal swap.

```ts
await swap.swapExactInput(
  tokenInAddress,
  tokenOutAddress,
  amountIn,
  amountOutMin,
  slippageBPS,
  referrerId
)
await swap.swapExactOutput(
  tokenInAddress,
  tokenOutAddress,
  amountIn,
  amountOut,
  slippageBPS,
  referrerId
)
```

Resolve a referral ID to the referrer's swap pubkey and return-rate (bps) without sending a swap —
useful for showing referral info or validating an ID up front:

```ts
const { referrerPubkey, refReturnBps } = await swap.tryGetSwapReferrerInfo(mySwapPubkey, referrerId)
// referrerPubkey is undefined when the referral can't be resolved
```

## Liquidity

Either token may be WBTC or a BRC-20 token, so token/token pools (e.g. `ORDI`/`NUTKIN`) work too.
Adding liquidity to a pair that doesn't exist yet creates it; the swap backend rejects a new pair
unless each side is WBTC or a BRC-20 token. Beyond that, the swap backend decides which new pairs it
accepts, and rejects a pair it does not allow with its own error message, which the kit passes
through unchanged. `getSwapInfo()` reports whether the backend currently accepts a new pool with no
WBTC side as `allow_token_token_pairs`, so a UI can offer token/token pool creation only where it
succeeds. Liquidity orders carry no protocol fee.

```ts
await swap.addLiquidity(token1, token2, amount1Desired, amount2Desired, slippageBPS)

const { amountA, amountB } = await swap.getRemoveLiquidityResult(token1, token2, liquidity)
await swap.removeLiquidity(token1, token2, liquidity, amountA, amountB, slippageBPS)
```

Quote first with `getAddLiquidityResult` / `getRemoveLiquidityResult`. The amounts you pass are the
**expected** ones from the quote — `slippageBPS` derives the enforced on-chain minimums from them,
so passing an already slippage-adjusted floor applies slippage twice and silently weakens your
protection.

## Move funds in and out

```ts
// Tokens: deposit pulls from your programmable balance, or auto-converts from
// your base BRC-20 balance (and creates the allowance) when it's short.
await swap.deposit(tokenAddress, amount, feeRate /* , createAllowanceIfNeeded = true */)
await swap.withdraw(tokenAddress, amount /* , targetAddress? */) // omit target → self
```

`withdraw` takes a fourth argument, `{ brc20Withdraw }`: a chain from
`brc20.prepareBrc20ProgWithdraw`. It is sent with the order as `brc20_withdraw` (`commit_txhex`,
`reveal_txhex`, `send_txhex`) to pay the withdraw out directly. The backend broadcasts the commit at
once and holds the reveal and the send, broadcasting them together when the withdraw settles. Any
wallet with a `p2tr` or `p2wpkh` ordinals address can use it, single-address wallets included.
Prepare the chain with `targetAddress` set to the connected ordinals address, the same target the
withdraw pays (omit `targetAddress` on `withdraw`, or pass that address); `withdraw` refuses a chain
whose send pays another address before asking for any signature. Without it the request body is
unchanged. See [Held withdraw for a relay](./brc20.md#held-withdraw-for-a-relay).

### Withdraw to an EVM address

```ts
const vault = '0x52908400098527886E0F7030069857D2E4169EE7'
await swap.withdrawToEvmAddress(tokenAddress, vault, amount)
```

`withdrawToEvmAddress` withdraws to a raw `0x` address on BRC2.0, such as a contract vault that
sweeps its balance. The tokens stay on BRC2.0 in that address's balance, so the order carries no
`brc20_withdraw` chain and nothing is inscribed on Bitcoin. The target must be 20 bytes of hex with
a `0x` prefix, in any letter case; it is lowercased before signing, so a checksummed address and its
lowercase form sign the same order. A Bitcoin address or any other value throws before any signature
prompt. Signing (BIP-322 and BLS) and the miner fee are the same as for `withdraw`, and it resolves
to whether the backend accepted the order.

Callers that charge a different withdraw fee can pass it as a fourth argument:

```ts
await swap.withdrawToEvmAddress(tokenAddress, vault, amount, { btcFee: 1500n })
```

`btcFee` (sats, a positive bigint) is signed into both the BIP-322 text and the BLS message and sent
as the order's `btc_fee`; the `withdraw` miner fee is then not fetched. Any other value throws
before any signature prompt.

### Send to another swap wallet

`transfer` moves a token balance to another user's smart wallet inside the swap, so the token never
leaves it. The fee is the withdraw fee, in WBTC; LP tokens cannot be sent. It needs a backend with
`getSwapInfo().allow_transfers`, and a recipient with a swap wallet registered under their BTC
address. Check the recipient before asking the user to sign:

```ts
const info = await swap.getSwapInfo()
const recipient = await swap.getTransferRecipient(btcAddress) // { registered, exiting, pubkey }
if (info.allow_transfers && recipient.registered && !recipient.exiting) {
  await swap.transfer(tokenAddress, btcAddress, amount)
}
```

The ordinals wallet signs the order text, then the swap key signs a message bound to the network's
chain id and swap contract. `transfer` repeats the checks above and throws before any prompt when
one fails. A recipient sees the transfer in `getWalletActivities` with `direction: 'received'`.

`deposit` also takes an optional 5th param, `reclaimInscriptions: { inscriptionId, amount }[]`. When
the wallet's depositable balance is locked in transfer inscriptions (`transferrable_balance`), pass
those inscriptions to reclaim; the kit sends them back to self inside the same deposit package (no
extra transaction — the reclaim inputs are signed as part of the existing deposit commit) so their
balance funds the deposit. `amount` is the inscription's BRC-20 transfer amount in 18-dec fixed
point — caller-supplied, the kit does not read it on-chain.

```ts
// BTC: wrapBtc deposits BTC into the smart wallet as WBTC; unwrapBtc is the reverse and
// pays the BTC out on L1, so it takes the destination output script — not an address
// and not a token address. Quote first with getUnwrapBtcResult(pkscript, amount).
await swap.wrapBtc(btcSats, feeRate)

// The network must match btcAddress, or you derive a valid-looking script that pays
// somewhere else. Deriving it from the kit's selected network keeps the two in step.
// (Signet uses bitcoinjs' testnet params.)
const network =
  wallet.getNetwork() === 'mainnet' ? bitcoinjs.networks.bitcoin : bitcoinjs.networks.testnet

const pkscript = bitcoinjs.address.toOutputScript(btcAddress, network).toString('hex')
await swap.unwrapBtc(pkscript, amountSats)
```

### Signature progress

`deposit`, `wrapBtc`, `ensureSwapWallet` and `createSwapWallet` each raise several wallet prompts.
Pass `{ onSignRequest }` as their last argument to hear about each one just before it opens:

```ts
await swap.deposit(tokenAddress, amount, feeRate, true, undefined, {
  onSignRequest: ({ step, total }) => setProgress(`${step}/${total}`),
})
```

| Call                                    | Prompts                                                                 | `total`         |
| --------------------------------------- | ----------------------------------------------------------------------- | --------------- |
| `ensureSwapWallet` / `createSwapWallet` | 2 when a wallet is created, 0 otherwise                                 | `2`             |
| `deposit`                               | 3, plus 2 to convert base-layer balance, plus 2 to create the allowance | `3`, `5` or `7` |
| `wrapBtc`                               | 3, plus 2 for each extra gas-sizing round (at most 11)                  | absent          |

`wrapBtc` learns whether it needs another round only after the user signs, so it reports `step`
alone. The callback runs synchronously; if it throws, the error is logged and the flow carries on.

## Market data

```ts
await swap.listPairs({ order_by: 'tvl_desc', page: 1, count: 20 }) // ListPairsResponse
await swap.getKlines({/* GetKlinesRequest */})
await swap.getPairVolumeOverDays(/* … */)
await swap.getTvlHistory(/* GetTvlHistoryRequest — daily TVL series in WBTC sats */)
await swap.getActivityOfPair(pairAddress, limit, offset)
await swap.getWalletActivities(pubkey, pairAddress, limit, offset, kinds) // all but pubkey optional
```

`getWalletActivities` without a `pairAddress` (pass `undefined`) returns the wallet's activity
across every pair and token, with `pair_address: null` on the response. Each row carries its own
tokens' symbol and decimals. `kinds` keeps only the listed kinds (`swap`, `add_liq`, `remove_liq`,
`deposit`, `withdraw`, `unwrap`, `transfer`), filtered by the backend, so paging and `has_more`
count only those rows: `['deposit', 'withdraw', 'unwrap']` is the wallet's in-and-out history. A
`transfer` row is one the wallet sent or received (`direction`), with `from_address` and
`to_address`.

Both activity endpoints page with `limit` (max 200) and `offset`. `getActivityOfPair` defaults to 20
and 0. `getWalletActivities` sends each only when given; without `limit` it returns every activity,
with `limit: null` and `has_more: false`. An out-of-range value throws before any request. Wallet
activities come back unconfirmed first (null `timestamp`), then newest first. Page until `has_more`
is not `true`:

```ts
let offset = 0
for (;;) {
  const page = await swap.getWalletActivities(pubkey, pairAddress, 200, offset)
  render(page.activities)
  if (!page.has_more) break
  offset += page.activities.length
}
```

`has_more`, `limit` and `offset` are optional on both responses. Older backends omit them and return
the full list, which ends the loop above after one page.

`getRecentActivity` is the market-wide feed: the newest operations across every pair and wallet,
newest first by op id. It pages by cursor rather than offset, so rows landing at the top never shift
a page: pass the last row's `id` as `before` for the next older page, and stop when `has_more` is
not `true`. `limit` is 1-100 (the backend defaults to 15) and `kinds` keeps only `swap`, `add_liq`,
`remove_liq`, `withdraw`, `unwrap` or `transfer` operations. Each row carries its tokens' symbol and
decimals; `token_2` is null for a withdraw, unwrap or transfer.

```ts
const first = await swap.getRecentActivity({ limit: 25, kinds: ['swap', 'add_liq', 'remove_liq'] })
const older = await swap.getRecentActivity({
  limit: 25,
  kinds: ['swap', 'add_liq', 'remove_liq'],
  before: first.activities.at(-1)?.id,
})
```

A token's **BTC price** comes from the shortest route to a BTC pool holding at least the backend's
`fee_policy.min_btc_exposure_sats`: the token's own BTC pool; else one hop through a token with such
a pool (`A -> Y -> BTC`); else two hops (`A -> Y -> Z -> BTC`), where the `Y/Z` pool also holds at
least that much of `Z`. Routes never pass through BTC itself. `SwapBalance.price_sats` is `null` for
a token with no route.

Volume and TVL are in WBTC sats; APR is a percentage. A **token/token pair** values each side along
its price route, and all three are null when the pair doesn't have enough BTC behind it: its
`exposure_sats` (the BTC behind both tokens' routes, a pool both reach counted once) must reach
`min_btc_exposure_sats`. Below that they come back as `null`: `PairInfo.volume_24h` / `volume_7d` /
`tvl` / `apr`, `total_volume_wbtc` from `getPairVolumeOverDays`, and each `getTvlHistory` point's
`tvl`. Show them as "N/A", don't treat `null` as zero.

`PairInfo.market_cap` is the base token's market cap in WBTC sats: its circulating BRC-20 supply
(max minus unminted minus burned) at the pair's price. A WBTC pair values it along the base's price
route; a token/token pair takes the lower of the base's route and, through this pair, the quote
token's. It is `null` for a token with unlimited supply, a token that is not a wrapped BRC-20, or
one no route prices. Sort by it with `market_cap_asc` / `market_cap_desc`.

Prices are quoted in `price_quote_token` (on `PairInfo` and `GetKlinesResponse`): WBTC for a WBTC
pair; for a token/token pair, the higher-priority fee token if either side is one, else `token_b`. A
token/token `pair_name` reads `BASE/QUOTE`, and its price and klines are the raw ratio in
quote-token base units per whole base token, with no BTC conversion. A token/token LP token's
`SwapBalance` carries the quote token's reserve and decimals in `reserve_btc_amt` / `btc_decimals`,
and its address in `quote_token`.

The `Get…Request` / `Get…Response`, `Kline`, `PairReserves`, `SwapBalance`, `PairActivityEntry`, and
`WalletActivityEntry` types are exported from the same namespace, see the
[generated API reference](./README.md#api-reference) for exact shapes.

## Reporting helpers

Everything is denominated in sats / WBTC. These pure helpers cover the common reporting derivations
so each consumer doesn't reimplement them.

```ts
// Buy/sell side relative to WBTC (you "buy" the token when you spend WBTC, "sell"
// it when you receive WBTC). Returns null for token-to-token swaps.
// For a *swap* activity entry, token_1 is the input and token_2 the output:
if (entry.type === 'swap1' || entry.type === 'swap2') {
  const side = swap.swapSide(entry.token_1, entry.token_2, wbtcAddress) // 'buy' | 'sell' | null
}

// Value conversion — the library stays oracle-free; you supply the BTC/USD rate.
const btc = swap.satsToBtc(amountSats) // sats → BTC (throws above ~90k BTC)
const usd = swap.satsToUsd(amountSats, btcUsd) // sats → USD
```

For **TVL of a WBTC pair**: it's `2 ×` the WBTC-side reserve (the other side is worth the same in
BTC terms), then convert with `satsToBtc` / `satsToUsd` — e.g.
`swap.satsToUsd(wbtcReserve * 2n, btcUsd)`. A token/token pair has no WBTC reserve: use the `tvl`
that `listPairs` reports (in sats, or `null`, see [Market data](#market-data)).
