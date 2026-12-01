import type {
  DepositOrderOptions,
  EvmWithdrawOrderOptions,
  GetRecentActivityRequest,
  WalletActivityKind,
  WithdrawOrderOptions,
} from '../core/bis_swap'
import type { SignProgressOptions } from '../core/sign-progress'
import {
  createAndBroadcastDepositOrder,
  createAndBroadcastWrapOrder,
  getActivityOfPair as getActivityOfPairCore,
  getRecentActivity as getRecentActivityCore,
  getWalletActivities as getWalletActivitiesCore,
  prepareAndSendAddLiquidityOrder,
  prepareAndSendRemoveLiquidityOrder,
  prepareAndSendSwap2Order,
  prepareAndSendSwapOrder,
  prepareAndSendTransferOrder,
  prepareAndSendUnwrapOrder,
  prepareAndSendWithdrawOrderToEvmAddress,
  prepareAndSendWithdrawOrderToOrdinalWallet,
  prepareAndSendWithdrawOrderToSelfOrdinalWallet,
} from '../core/bis_swap'

export {
  generateAndStoreSwapWallet as createSwapWallet,
  ensureSwapWallet,
  getAddLiquidityResult,
  getKlines,
  requestMinerFee as getMinerFee,
  getMinerFeesOfDepositOrder,
  getMinerFeesOfWrapOrder,
  getPairReserves,
  getPairVolumeOverDays,
  getRemoveLiquidityResult,
  getSwapBalance,
  getSwapBalances,
  getSwapResult as getSwapExactInputResult,
  getSwap2Result as getSwapExactOutputResult,
  getSwapInfo,
  getSwapRoute,
  getSwapStatus,
  getSwapWalletSecurityCode,
  getTokenDecimals,
  getTransferRecipient,
  getTvlHistory,
  getUnwrapResult as getUnwrapBtcResult,
  importSwapWallet,
  listPairs,
  listTokens,
  tryGetSwapReferrerInfo,
} from '../core/bis_swap' // Export all swap-related functions from the core BIS swap module
export type {
  EnsureSwapWalletResult,
  EvmWithdrawOrderOptions,
  GetActivityOfPairResponse,
  GetKlinesRequest,
  GetKlinesResponse,
  GetPairVolumeRequest,
  GetPairVolumeResponse,
  GetRecentActivityRequest,
  GetRecentActivityResponse,
  GetSwapStatusResponse,
  GetTvlHistoryRequest,
  GetTvlHistoryResponse,
  GetWalletActivitiesResponse,
  ImportSwapWalletOptions,
  Kline,
  ListPairsOrderBy,
  ListPairsRequest,
  ListPairsResponse,
  PairActivityEntry,
  PairInfo,
  PairReserves,
  RecentActivityEntry,
  RecentActivityKind,
  RecentActivityToken,
  SwapBalance,
  SwapInfo,
  TokenInfo,
  TransferRecipient,
  TvlPoint,
  WalletActivityEntry,
  WalletActivityKind,
  WithdrawOrderOptions,
} from '../core/bis_swap' // Export types related to wallet activities
export { signBlsMessage } from '../core/bls-sign' // Sign arbitrary bytes with the stored swap BLS key
export type { SignBlsMessageOptions } from '../core/bls-sign'
export type { AllBalanceDetails } from '../core/helpers' // Export the AllBalanceDetails type from the core helpers module
export type { SignProgressOptions, SignRequest } from '../core/sign-progress' // Per-prompt progress for multi-signature flows
export type { BISSwapWalletInfo } from '../core/store' // Export the BISSwapWalletInfo type from the core store module
export type { FeePolicy } from '../lib/fee-policy' // The backend-owned swap fee policy carried on SwapInfo
export type { SwapFees } from '../lib/swap-reporting' // The fee breakdown carried on swap quote results
export { satsToBtc, satsToUsd, swapSide } from '../lib/swap-reporting' // Reporting helpers (buy/sell side, sat→BTC/USD)
export type { SwapRoute, SwapRouteHop } from '../lib/swap-route' // The route quote getSwapRoute returns
export { calculatePairAddress as getPairAddress } from '../lib/uniswap_ops'

