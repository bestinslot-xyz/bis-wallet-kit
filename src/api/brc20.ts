import type {
  Brc20ProgWithdrawArgs,
  PrepareBrc20ProgWithdrawArgs,
  PreparedBrc20Withdraw,
  SendBrc20ProgWithdrawToSelfArgs,
} from '../core/brc20-direct-withdraw'
import type {
  Brc20SendQuote,
  SendAsBrc20Args,
  SendAsBrc20ProgArgs,
  SendAsBrc20ProgResult,
  SendAsBrc20Result,
} from '../core/brc20-send'
import type { TransactArgs, TransactResult } from '../core/brc20-transact'
import type { FrBtcResult, UnwrapBtcFromBrc20ProgArgs, WrapBtcToBrc20ProgArgs } from '../core/frbtc'
import type { BISWalletPurpose, CommitOpts, PaymentOpts } from '../types/common'
import {
  callSmartContract as callSmartContractFromOrdinalsWallet,
  callSmartContractFromPaymentWallet,
  deploySmartContractAbi as deploySmartContractAbiCore,
  deploySmartContract as deploySmartContractCore,
  depositToBrc20Prog as depositToBrc20ProgCore,
  evmEncodeFunctionCall,
  withdrawFromBrc20Prog as withdrawFromBrc20ProgCore,
} from '../core/brc20'
import {
  canPrepareBrc20ProgWithdraw as canPrepareBrc20ProgWithdrawCore,
  getBrc20ProgWithdrawFee as getBrc20ProgWithdrawFeeCore,
  prepareBrc20ProgWithdraw as prepareBrc20ProgWithdrawCore,
  sendBrc20ProgWithdrawToSelf as sendBrc20ProgWithdrawToSelfCore,
} from '../core/brc20-direct-withdraw'
import {
  sendAsBrc20 as sendAsBrc20Core,
  sendAsBrc20Prog as sendAsBrc20ProgCore,
} from '../core/brc20-send'
import { transact as transactCore } from '../core/brc20-transact'
import {
  unwrapBtcFromBrc20Prog as unwrapBtcFromBrc20ProgCore,
  wrapBtcToBrc20Prog as wrapBtcToBrc20ProgCore,
} from '../core/frbtc'

export type {
  Brc20ProgWithdrawArgs,
  PrepareBrc20ProgWithdrawArgs,
  PreparedBrc20Withdraw,
  SendBrc20ProgWithdrawToSelfArgs,
} from '../core/brc20-direct-withdraw'

// Pure builders for base BRC-20 inscription payloads (deploy / mint / transfer
// and the 6-byte namespace predeploy → deploy pair). These generate content
// only; inscribe them with the `mint` namespace helpers (`inscribe`,
// `inscribeWithParent`) and drive any block-waiting yourself.
export type {
  Brc20AmountOptions,
  Brc20DeployOptions,
  Brc20PredeployOptions,
  Brc20PredeployResult,
} from '../core/brc20-inscriptions'
export {
  computeBrc20PredeployHash,
  deployBrc20Inscription,
  generateBrc20Salt,
  mintBrc20Inscription,
  predeployInscriptions,
  transferBrc20Inscription,
} from '../core/brc20-inscriptions'

export type {
  Brc20SendPart,
  Brc20SendQuote,
  Brc20SendStepName,
  Brc20SendStepQuote,
  SendAsBrc20Args,
  SendAsBrc20ProgArgs,
  SendAsBrc20ProgResult,
  SendAsBrc20Result,
  SendSource,
} from '../core/brc20-send'

/**
 * Sends a ticker so the recipient receives plain BRC-20. `fromBrc20Amount` is sent as a BRC-20
 * transfer inscription and `fromProgAmount` as a BRC2.0 withdraw inscription, both to `recipient`.
 * Every transaction is signed as one chain (each step spends the previous step's output) and the chain
 * is broadcast at the end, so the parts never compete for a UTXO.
 *
 * With `dryRun: true` nothing is signed or broadcast and the result is a fee quote: total sats,
 * wallet prompts, and a per-step breakdown. `onSignRequest` is called before each wallet prompt with
 * `{ step, total }`; `total` is 2 per part.
 *
 * `from` picks the wallet sending: `'ordinals'` (default) or `'payment'`. A wallet with separate
 * payment and ordinals addresses (Xverse, Leather) sends the payment address's base BRC-20 balance
 * with `from: 'payment'`: the transfer is inscribed at the payment address and sent from there, so
 * it carries `fromBrc20Amount` alone and `fromProgAmount` must be `"0"`. A single-address wallet is
 * refused, having nothing to move.
 *
 * @param args - `tick`, `fromBrc20Amount` and `fromProgAmount` (decimal strings, either may be `"0"`), `recipient`, `feeRate` (sats/vB), `dryRun`, and optional `from` and `onSignRequest`.
 * @returns The quote for a dry run; otherwise the transaction ids of each part plus every txid in chain order.
 */
