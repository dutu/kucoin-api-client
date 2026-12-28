import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import KucoinDefault, { Kucoin } from 'kucoin-api-client'

describe('Package exports', function () {
  it('exports the same Kucoin constructor by default and by name', function () {
    assert.equal(KucoinDefault, Kucoin)
    assert.ok(new Kucoin() instanceof Kucoin)
    assert.throws(() => Kucoin(), TypeError)
  })

  it('exposes REST groups, WebSocket factories and the orderbook manager', function () {
    const kucoin = new Kucoin()
    for (const group of ['account', 'spot', 'margin', 'futures']) {
      assert.equal(typeof kucoin[group], 'object')
    }
    assert.equal(typeof kucoin.newPublicWebSocket, 'function')
    assert.equal(typeof kucoin.newAuthenticatedWebSocket, 'function')
    assert.equal(typeof kucoin.orderbook.subscribe, 'function')
    assert.equal(typeof kucoin.orderbook.unsubscribe, 'function')
  })

  it('requires credentials before creating a spot orderbook WebSocket', function () {
    const kucoin = new Kucoin()
    let webSocketCreated = false
    kucoin.newPublicWebSocket = () => {
      webSocketCreated = true
    }

    assert.throws(
      () => kucoin.orderbook.subscribe({ symbol: 'BTC-USDT' }, () => {}),
      {
        message: 'Authentication requires apiKey, apiSecret, apiPassphrase and apiKeyVersion',
      },
    )
    assert.equal(webSocketCreated, false)
  })

  it('does not expose removed compatibility properties', function () {
    const kucoin = new Kucoin()
    assert.equal('createSpotWebSocketClient' in kucoin, false)
    assert.equal('createFuturesWebSocketClient' in kucoin, false)
    assert.equal('agent' in kucoin, false)
  })
})