/**
 * Retrieves the wallet activities for a given public key, on one pair or across every pair.
 *
 *
 * Activities come back unconfirmed first, then newest first. Pass `limit` and `offset` to page
 * through them and read `has_more` on the response to know whether another page exists. Backends
 * that predate pagination ignore both parameters, return the full list, and omit `has_more`.
 * The all-pairs feed (no `pairAddress`) needs a backend that serves it; older backends answer
 * it with a 400. Backends that predate the `kinds` filter ignore it and return every kind.
 *
 * @param pubkey - The public key of the wallet for which to retrieve activities.
 * @param pairAddress - (Optional) The address of the pair to filter activities for. When omitted, the wallet's activity across every pair and token: deposits, swaps, liquidity changes, withdrawals and unwraps.
 * @param limit - (Optional) Page size, an integer from 1 to 200. When omitted, the backend returns every activity.
 * @param offset - (Optional) Number of activities to skip, a non-negative integer. The backend defaults to 0 when omitted.
 * @param kinds - (Optional) The kinds to keep: `swap` (swap1 and swap2), `add_liq`, `remove_liq`, `deposit`, `withdraw` (LP withdraws included) and `unwrap`. When omitted, every kind. Paging and `has_more` count only the kept rows.
 * @returns A promise that resolves to the wallet's activities, with pagination fields when the backend supports them.
 * @throws If `limit` or `offset` is out of range, or `kinds` is empty or names an unknown kind, before any request is sent.
 */
export async function getWalletActivities(
  pubkey: string,
  pairAddress?: string,
  limit?: number,
  offset?: number,
  kinds?: readonly WalletActivityKind[]
) {
  return await getWalletActivitiesCore({
    pubkey,
    pairAddress,
    limit,
    offset,
    kinds,
  })
}

/**
 * Retrieves activities for a pair.
 *
 * @param pairAddress - The address of the pair for which to retrieve activities.
 * @param limit - (Optional) The maximum number of activities to retrieve. Defaults to 20.
 * @param offset - (Optional) The number of activities to skip before starting to collect the result set. Defaults to 0.
 */
export async function getActivityOfPair(pairAddress: string, limit?: number, offset?: number) {
  return await getActivityOfPairCore({
    pair_address: pairAddress,
    limit: limit || 20,
    offset: offset || 0,
  })
}

/**
 * Retrieves the newest operations across every pair, newest first.
 *
 * Page back by passing the last row's `id` as `before`; `has_more` on the response says whether
 * older operations exist. Backends that predate the parameters ignore them and return the newest
 * 15 operations without `has_more`.
 *
 * @param opts - (Optional) `limit` (an integer from 1 to 100; the backend defaults to 15), `before` (an op-id cursor) and `kinds` (`swap`, `add_liq`, `remove_liq`, `withdraw`, `unwrap`; every kind when omitted).
 * @returns A promise that resolves to the page of activities.
 * @throws If `limit` is out of range, `before` is not a positive integer id, or `kinds` is empty or names an unknown kind, before any request is sent.
 */
export async function getRecentActivity(opts?: GetRecentActivityRequest) {
  return await getRecentActivityCore(opts)
}

/**
 * Adds liquidity to a specified token pair with the desired amounts and slippage tolerance.
 *
 * Either token may be WBTC or a BRC-20 token. Adding to a pair that doesn't exist
 * yet creates it; the swap backend rejects a new pair unless each side is WBTC or
 * a BRC-20 token. Beyond that, the swap backend decides which new pairs it
 * accepts, and rejects a pair it does not allow with its own error message,
 * which the kit passes through unchanged.
 *
 * @param token1Address - The address of the first token in the pair.
 * @param token2Address - The address of the second token in the pair.
 * @param amount1Desired - The desired amount of the first token to add. The enforced minimum is derived from this by applying `slippageBPS`.
 * @param amount2Desired - The desired amount of the second token to add. The enforced minimum is derived from this by applying `slippageBPS`.
 * @param slippageBPS - The slippage tolerance in basis points.
 * @returns A promise that resolves to a boolean indicating the success of the operation.
 */