export function sendAsBrc20(args: SendAsBrc20Args & { dryRun: true }): Promise<Brc20SendQuote>
export function sendAsBrc20(args: SendAsBrc20Args & { dryRun: false }): Promise<SendAsBrc20Result>
export function sendAsBrc20(args: SendAsBrc20Args): Promise<Brc20SendQuote | SendAsBrc20Result>
export async function sendAsBrc20(
  args: SendAsBrc20Args
): Promise<Brc20SendQuote | SendAsBrc20Result> {
  return await sendAsBrc20Core(args)
}

/**
 * Sends a ticker so the recipient receives BRC2.0. When `topUpFromBrc20` is above 0, that much base
 * BRC-20 is first deposited into the sender's own BRC2.0 balance; then an ERC-20
 * `transfer(recipientEvm, amount)` call on `contractAddress` moves `amount` to the EVM address of
 * `recipient`. Both are inscribed from the sending wallet, which owns the BRC2.0 balance, and the
 * call spends the deposit's output so the deposit is indexed first.
 *
 * `from` picks the sending wallet: `'ordinals'` (default) or `'payment'`. A wallet with separate
 * payment and ordinals addresses (Xverse, Leather) sends the BRC2.0 balance of its payment address's
 * EVM address with `from: 'payment'`: the call is inscribed at the payment address and sent from
 * there, with no top-up (`topUpFromBrc20` must be `"0"`). A single-address wallet is refused, having
 * nothing to move.
 *
 * With `dryRun: true` nothing is signed or broadcast and the result is a fee quote. `onSignRequest` is
 * called before each wallet prompt with `{ step, total }`; `total` is 2, or 4 with a top-up.
 *
 * @param args - `tick`, `contractAddress`, `topUpFromBrc20` (decimal string, may be `"0"`), `amount` (bigint, 18 decimals, as in `swap.deposit`), `recipient`, `feeRate` (sats/vB), `dryRun`, and optional `from` and `onSignRequest`.
 * @returns The quote for a dry run; otherwise the transaction ids of each part plus every txid in chain order.
 */
export function sendAsBrc20Prog(
  args: SendAsBrc20ProgArgs & { dryRun: true }
): Promise<Brc20SendQuote>
export function sendAsBrc20Prog(
  args: SendAsBrc20ProgArgs & { dryRun: false }
): Promise<SendAsBrc20ProgResult>
export function sendAsBrc20Prog(
  args: SendAsBrc20ProgArgs
): Promise<Brc20SendQuote | SendAsBrc20ProgResult>
export async function sendAsBrc20Prog(
  args: SendAsBrc20ProgArgs
): Promise<Brc20SendQuote | SendAsBrc20ProgResult> {
  return await sendAsBrc20ProgCore(args)
}

/**
 * Signs a BRC2.0 withdraw chain without broadcasting it, so a relay can broadcast it later. The
 * commit and reveal inscribe `{"p":"brc20-module","op":"withdraw",...}` to the ordinals address; the
 * send moves the inscription to `targetAddress`. The send spends only the reveal output
 * (`<revealTxId>:0`) and pays its fee from that output's postage, so it needs no other wallet UTXO.
 * The three transactions are tested for mempool acceptance as one package. The commit must spend
 * confirmed or broadcast outputs: the call refuses while unbroadcast extra transactions are saved.
 * It also refuses a wallet `canPrepareBrc20ProgWithdraw` rejects, such as a single-address wallet.
 *
 * For a withdraw order, pass the connected ordinals address as `targetAddress`: the same target
 * given to `swap.withdraw` (its default when `targetAddress` is omitted there).
 *
 * `onSignRequest` is called before each wallet prompt with `{ step, total }`; `total` is 2.
 *
 * @param args - `tick`, `amount` (decimal string, as inscribed), `targetAddress`, `feeRate` (sats/vB), and optional `onSignRequest`.
 * @returns The inscription id, each transaction's id and signed hex, and `feeSats`, the miner fees of all three.
 */
