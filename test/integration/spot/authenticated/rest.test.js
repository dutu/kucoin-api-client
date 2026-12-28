import assert from 'node:assert/strict'
import { describe } from 'node:test'
import {
  authenticatedIt,
  createAuthenticatedClient,
} from '../../authenticated-client.js'

describe('KuCoin Spot authenticated REST', function () {
  const kucoin = createAuthenticatedClient()

  authenticatedIt('returns user account information', async function () {
    const response = await kucoin.account.account.getAccountInfo()
    assert.equal(response.code, '200000')
    assert.ok(response.data)
  })

  authenticatedIt('creates a private WebSocket token', async function () {
    const response = await kucoin.spot.market.getPrivateToken()
    assert.equal(response.code, '200000')
    assert.equal(typeof response.data.token, 'string')
  })
})
