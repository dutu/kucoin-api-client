import assert from 'node:assert/strict'
import { once } from 'node:events'
import { it } from 'node:test'
import Kucoin from 'kucoin-api-client'

it('connects to a public Futures WebSocket', async function () {
  const webSocket = new Kucoin().newPublicWebSocket({
    market: 'futures',
    automaticOpen: false,
    reconnect: null,
  })

  try {
    await webSocket.connect()
    const [message] = await once(webSocket, 'available', {
      signal: AbortSignal.timeout(30000),
    })
    assert.equal(message.type, 'welcome')
  } finally {
    webSocket.close()
  }
})