export async function prepareBrc20ProgWithdraw(
  args: PrepareBrc20ProgWithdrawArgs
): Promise<PreparedBrc20Withdraw> {
  return await prepareBrc20ProgWithdrawCore(args)
}

/**
 * Whether the connected wallet can prepare a BRC2.0 withdraw chain: it has separate payment and
 * ordinals addresses, and the ordinals address is `p2tr` or `p2wpkh`. A single-address wallet could
 * spend the held reveal output as a cardinal UTXO before the relay sends it, so it cannot.
 *
 * @returns `false` when no wallet is connected, or it cannot hold a withdraw chain.
 */
export function canPrepareBrc20ProgWithdraw(): boolean {
  return canPrepareBrc20ProgWithdrawCore()
}

/**
 * Prices the chain `prepareBrc20ProgWithdraw` signs for the same arguments, without signing. It
 * refuses the same wallets and arguments `prepareBrc20ProgWithdraw` refuses.
 *
 * @param args - `tick`, `amount`, `targetAddress` and `feeRate` (sats/vB).
 * @returns The miner fees of the commit, reveal and send, in sats.
 */
export async function getBrc20ProgWithdrawFee(args: Brc20ProgWithdrawArgs): Promise<number> {
  return await getBrc20ProgWithdrawFeeCore(args)
}

/**
 * Sends a withdraw inscription from its reveal output back to the connected ordinals address and
 * broadcasts it. Input 0 is `<revealTxId>:0` itself, so the send replaces a stuck relay send of the
 * inscription when `feeRate` beats it. The fee comes from cardinal UTXOs and every input signals RBF.
 *
 * `onSignRequest` is called before the wallet prompt with `{ step, total }`; `total` is 1.
 *
 * @param args - `inscriptionId` (`<revealTxId>i0`), `feeRate` (sats/vB), and optional `onSignRequest`.
 * @returns The broadcast transaction's id.
 * @throws {Error} When the reveal output is not at the connected ordinals address, or the wallet cannot cover the fee.
 */
export async function sendBrc20ProgWithdrawToSelf(
  args: SendBrc20ProgWithdrawToSelfArgs
): Promise<{ txId: string }> {
  return await sendBrc20ProgWithdrawToSelfCore(args)
}

export type { TransactArgs, TransactResult } from '../core/brc20-transact'

/**
 * Inscribes a pre-signed legacy EVM transaction as a BRC2.0 `transact` op, so a signature made
 * outside the kit (for example with a BRC2.0 EVM wallet) executes on BRC2.0. Only legacy (type 0)
 * transactions carrying the BRC2.0 EIP-155 chain ID of the current network are accepted. The
 * inscription is padded so its content bytes cover the transaction's gas limit, and its send
 * transaction moves it to `OP_RETURN "BRC20PROG"`.
 *
 * With `dryRun: true` nothing is signed or broadcast and the result is a fee quote.
 * `onSignRequest` is called before each wallet prompt with `{ step, total }`; `total` is 2.
 *
 * @param args - `rawTx` (signed legacy transaction hex, with or without `0x`), `feeRate` (sats/vB), `dryRun`, and optional `onSignRequest`.
 * @returns The quote for a dry run; otherwise the inscription's transaction ids, every txid in chain order, and `txHash`, the BRC2.0 transaction hash (`keccak256(rawTx)`).
 * @throws {Error} When `rawTx` is not a canonically encoded, low-s signed legacy transaction for this network's BRC2.0 chain, carries a non-zero value, sends to the zero address, its gas limit needs more inscription content than fits, or its nonce is below the signer's BRC2.0 account nonce or more than 9 above it, before anything is signed.
 */
export function transact(args: TransactArgs & { dryRun: true }): Promise<Brc20SendQuote>
export function transact(args: TransactArgs & { dryRun: false }): Promise<TransactResult>
export function transact(args: TransactArgs): Promise<Brc20SendQuote | TransactResult>
export async function transact(args: TransactArgs): Promise<Brc20SendQuote | TransactResult> {
  return await transactCore(args)
}

