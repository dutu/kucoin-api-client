import { it } from 'node:test'
import Kucoin from 'kucoin-api-client'

const apiKey = process.env.KUCOIN_API_KEY ?? ''
const apiSecret = process.env.KUCOIN_API_SECRET ?? ''
const apiPassphrase = process.env.KUCOIN_API_PASSPHRASE ?? ''
const apiKeyVersion = process.env.KUCOIN_API_KEY_VERSION ?? ''
const values = [apiKey, apiSecret, apiPassphrase, apiKeyVersion]

if (values.some(Boolean) && values.some((value) => !value)) {
  throw new Error(
    'KUCOIN_API_KEY, KUCOIN_API_SECRET, KUCOIN_API_PASSPHRASE and KUCOIN_API_KEY_VERSION must all be set',
  )
}

export const hasCredentials = values.every(Boolean)
export const authenticatedIt = hasCredentials ? it : it.skip

export function createAuthenticatedClient() {
  return new Kucoin({
    apiKey,
    apiSecret,
    apiPassphrase,
    apiKeyVersion,
  })
}
