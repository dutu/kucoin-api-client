import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import Kucoin from 'kucoin-api-client'

describe('KuCoin Futures public REST', function () {
  const kucoin = new Kucoin()

  it('returns a public WebSocket connect token', async function () {
    const response = await kucoin.futures.market.getPublicToken()
    assert.equal(response.code, '200000')
    assert.equal(typeof response.data.token, 'string')
    assert.ok(response.data.instanceServers.length > 0)
  })

  it('returns a full orderbook snapshot', async function () {
    const response = await kucoin.futures.market.getFullOrderBook({
      symbol: 'XBTUSDTM',
    })
    assert.equal(response.code, '200000')
    assert.ok(Array.isArray(response.data.asks))
    assert.ok(Array.isArray(response.data.bids))
  })
})