export type { FrBtcResult, UnwrapBtcFromBrc20ProgArgs, WrapBtcToBrc20ProgArgs } from '../core/frbtc'
export { getFrBtcAddress } from '../core/frbtc'

/**
 * Wraps BTC into frBTC held by the wallet's own BRC2.0 address, with no smart wallet involved. One
 * call inscription runs `wrap()` on Subfrost's frBTC contract; its send transaction pays `amount`
 * sats to the frBTC signer, and the contract mints frBTC, less its `premium()` fee, to the ordinals
 * address's BRC2.0 address.
 *
 * With `dryRun: true` nothing is signed or broadcast and the result is a fee quote whose
 * `paymentSats` is the wrapped amount. `onSignRequest` is called before each wallet prompt with
 * `{ step, total }`; `total` is 2.
 *
 * @param args - `amount` (bigint sats, at least 546), `feeRate` (sats/vB), `dryRun`, and optional `onSignRequest`.
 * @returns The quote for a dry run; otherwise the call's transaction ids plus every txid in chain order.
 */
export function wrapBtcToBrc20Prog(
  args: WrapBtcToBrc20ProgArgs & { dryRun: true }
): Promise<Brc20SendQuote>
export function wrapBtcToBrc20Prog(
  args: WrapBtcToBrc20ProgArgs & { dryRun: false }
): Promise<FrBtcResult>
export function wrapBtcToBrc20Prog(
  args: WrapBtcToBrc20ProgArgs
): Promise<Brc20SendQuote | FrBtcResult>
export async function wrapBtcToBrc20Prog(
  args: WrapBtcToBrc20ProgArgs
): Promise<Brc20SendQuote | FrBtcResult> {
  return await wrapBtcToBrc20ProgCore(args)
}

/**
 * Unwraps frBTC held by the wallet's own BRC2.0 address into BTC paid to `recipient`, with no smart
 * wallet involved. One call inscription runs `unwrap2` on Subfrost's frBTC contract, which burns the
 * frBTC and queues the payment; its send transaction pays a 546-sat marker to the frBTC signer, which
 * pays the BTC out in a later Bitcoin transaction.
 *
 * With `dryRun: true` nothing is signed or broadcast and the result is a fee quote. `onSignRequest` is
 * called before each wallet prompt with `{ step, total }`; `total` is 2.
 *
 * @param args - `amount` (bigint sats), `recipient` (Bitcoin address), `feeRate` (sats/vB), `dryRun`, and optional `onSignRequest`.
 * @returns The quote for a dry run; otherwise the call's transaction ids plus every txid in chain order.
 * @throws {Error} When the BRC2.0 frBTC balance is below `amount`, before anything is signed.
 */
export function unwrapBtcFromBrc20Prog(
  args: UnwrapBtcFromBrc20ProgArgs & { dryRun: true }
): Promise<Brc20SendQuote>
export function unwrapBtcFromBrc20Prog(
  args: UnwrapBtcFromBrc20ProgArgs & { dryRun: false }
): Promise<FrBtcResult>
export function unwrapBtcFromBrc20Prog(
  args: UnwrapBtcFromBrc20ProgArgs
): Promise<Brc20SendQuote | FrBtcResult>
export async function unwrapBtcFromBrc20Prog(
  args: UnwrapBtcFromBrc20ProgArgs
): Promise<Brc20SendQuote | FrBtcResult> {
  return await unwrapBtcFromBrc20ProgCore(args)
}

/**
 * Interface representing the result of an inscription and send to OP_RETURN operation, including transaction IDs, signed transaction hexes, inscription ID, postage, and secret used in the minting process. This interface is used to encapsulate the details of the deploy, call and deposit operations in the BRC2.0 programmable module.
 *
 * @property {string} commitTxId - The transaction ID of the commit transaction created during the inscription process.
 * @property {string} revealTxId - The transaction ID of the reveal transaction created during the inscription process.
 * @property {string} signedCommitTxHex - The hexadecimal representation of the signed commit transaction, which can be broadcasted to the network to initiate the inscription process.
 * @property {string} signedRevealTxHex - The hexadecimal representation of the signed reveal transaction, which can be broadcasted to the network to complete the inscription process and transfer the BRC-20 tokens.
 * @property {string} inscriptionId - The unique identifier of the inscription created during the minting process, which can be used to track and reference the specific inscription associated with the deposit or withdrawal operation.
 * @property {number | null} postage - The amount of postage included in the minting transaction, specified in sats. This value may be null if no postage was included.
 * @property {string} secret - A secret value used in the minting process, which may be required for certain operations or for tracking the transaction. This value is typically generated during the minting process and can be used for verification or reference purposes.
 * @property {string} sendToOpReturnTxId - The transaction ID of the transaction created to send the BRC-20 tokens to the OP_RETURN output after the reveal transaction.
 * @property {string} signedSendToOpReturnTxHex - The hexadecimal representation of the signed transaction created to send the BRC-20 tokens to the OP_RETURN output, which can be broadcasted to the network after the reveal transaction.
 */
