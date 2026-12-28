import assert from 'node:assert/strict'
import { once } from 'node:events'
import {
  authenticatedIt,
  createAuthenticatedClient,
} from '../../authenticated-client.js'

authenticatedIt('connects to an authenticated Futures WebSocket', async function () {
  const webSocket = createAuthenticatedClient().newAuthenticatedWebSocket({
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
