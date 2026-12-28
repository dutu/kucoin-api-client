import assert from 'node:assert/strict'
import { describe } from 'node:test'
import {
  authenticatedIt,
  createAuthenticatedClient,
} from '../../authenticated-client.js'

describe('KuCoin Futures authenticated REST', function () {
  const kucoin = createAuthenticatedClient()

  authenticatedIt('returns the futures account overview', async function () {
    const response = await kucoin.account.account.getFuturesAccount()
    assert.equal(response.code, '200000')
    assert.ok(response.data)
  })

  authenticatedIt('creates a private Futures WebSocket token', async function () {
    const response = await kucoin.futures.market.getPrivateToken()
    assert.equal(response.code, '200000')
    assert.equal(typeof response.data.token, 'string')
  })
})