export interface InscribeAndSendToOpReturn {
  commitTxId: string
  revealTxId: string
  sendToOpReturnTxId: string
  signedCommitTxHex: string
  signedRevealTxHex: string
  signedSendToOpReturnTxHex: string
  inscriptionId: string
  postage: number | null
  secret: string
}

/**
 * Interface representing the result of an inscription and send to OP_RETURN operation, including transaction IDs, signed transaction hexes, inscription ID, postage, and secret used in the minting process. This interface is used to encapsulate the details of the withdrawal operations for BRC-20 tokens in the BRC2.0 programmable module.
 *
 * @property {string} commitTxId - The transaction ID of the commit transaction created during the inscription process.
 * @property {string} revealTxId - The transaction ID of the reveal transaction created during the inscription process.
 * @property {string} signedCommitTxHex - The hexadecimal representation of the signed commit transaction, which can be broadcasted to the network to initiate the inscription process.
 * @property {string} signedRevealTxHex - The hexadecimal representation of the signed reveal transaction, which can be broadcasted to the network to complete the inscription process and transfer the BRC-20 tokens.
 * @property {string} inscriptionId - The unique identifier of the inscription created during the minting process, which can be used to track and reference the specific inscription associated with the deposit or withdrawal operation.
 * @property {number | null} postage - The amount of postage included in the minting transaction, specified in sats. This value may be null if no postage was included.
 * @property {string} secret - A secret value used in the minting process, which may be required for certain operations or for tracking the transaction. This value is typically generated during the minting process and can be used for verification or reference purposes.
 * @property {string} transferTxId - The transaction ID of the transfer transaction created to send the BRC-20 tokens to the target address after the reveal transaction.
 * @property {string} signedTransferTxHex - The hexadecimal representation of the signed transfer transaction, which can be broadcasted to the network to transfer the BRC-20 tokens to the target address after the reveal transaction.
 */
export interface InscribeAndSendToAddress {
  commitTxId: string
  signedCommitTxHex: string
  revealTxId: string
  signedRevealTxHex: string
  inscriptionId: string
  postage: number | null
  secret: string
  transferTxId: string
  signedTransferTxHex: string
}

/**
 * Calls a smart contract on BRC2.0 using either an Ordinals wallet or a Payment wallet, depending on the specified wallet type. This function abstracts the logic for calling a smart contract and allows for flexibility in choosing the wallet type for the transaction.
 *
 * @param contractAddress The address of the smart contract to call.
 * @param calldataHex The calldata to send to the smart contract, encoded as a hexadecimal string.
 * @param estimatedGas The gas the call needs. BRC2.0 grants 12000 gas per inscription content byte, so the kit pads the content with spaces until it grants at least this much.
 * @param feeRate The fee rate to use for the transaction, in satoshis per vbyte.
 * @param postage The amount of postage to include with the transaction, or null if no postage is needed.
 * @param dryRun A boolean indicating whether to perform a dry run of the transaction (i.e., simulate the transaction without actually sending it).
 * @param paymentOpts Optional extra payment output: when `paymentOpts.paymentAmount` is greater than 0, the transaction sends that many sats to `paymentOpts.paymentAddress` (funded by the connected wallet — e.g. a service fee). Omit, or pass a non-positive amount, for no extra payment.
 * @param walletType The type of wallet to use for the transaction, either 'payment' or 'ordinals'. If not specified, defaults to 'payment'.
 * @param commitOpts Optional commit options: `inputs` are outputs of the payment address the commit spends ahead of any extra funding coin selection adds, and `minCommitFee` is the least absolute fee in sats the commit pays. Together they replace an earlier unconfirmed or dropped call package by spending its inputs at a higher fee (see `CommitOpts`). Omit for plain coin selection at the fee rate.
 * @returns The result of the smart contract call, which may vary depending on the wallet type and the specifics of the transaction. The exact structure of the result will depend on the implementation of the callSmartContractFromOrdinalsWallet and callSmartContractFromPaymentWallet functions.
 * @throws An error if an unsupported wallet type is specified, if a commit input is malformed, not an output of the payment address with the given value, or listed with inscriptions, or if there is an issue with the smart contract call.
 */