export async function addLiquidity(
  token1Address: string,
  token2Address: string,
  amount1Desired: bigint,
  amount2Desired: bigint,
  slippageBPS: bigint
) {
  return (
    await prepareAndSendAddLiquidityOrder(
      token1Address,
      token2Address,
      amount1Desired,
      amount2Desired,
      slippageBPS
    )
  ).success
}

/**
 * Removes liquidity from a specified token pair, burning `liquidity` LP tokens and
 * returning both underlying tokens.
 *
 * Works for any existing pair, including token/token pairs with no WBTC side.
 *
 * @param token1Address - The address of the first token in the pair.
 * @param token2Address - The address of the second token in the pair.
 * @param liquidity - The amount of liquidity to remove.
 * @param amount1 - The expected (quoted) amount of the first token to receive, as returned by `getRemoveLiquidityResult`. The enforced minimum is derived from this by applying `slippageBPS` — pass the quote, not an already slippage-adjusted value, to avoid double-applying slippage.
 * @param amount2 - The expected (quoted) amount of the second token to receive, as returned by `getRemoveLiquidityResult`. The enforced minimum is derived from this by applying `slippageBPS` — pass the quote, not an already slippage-adjusted value, to avoid double-applying slippage.
 * @param slippageBPS - The slippage tolerance in basis points.
 * @returns A promise that resolves to a boolean indicating the success of the operation.
 */
export async function removeLiquidity(
  token1Address: string,
  token2Address: string,
  liquidity: bigint,
  amount1: bigint,
  amount2: bigint,
  slippageBPS: bigint
) {
  return (
    await prepareAndSendRemoveLiquidityOrder(
      token1Address,
      token2Address,
      liquidity,
      amount1,
      amount2,
      slippageBPS
    )
  ).success
}

/**
 * Executes an exact-input token swap: spends an exact `amountIn` of the input
 * token and receives at least `amountOutMin` of the output token (Uniswap-style
 * `swapExactTokensForTokens`).
 *
 * @param tokenInAddress - The address of the token to swap from.
 * @param tokenOutAddress - The address of the token to swap to.
 * @param amountIn - The exact amount of the input token to spend.
 * @param amountOutMin - The expected (quoted) output amount. The enforced minimum is derived from this by applying `slippageBPS` — pass the quote, not an already slippage-adjusted value, to avoid double-applying slippage.
 * @param slippageBPS - The slippage tolerance in basis points.
 * @param referrerId - An optional referral ID. When valid, a share of the swap fee is credited to the referrer; an invalid referral is ignored and the swap proceeds normally.
 * @param path - (Optional) The route to execute: `getSwapRoute(...).path`, token addresses from `tokenInAddress` to `tokenOutAddress`. A 3-token path swaps through its middle token and needs `SwapInfo.allow_multi_hop_routes`. When omitted, the swap uses the direct pool.
 * @returns A promise that resolves to a boolean indicating the success of the swap operation.
 */
export async function swapExactInput(
  tokenInAddress: string,
  tokenOutAddress: string,
  amountIn: bigint,
  amountOutMin: bigint,
  slippageBPS: bigint,
  referrerId?: string,
  path?: readonly string[]
) {
  return (
    await prepareAndSendSwapOrder(
      tokenInAddress,
      tokenOutAddress,
      amountIn,
      amountOutMin,
      slippageBPS,
      referrerId,
      path
    )
  ).success
}

