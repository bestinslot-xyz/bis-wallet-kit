declare global {
  interface Window {
    // Providers
    unisat?: UniSat
    okxwallet?: any
    XverseProviders?: any
  }
}

interface UniSat {
  requestAccounts: () => Promise<string[]>
  getAccounts: () => Promise<string[]>
  on: (event: 'accountsChanged', handler: (accounts: string[]) => void) => void
  removeListener: (event: 'accountsChanged', handler: (accounts: string[]) => void) => void
  getNetwork: () => Promise<'livenet' | 'testnet'>
  switchNetwork: (network: string) => Promise<void>
  /** The active chain, e.g. `{ enum: 'BITCOIN_SIGNET' }`; absent before UniSat added chains. */
  getChain?: () => Promise<{ enum: string }>
  /** Switches to a chain by its enum, e.g. `'BITCOIN_SIGNET'`; absent before UniSat added chains. */
  switchChain?: (chain: string) => Promise<unknown>
  signMessage: (message: string, type?: 'ecdsa' | 'bip322-simple') => Promise<string>
  signPsbt: (psbt: any, options?: any) => Promise<string>
  /** Signs several PSBT hexes in one prompt; absent before UniSat added batch signing. */
  signPsbts?: (psbts: string[], options?: any[]) => Promise<string[]>
  pushPsbt: (psbt: any) => Promise<string>
  getPublicKey: () => Promise<string>
  sendBitcoin: (toAddress: string, amountSats: number) => Promise<string>
}

export {}