export async function callSmartContract(
  contractAddress: string,
  calldataHex: string,
  estimatedGas: number,
  feeRate: number,
  postage: number | null,
  dryRun: boolean,
  paymentOpts?: PaymentOpts,
  walletType?: BISWalletPurpose,
  commitOpts?: CommitOpts
): Promise<InscribeAndSendToOpReturn> {
  if (!walletType || walletType === 'ordinals') {
    return await callSmartContractFromOrdinalsWallet(
      contractAddress,
      calldataHex,
      estimatedGas,
      feeRate,
      postage,
      paymentOpts?.paymentAddress || null,
      paymentOpts?.paymentAmount || null,
      dryRun,
      commitOpts
    )
  } else if (walletType === 'payment') {
    return await callSmartContractFromPaymentWallet(
      contractAddress,
      calldataHex,
      estimatedGas,
      feeRate,
      postage,
      paymentOpts?.paymentAddress || null,
      paymentOpts?.paymentAmount || null,
      dryRun,
      commitOpts
    )
  } else {
    throw new Error(`Unsupported wallet type: ${walletType}`)
  }
}

/**
 * Calls a smart contract function by encoding the function call with the provided ABI, function name, and parameters, and then invoking the callSmartContract function to execute the transaction. This function serves as a higher-level abstraction for calling smart contract functions, allowing developers to specify the function and parameters in a more intuitive way without needing to manually encode the calldata.
 *
 * @param contractAddress The address of the smart contract to call.
 * @param abi The ABI (Application Binary Interface) of the smart contract, which defines the functions and their parameters for encoding the function call.
 * @param funcName The name of the function to call on the smart contract, which should be defined in the provided ABI.
 * @param params The parameters to pass to the smart contract function, which should be provided as an array and will be encoded according to the ABI specifications.
 * @param estimatedGas The gas the call needs. BRC2.0 grants 12000 gas per inscription content byte, so the kit pads the content with spaces until it grants at least this much.
 * @param feeRate The fee rate to use for the transaction, in satoshis per vbyte.
 * @param postage The amount of postage to include with the transaction, or null if no postage is needed. Postage may be required for certain transactions to ensure that they are processed in a timely manner, especially during periods of high network congestion.
 * @param dryRun A boolean indicating whether to perform a dry run of the transaction (i.e., simulate the transaction without actually sending it). This can be useful for testing and debugging purposes to ensure that the function call is correctly encoded and that the transaction would succeed before actually sending it to the network.
 * @param paymentOpts Optional extra payment output: when `paymentOpts.paymentAmount` is greater than 0, the transaction sends that many sats to `paymentOpts.paymentAddress` (funded by the connected wallet — e.g. a service fee). Omit, or pass a non-positive amount, for no extra payment.
 * @param walletType The type of wallet to use for the transaction, either 'payment' or 'ordinals'. This parameter allows the caller to specify which wallet implementation to use when executing the smart contract call, providing flexibility in how the transaction is processed based on the capabilities and requirements of the chosen wallet type.
 * @param commitOpts Optional commit options, as in `callSmartContract`: outputs of the payment address the commit spends, and the least fee it pays (see `CommitOpts`).
 * @returns The result of the smart contract call, which may vary depending on the wallet type and the specifics of the transaction. The exact structure of the result will depend on the implementation of the callSmartContractFromOrdinalsWallet and callSmartContractFromPaymentWallet functions, as well as the nature of the smart contract being called and the function being invoked.
 * @throws An error if the ABI is not an object, if the function name is not a string, if the parameters are not an array, if an unsupported wallet type is specified, or if there is an issue with the smart contract call.
 */
