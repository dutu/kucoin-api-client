import assert from 'node:assert/strict'
import { once } from 'node:events'
import { it } from 'node:test'
import Kucoin from 'kucoin-api-client'

it('subscribes to a public Spot ticker channel', async function () {
  const webSocket = new Kucoin().newPublicWebSocket({
    market: 'spot',
    automaticOpen: false,
    reconnect: null,
  })
  const ack = Promise.withResolvers()
  const timer = setTimeout(() => ack.reject(new Error('ticker ack timed out')), 30000)

  try {
    webSocket.subscribe(
      { topic: '/market/ticker:BTC-USDT', response: true },
      (message) => {
        if (message.type === 'ack') ack.resolve(message)
      },
    )
    await webSocket.connect()
    await once(webSocket, 'available', {
      signal: AbortSignal.timeout(30000),
    })
    const message = await ack.promise
    assert.equal(message.type, 'ack')
    assert.equal(typeof message.id, 'string')
  } finally {
    clearTimeout(timer)
    webSocket.close()
  }
})