/**
 * Executes an exact-output token swap: receives an exact `amountOut` of the
 * output token and spends at most the input amount (the `amountIn` reference
 * expanded by `slippageBPS`) — Uniswap-style `swapTokensForExactTokens`.
 *
 * @param tokenInAddress - The address of the token to swap from.
 * @param tokenOutAddress - The address of the token to swap to.
 * @param amountIn - The expected (quoted) input amount; slippage is applied to this to derive the maximum input spent.
 * @param amountOut - The exact amount of the output token to receive.
 * @param slippageBPS - The slippage tolerance in basis points.
 * @param referrerId - An optional referral ID. When valid, a share of the swap fee is credited to the referrer; an invalid referral is ignored and the swap proceeds normally.
 * @param path - (Optional) The route to execute: `getSwapRoute(..., { exactOut: true }).path`, token addresses from `tokenInAddress` to `tokenOutAddress`. A 3-token path swaps through its middle token and needs `SwapInfo.allow_multi_hop_routes`. When omitted, the swap uses the direct pool.
 * @returns A promise that resolves to a boolean indicating the success of the swap operation.
 */
export async function swapExactOutput(
  tokenInAddress: string,
  tokenOutAddress: string,
  amountIn: bigint,
  amountOut: bigint,
  slippageBPS: bigint,
  referrerId?: string,
  path?: readonly string[]
) {
  return (
    await prepareAndSendSwap2Order(
      tokenInAddress,
      tokenOutAddress,
      amountIn,
      amountOut,
      slippageBPS,
      referrerId,
      path
    )
  ).success
}

/**
 * Redeems WBTC from the smart wallet back into BTC on Bitcoin L1, the reverse of
 * `wrapBtc`. The BTC is paid out on L1 to `pkscript`, so that value must be an
 * output script rather than a token or wallet address. Quote first with
 * `getUnwrapBtcResult`, which takes the same destination.
 *
 * @param pkscript - The output script (hex) of the destination Bitcoin address the unwrapped BTC is paid to.
 * @param amount - The amount of WBTC to unwrap, in sats.
 * @returns A promise that resolves to a boolean indicating the success of the unwrap operation.
 */
export async function unwrapBtc(pkscript: string, amount: bigint) {
  return (await prepareAndSendUnwrapOrder(pkscript, amount)).success
}

/**
 * Deposits a specified amount of a token into the swap contract for a given pair.
 *
 * @param tokenAddress - The address of the token to deposit.
 * @param amount - The amount of the token to deposit, specified as a bigint.
 * @param feeRate - The fee rate for the deposit operation.
 * @param createAllowanceIfNeeded - Whether to create an allowance if needed.
 * @param reclaimInscriptions - Optional transfer inscriptions to reclaim toward the deposit, each with `inscriptionId` and `amount` (bigint, 18 decimals).
 * @param options - `onSignRequest` is called before each wallet prompt with `{ step, total }`. `total` is 3, 5 or 7, and 3 whenever `batchInscriptions` is set. `batchInscriptions` inscribes the base-layer conversion, the allowance and the deposit from one commit and sends them to OP_RETURN in one tx. `batchSendLayout` (`single`, `interleaved` or `auto`, default `single`) picks how that tx lays out its OP_RETURN outputs.
 * @returns A promise that resolves to an array of transaction IDs related to the deposit operation.
 */
export async function deposit(
  tokenAddress: string,
  amount: bigint,
  feeRate: number,
  createAllowanceIfNeeded: boolean = true,
  reclaimInscriptions?: { inscriptionId: string; amount: bigint }[],
  options?: DepositOrderOptions
): Promise<string[]> {
  return await createAndBroadcastDepositOrder(
    tokenAddress,
    amount,
    feeRate,
    createAllowanceIfNeeded,
    reclaimInscriptions,
    options
  )
}

/**
 * Wraps BTC into the smart wallet as WBTC (the swap layer's BTC representation),
 * the BTC equivalent of `deposit`.
 *
 * @param btcAmount - The amount of BTC to wrap, in sats, specified as a bigint.
 * @param feeRate - The fee rate (sats/vByte) for the wrap transaction.
 * @param options - `onSignRequest` is called before each wallet prompt with `{ step }` and no `total`: gas-sizing rounds can add prompts, 3 at least and 11 at most.
 * @returns A promise that resolves to an array of transaction IDs related to the wrap operation.
 */