export async function callSmartContractAbi(
  contractAddress: string,
  abi: any,
  funcName: string,
  params: any,
  estimatedGas: number,
  feeRate: number,
  postage: number | null,
  dryRun: boolean,
  paymentOpts?: PaymentOpts,
  walletType?: BISWalletPurpose,
  commitOpts?: CommitOpts
): Promise<InscribeAndSendToOpReturn> {
  if (typeof abi != 'object') throw new Error('abi must be an object')
  if (typeof funcName != 'string') throw new Error('func_name must be a string')
  if (!Array.isArray(params)) throw new Error('params must be an array')

  const walletTypeString = walletType || 'payment'

  const encodedFuncCall = evmEncodeFunctionCall(abi, funcName, params)
  return await callSmartContract(
    contractAddress,
    encodedFuncCall,
    estimatedGas,
    feeRate,
    postage,
    dryRun,
    paymentOpts,
    walletTypeString,
    commitOpts
  )
}

/**
 * Deploys a smart contract on BRC2.0 from the ordinals identity. The deploy is inscribed from the
 * ordinals address, so the contract's deployer is `getEvmAddressFromBitcoinAddress(ordinalsAddress)`.
 *
 * @param bytecodeHex - The contract creation bytecode, as a hexadecimal string.
 * @param estimatedGas - The gas the deployment needs. BRC2.0 grants 12000 gas per inscription content byte, so the kit pads the content with spaces until it grants at least this much.
 * @param feeRate - The fee rate in sats/vbyte, an integer.
 * @param postage - The postage in sats for the inscription, or null for none.
 * @param dryRun - If true, the transactions are signed or built but not broadcast.
 * @param paymentOpts - Optional extra payment output: when `paymentOpts.paymentAmount` is greater than 0, the transaction sends that many sats to `paymentOpts.paymentAddress` (funded by the connected wallet). Omit, or pass a non-positive amount, for no extra payment.
 *
 * @returns The commit, reveal and send transaction ids and signed hexes, the inscription id, the postage and the secret.
 * @throws {Error} When the broadcast request fails.
 */
export async function deploySmartContract(
  bytecodeHex: string,
  estimatedGas: number,
  feeRate: number,
  postage: number | null,
  dryRun: boolean,
  paymentOpts?: PaymentOpts
): Promise<InscribeAndSendToOpReturn> {
  return await deploySmartContractCore(
    bytecodeHex,
    estimatedGas,
    feeRate,
    postage,
    paymentOpts?.paymentAddress || null,
    paymentOpts?.paymentAmount || null,
    dryRun
  )
}

/**
 * Deploys a smart contract on BRC2.0 from the ordinals identity, encoding the bytecode with its
 * constructor parameters from the ABI first. The deploy is inscribed from the ordinals address, so the
 * contract's deployer is `getEvmAddressFromBitcoinAddress(ordinalsAddress)`.
 *
 * @param bytecode - The contract creation bytecode, as a hexadecimal string.
 * @param abi - The contract ABI, used to encode the constructor parameters.
 * @param params - The constructor parameters, encoded with the bytecode.
 * @param estimatedGas - The gas the deployment needs. BRC2.0 grants 12000 gas per inscription content byte, so the kit pads the content with spaces until it grants at least this much.
 * @param feeRate - The fee rate in sats/vbyte, an integer.
 * @param postage - The postage in sats for the inscription, or null for none.
 * @param dryRun - If true, the transactions are signed or built but not broadcast.
 * @param paymentOpts - Optional extra payment output: when `paymentOpts.paymentAmount` is greater than 0, the transaction sends that many sats to `paymentOpts.paymentAddress` (funded by the connected wallet). Omit, or pass a non-positive amount, for no extra payment.
 *
 * @returns The commit, reveal and send transaction ids and signed hexes, the inscription id, the postage and the secret.
 * @throws {Error} When the broadcast request fails.
 */
export async function deploySmartContractAbi(
  bytecode: string,
  abi: any,
  params: any[],
  estimatedGas: number,
  feeRate: number,
  postage: number | null,
  dryRun: boolean,
  paymentOpts?: PaymentOpts
): Promise<InscribeAndSendToOpReturn> {
  return await deploySmartContractAbiCore(
    bytecode,
    abi,
    params,
    estimatedGas,
    feeRate,
    postage,
    paymentOpts?.paymentAddress || null,
    paymentOpts?.paymentAmount || null,
    dryRun
  )
}

