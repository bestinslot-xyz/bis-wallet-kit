import { Buffer } from 'node:buffer'
import * as bitcoinjs from 'bitcoinjs-lib'
import * as varuint from 'varuint-bitcoin'

/** The BIP-341 hash of a tapscript leaf. */
export function tapLeafHash(leaf: { script: Buffer; leafVersion: number }): Buffer {
  const length = Buffer.alloc(varuint.encodingLength(leaf.script.length))
  varuint.encode(leaf.script.length, length)
  return bitcoinjs.crypto.taggedHash(
    'TapLeaf',
    Buffer.concat([Buffer.from([leaf.leafVersion]), length, leaf.script])
  )
}

/**
 * The hex leaf hash of each input in `useTweakSignerIdxes` that spends a tapscript leaf, by input
 * index. Extensions look for the wallet's untweaked key in the leaf, so a leaf that holds the
 * tweaked key has to be named to them.
 */
export function tweakedLeafHashes(
  psbt: bitcoinjs.Psbt,
  useTweakSignerIdxes: number[] = []
): Record<number, string> {
  const hashes: Record<number, string> = {}
  for (const i of useTweakSignerIdxes) {
    const leaves = psbt.data.inputs[i]?.tapLeafScript
    if (leaves?.length === 1) hashes[i] = tapLeafHash(leaves[0]!).toString('hex')
  }
  return hashes
}