export async function wrapBtc(
  btcAmount: bigint,
  feeRate: number,
  options?: SignProgressOptions
): Promise<string[]> {
  return await createAndBroadcastWrapOrder(btcAmount, feeRate, options)
}

/**
 * Withdraws a specified amount of a token to a target address.
 *
 * @param tokenAddress - The address of the token to withdraw.
 * @param amount - The amount of the token to withdraw, specified as a bigint.
 * @param targetAddress - (Optional) The target address to which the tokens should be withdrawn. If not provided, the tokens will be withdrawn to the user's own Ordinals wallet.
 * @param opts - `brc20Withdraw` is a BRC-20 transfer chain prepared by `brc20.prepareBrc20ProgWithdraw`. It is sent with the order as `brc20_withdraw` so the sequencer broadcasts it to pay the withdraw out directly. Prepare the chain with `targetAddress` set to the connected ordinals address, the same target this withdraw pays (omit `targetAddress` here, or pass that address); a chain whose send pays another address is refused before any signature. Without it the request body carries no `brc20_withdraw`.
 * @returns A promise that resolves when the withdrawal process is complete.
 */
export async function withdraw(
  tokenAddress: string,
  amount: bigint,
  targetAddress?: string,
  opts?: WithdrawOrderOptions
): Promise<boolean> {
  if (targetAddress) {
    return (
      await prepareAndSendWithdrawOrderToOrdinalWallet(tokenAddress, targetAddress, amount, opts)
    ).success
  } else {
    return (await prepareAndSendWithdrawOrderToSelfOrdinalWallet(tokenAddress, amount, opts))
      .success
  }
}

/**
 * Withdraws a token to a raw EVM address on BRC2.0, such as a contract vault. The tokens stay on
 * BRC2.0 and land in that address's balance; no BRC-20 transfer is inscribed on Bitcoin. Signing
 * is the same as for `withdraw`, and so is the fee unless `opts.btcFee` sets it.
 *
 * @param tokenAddress - The address of the token to withdraw.
 * @param evmAddress - The `0x` EVM address to withdraw to (20 bytes hex, any letter case). It is
 * lowercased before signing. A Bitcoin address or any other value is refused before any signature.
 * @param amount - The amount of the token to withdraw, specified as a bigint.
 * @param opts - `btcFee` is the BTC fee in sats to sign (BIP-322 and BLS) and send instead of the
 * `withdraw` miner fee from `getMinerFee`, which is then not fetched. Callers that charge a
 * different withdraw fee can pass it. It must be a positive bigint; any other value is refused
 * before any signature.
 * @returns A promise that resolves to whether the backend accepted the withdraw order.
 */
export async function withdrawToEvmAddress(
  tokenAddress: string,
  evmAddress: string,
  amount: bigint,
  opts?: EvmWithdrawOrderOptions
): Promise<boolean> {
  return (await prepareAndSendWithdrawOrderToEvmAddress(tokenAddress, evmAddress, amount, opts))
    .success
}

/**
 * Sends a token balance from the user's smart wallet to another user's smart wallet, inside the
 * swap: the token never leaves it, so there is no withdraw and re-deposit. The fee is the withdraw
 * fee, in WBTC. Only registered tokens can be sent, not LP tokens.
 *
 * Needs a backend with `getSwapInfo().allow_transfers`. Check the recipient first with
 * `getTransferRecipient`: it must have a swap wallet and no emergency exit in progress.
 *
 * @param tokenAddress - The address of the token to send.
 * @param toBtcAddress - The recipient's BTC (ordinals) address.
 * @param amount - The amount to send, in the token's base units.
 * @returns A promise that resolves to true once the backend queues the transfer.
 * @throws If the amount is not positive, transfers are off, or the recipient is unknown, exiting or the sender's own wallet, before any signature is requested.
 */
export async function transfer(
  tokenAddress: string,
  toBtcAddress: string,
  amount: bigint
): Promise<boolean> {
  return (await prepareAndSendTransferOrder(tokenAddress, toBtcAddress, amount)).success
}