/**
 * Deposits a BRC-20 token into the BRC2.0 programmable module by creating an inscription with the transfer operation and sending it to the OP_RETURN output. The function takes the token tick, amount, fee rate, and optional payment parameters, creates an inscription with the transfer operation, mints it, and then sends it to an OP_RETURN output with a specific format. It also allows for a dry run mode where the transaction hexes are returned without broadcasting.
 *
 * @param tick - The tick of the BRC-20 token to be deposited, represented as a string. This will be included in the inscription content to indicate which token is being transferred.
 * @param amount - The amount of the BRC-20 token to be deposited, represented as a string. This will be included in the inscription content to indicate how many tokens are being transferred.
 * @param feeRate - The fee rate in sats/vbyte to be used for the transactions involved in the deposit process.
 * @param postage - An optional parameter representing the postage to be included in the minting transaction, specified in sats. If null, no postage will be included.
 * @param dryRun - A boolean flag indicating whether to perform a dry run. If true, the function will return the transaction hexes without broadcasting them to the network. If false, the transactions will be broadcasted after creation.
 * @param paymentOpts - Optional extra payment output: when `paymentOpts.paymentAmount` is greater than 0, the transaction sends that many sats to `paymentOpts.paymentAddress` (funded by the connected wallet — e.g. a service fee). Omit, or pass a non-positive amount, for no extra payment.
 *
 * @returns An object containing details of the deposit process, including transaction IDs, signed transaction hexes, inscription ID, postage, and secret used in the minting process. If dryRun is true, the transactions will not be broadcasted and the hexes will be returned for inspection.
 */
export async function depositToBrc20Prog(
  tick: string,
  amount: string,
  feeRate: number,
  postage: number | null,
  dryRun: boolean,
  paymentOpts?: PaymentOpts
): Promise<InscribeAndSendToOpReturn> {
  return await depositToBrc20ProgCore(
    tick,
    amount,
    feeRate,
    postage,
    paymentOpts?.paymentAddress || null,
    paymentOpts?.paymentAmount || null,
    dryRun
  )
}

/**
 * Withdraws a BRC-20 token from the BRC2.0 programmable module by creating an inscription with the transfer operation and sending it to the OP_RETURN output. The function takes the token tick, amount, target address, fee rate, and optional payment parameters, creates an inscription with the transfer operation, mints it, and then sends it to an OP_RETURN output with a specific format. It also allows for a dry run mode where the transaction hexes are returned without broadcasting.
 *
 * @param tick - The tick of the BRC-20 token to be withdrawn, represented as a string. This will be included in the inscription content to indicate which token is being transferred.
 * @param amount - The amount of the BRC-20 token to be withdrawn, represented as a string. This will be included in the inscription content to indicate how many tokens are being transferred.
 * @param targetAddress - The Bitcoin address to which the withdrawn tokens should be sent. This will be included in the inscription content to indicate the recipient of the tokens.
 * @param feeRate - The fee rate in sats/vbyte to be used for the transactions involved in the withdrawal process.
 * @param postage - An optional parameter representing the postage to be included in the minting transaction, specified in sats. If null, no postage will be included.
 * @param dryRun - A boolean flag indicating whether to perform a dry run. If true, the function will return the transaction hexes without broadcasting them to the network. If false, the transactions will be broadcasted after creation.
 * @param paymentOpts - Optional extra payment output: when `paymentOpts.paymentAmount` is greater than 0, the transaction sends that many sats to `paymentOpts.paymentAddress` (funded by the connected wallet — e.g. a service fee). Omit, or pass a non-positive amount, for no extra payment.
 *
 * @returns An object containing details of the withdrawal process, including transaction IDs, signed transaction hexes, inscription ID, postage, and secret used in the minting process. If dryRun is true, the transactions will not be broadcasted and the hexes will be returned for inspection.
 */
export async function withdrawFromBrc20Prog(
  tick: string,
  amount: string,
  targetAddress: string,
  feeRate: number,
  postage: number | null,
  dryRun: boolean,
  paymentOpts?: PaymentOpts
): Promise<InscribeAndSendToAddress> {
  return await withdrawFromBrc20ProgCore(
    tick,
    amount,
    targetAddress,
    feeRate,
    postage,
    paymentOpts?.paymentAddress || null,
    paymentOpts?.paymentAmount || null,
    dryRun
  )
}
