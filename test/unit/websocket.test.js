import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { stripVTControlCharacters } from 'node:util'
import Debug from 'debug'
import { ForeverWebSocket } from 'forever-websocket'
import Kucoin from 'kucoin-api-client'
import {
  createAuthenticatedWebSocket,
  createPublicWebSocket,
} from '../../src/websocket.js'
import {
  connectAndOpen,
  createSocket,
  flushTasks,
  waitFor,
} from '../helpers/websocket.js'

const credentials = {
  apiKey: 'test-api-key',
  apiSecret: 'test-api-secret',
  apiPassphrase: 'test-api-passphrase',
  apiKeyVersion: '3',
}

function tokenResponse(token, overrides = {}) {
  return {
    code: '200000',
    data: {
      token,
      instanceServers: [
        {
          endpoint: 'wss://ws.example.test/connect',
          encrypt: true,
          protocol: 'websocket',
          pingInterval: 10000,
          pingTimeout: 10000,
          ...overrides,
        },
      ],
    },
  }
}

function connectIdOf(url) {
  return new URL(url).searchParams.get('connectId')
}

async function createAvailablePublicWebSocket(t) {
  const socket = createSocket(t)
  let url
  const webSocket = createPublicWebSocket(
    { automaticOpen: false, reconnect: null },
    {
      market: 'spot',
      tokenProvider: async () => tokenResponse('token'),
      createTransport: (targetUrl) => {
        url = targetUrl
        return socket
      },
    },
  )
  t.after(() => webSocket.close())

  await connectAndOpen(webSocket, socket)
  socket.message({ type: 'welcome', id: connectIdOf(url) })
  return { socket, webSocket }
}

describe('WebSocket factories', function () {
  it('opens public and authenticated factories by default', function (t) {
    const connect = t.mock.method(ForeverWebSocket.prototype, 'connect', () => {})
    const kucoin = new Kucoin(credentials)
    const publicWebSocket = kucoin.newPublicWebSocket()
    const authenticatedWebSocket = kucoin.newAuthenticatedWebSocket()

    assert.equal(connect.mock.callCount(), 2)
    assert.equal(publicWebSocket.url, 'wss://ws-api-spot.kucoin.com/')
    assert.equal(
      authenticatedWebSocket.url,
      'wss://ws-api-spot.kucoin.com/',
    )
    publicWebSocket.close()
    authenticatedWebSocket.close()
  })

  it('supports spot and futures markets and rejects unknown markets', function (t) {
    t.mock.method(ForeverWebSocket.prototype, 'connect', () => {})
    const kucoin = new Kucoin()

    assert.equal(
      kucoin.newPublicWebSocket({ market: 'futures' }).url,
      'wss://ws-api-futures.kucoin.com/',
    )
    assert.throws(
      () => kucoin.newPublicWebSocket({ market: 'margin' }),
      /market must be "spot" or "futures"/,
    )
  })

  it('requires complete credentials only for authenticated WebSockets', function () {
    for (const options of [
      {},
      { apiKey: 'key' },
      { ...credentials, apiPassphrase: '' },
    ]) {
      const kucoin = new Kucoin(options)
      assert.throws(
        () => kucoin.newAuthenticatedWebSocket({ automaticOpen: false }),
        {
          message:
            'Authentication requires apiKey, apiSecret, apiPassphrase and apiKeyVersion',
        },
      )
      const publicWebSocket = kucoin.newPublicWebSocket({
        automaticOpen: false,
        reconnect: null,
      })
      publicWebSocket.close()
    }
  })
})

describe('WebSocket transport and lifecycle', function () {
  it('fixes token-controlled routing and ignores transport overrides', async function (t) {
    const socket = createSocket(t)
    const sharedAgent = {}
    const transport = t.mock.fn(() => socket)
    const ignored = t.mock.fn()
    const webSocket = createPublicWebSocket(
      {
        automaticOpen: false,
        reconnect: null,
        handshakeTimeout: 2500,
        agent: { suspicious: true },
        createWebSocket: ignored,
        createConnection: ignored,
        followRedirects: true,
      },
      {
        market: 'spot',
        tokenProvider: async () => tokenResponse('sensitive-token'),
        agent: sharedAgent,
        createTransport: transport,
      },
    )
    t.after(() => webSocket.close())

    await webSocket.connect()

    assert.equal(ignored.mock.callCount(), 0)
    const [url, options] = transport.mock.calls[0].arguments
    assert.equal(new URL(url).searchParams.get('token'), 'sensitive-token')
    assert.deepEqual(options, {
      handshakeTimeout: 2500,
      agent: sharedAgent,
    })
  })

  it('waits for welcome, flushes subscriptions and restores them after reconnect', async function (t) {
    const first = createSocket(t)
    const second = createSocket(t)
    const sockets = [first, second]
    const urls = []
    let tokensRequested = 0
    const callback = t.mock.fn()
    const onError = t.mock.fn()
    const webSocket = createPublicWebSocket(
      {
        automaticOpen: false,
        reconnect: { initialDelay: 1, maxDelay: 1, randomizeDelay: false },
      },
      {
        market: 'spot',
        tokenProvider: async () => tokenResponse(`token-${tokensRequested++}`),
        createTransport: (url) => {
          urls.push(url)
          return sockets.shift()
        },
      },
    )
    t.after(() => webSocket.close())
    webSocket.on('error', onError)

    const subscriptionId = webSocket.subscribe(
      { topic: '/market/ticker:BTC-USDT', response: true },
      callback,
    )
    assert.equal(first.send.mock.callCount(), 0)

    await webSocket.connect()
    first.open()
    first.message({ type: 'welcome', id: 'not-this-connection' })
    assert.equal(first.send.mock.callCount(), 0)

    const firstConnectId = connectIdOf(urls[0])
    first.message({ type: 'welcome', id: firstConnectId })
    assert.equal(first.send.mock.callCount(), 1)
    assert.deepEqual(JSON.parse(first.send.mock.calls[0].arguments[0]), {
      id: subscriptionId,
      response: true,
      topic: '/market/ticker:BTC-USDT',
      type: 'subscribe',
    })

    first.message({
      type: 'message',
      id: subscriptionId,
      topic: '/market/ticker:BTC-USDT',
      data: { price: '1' },
    })
    assert.equal(callback.mock.callCount(), 1)

    first.message({ type: 'error', id: firstConnectId, msg: 'ignored' })
    assert.equal(callback.mock.callCount(), 1)
    assert.equal(onError.mock.callCount(), 1)
    assert.ok(onError.mock.calls[0].arguments[0] instanceof Error)

    first.close()
    assert.ok(await waitFor(() => urls.length === 2))
    assert.equal(tokensRequested, 2)
    assert.equal(new URL(urls[0]).searchParams.get('token'), 'token-0')
    assert.equal(new URL(urls[1]).searchParams.get('token'), 'token-1')
    assert.notEqual(connectIdOf(urls[0]), connectIdOf(urls[1]))

    second.open()
    assert.equal(second.send.mock.callCount(), 0)
    second.message({ type: 'welcome', id: connectIdOf(urls[1]) })
    assert.equal(second.send.mock.callCount(), 1)
    assert.equal(JSON.parse(second.send.mock.calls[0].arguments[0]).id, subscriptionId)
  })

  it('routes subscription errors to their callbacks', async function (t) {
    const { socket, webSocket } = await createAvailablePublicWebSocket(t)
    const error = {
      id: 'subscription-id',
      type: 'error',
      code: 404,
      data: 'topic does not exist',
    }
    const callback = t.mock.fn()
    const onError = t.mock.fn()
    webSocket.on('error', onError)

    webSocket.subscribe(
      { id: error.id, topic: '/market/invalid-topic' },
      callback,
    )
    socket.message(error)

    assert.equal(onError.mock.callCount(), 0)
    assert.equal(callback.mock.callCount(), 1)
    assert.deepEqual(callback.mock.calls[0].arguments[0], error)
  })

  it('routes topic-scoped errors to every matching callback', async function (t) {
    const { socket, webSocket } = await createAvailablePublicWebSocket(t)
    const topic = '/market/ticker:BTC-USDT,ETH-USDT'
    const error = {
      type: 'error',
      topic: '/market/ticker:ETH-USDT',
      code: 429,
      data: 'subscription limit exceeded',
    }
    const firstCallback = t.mock.fn()
    const secondCallback = t.mock.fn()
    const onError = t.mock.fn()
    webSocket.on('error', onError)

    webSocket.subscribe({ topic }, firstCallback)
    webSocket.subscribe({ topic }, secondCallback)
    socket.message(error)

    assert.equal(onError.mock.callCount(), 0)
    assert.deepEqual(
      [firstCallback, secondCallback].map((callback) =>
        callback.mock.calls[0].arguments[0],
      ),
      [error, error],
    )
  })

  it('isolates synchronous subscriber callback errors from other subscribers', async function (t) {
    const { socket, webSocket } = await createAvailablePublicWebSocket(t)
    const topic = '/market/ticker:BTC-USDT'
    const failingCallback = () => {
      throw new Error('subscriber failed')
    }
    const healthyCallback = t.mock.fn()

    webSocket.subscribe({ topic }, failingCallback)
    webSocket.subscribe({ topic }, healthyCallback)
    socket.message({
      type: 'message',
      topic,
      data: { price: '1' },
    })

    assert.equal(healthyCallback.mock.callCount(), 1)
  })

  it('handles rejected async subscriber callbacks', async function (t) {
    const unhandledRejections = []
    const onUnhandledRejection = (reason) => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)
    t.after(() => process.off('unhandledRejection', onUnhandledRejection))

    const { socket, webSocket } = await createAvailablePublicWebSocket(t)
    const topic = '/market/ticker:BTC-USDT'
    const failingCallback = async () => {
      throw new Error('async subscriber failed')
    }
    const healthyCallback = t.mock.fn()

    webSocket.subscribe({ topic }, failingCallback)
    webSocket.subscribe({ topic }, healthyCallback)
    socket.message({
      type: 'message',
      topic,
      data: { price: '1' },
    })
    await flushTasks()

    assert.equal(healthyCallback.mock.callCount(), 1)
    assert.deepEqual(unhandledRejections, [])
  })

  it('emits sanitized local errors for connection-level exchange errors', async function (t) {
    const { socket, webSocket } = await createAvailablePublicWebSocket(t)
    const onError = t.mock.fn()
    webSocket.on('error', onError)

    socket.message({
      id: 'connection-id',
      type: 'error',
      code: 401,
      data: 'authentication required\ncredential details',
      token: 'do-not-expose',
    })

    assert.equal(onError.mock.callCount(), 1)
    const [error] = onError.mock.calls[0].arguments
    assert.ok(error instanceof Error)
    assert.equal(error.code, 401)
    assert.equal(
      error.message,
      'KuCoin WebSocket exchange error: 401: authentication required credential details',
    )
    assert.ok(!error.message.includes('connection-id'))
    assert.ok(!('token' in error))
  })

  it('uses heartbeat settings returned for each connection', async function (t) {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
    const socket = createSocket(t)
    let url
    const webSocket = createPublicWebSocket(
      { automaticOpen: false, reconnect: null },
      {
        market: 'futures',
        tokenProvider: async () =>
          tokenResponse('token', { pingInterval: 100, pingTimeout: 50 }),
        createTransport: (targetUrl) => {
          url = targetUrl
          return socket
        },
      },
    )

    await connectAndOpen(webSocket, socket)
    t.mock.timers.tick(99)
    assert.equal(socket.send.mock.callCount(), 0)
    t.mock.timers.tick(1)
    assert.equal(socket.send.mock.callCount(), 1)
    assert.deepEqual(JSON.parse(socket.send.mock.calls[0].arguments[0]), {
      id: connectIdOf(url),
      type: 'ping',
    })
    socket.message({ type: 'pong', id: connectIdOf(url) })
    t.mock.timers.tick(50)
    assert.equal(socket.terminate.mock.callCount(), 0)
    webSocket.close()
  })

  it('tracks custom ping payloads and matches their pong IDs', async function (t) {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
    const socket = createSocket(t)
    const pingData = { id: 'custom-ping-id', type: 'ping' }
    const webSocket = createPublicWebSocket(
      {
        automaticOpen: false,
        reconnect: null,
        ping: { interval: 20, data: pingData },
      },
      {
        market: 'spot',
        tokenProvider: async () =>
          tokenResponse('token', { pingInterval: 100, pingTimeout: 50 }),
        createTransport: () => socket,
      },
    )
    t.after(() => webSocket.close())
    const onPong = t.mock.fn()
    const onTimeout = t.mock.fn()
    webSocket.on('pong', onPong)
    webSocket.on('timeout', onTimeout)

    await connectAndOpen(webSocket, socket)
    t.mock.timers.tick(20)

    assert.equal(socket.send.mock.callCount(), 1)
    assert.deepEqual(
      JSON.parse(socket.send.mock.calls[0].arguments[0]),
      pingData,
    )

    socket.message({ type: 'pong', id: 'not-this-ping' })
    assert.equal(onPong.mock.callCount(), 0)
    socket.message({ type: 'pong', id: pingData.id, timestamp: 1 })
    assert.equal(onPong.mock.callCount(), 1)
    assert.equal(onPong.mock.calls[0].arguments[0].timestamp, 1)

    t.mock.timers.tick(19)
    assert.equal(socket.terminate.mock.callCount(), 0)
    t.mock.timers.tick(1)
    assert.equal(socket.send.mock.callCount(), 2)
    t.mock.timers.tick(49)
    assert.equal(socket.terminate.mock.callCount(), 0)
    t.mock.timers.tick(1)
    assert.equal(onTimeout.mock.callCount(), 1)
    assert.equal(socket.terminate.mock.callCount(), 1)
  })

  for (const [name, pingData] of [
    ['plain-text payloads', 'plain-text-ping'],
    ['JSON pings without an ID', { type: 'ping' }],
    ['JSON payloads with a non-ping type', { id: 'custom-id', type: 'message' }],
  ]) {
    it(`does not arm pong deadlines for ${name}`, async function (t) {
      t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
      const socket = createSocket(t)
      const webSocket = createPublicWebSocket(
        {
          automaticOpen: false,
          reconnect: null,
          timeout: 1000,
          ping: { interval: 20, data: pingData },
        },
        {
          market: 'spot',
          tokenProvider: async () =>
            tokenResponse('token', { pingInterval: 20, pingTimeout: 50 }),
          createTransport: () => socket,
        },
      )
      t.after(() => webSocket.close())
      const onTimeout = t.mock.fn()
      webSocket.on('timeout', onTimeout)

      await connectAndOpen(webSocket, socket)
      t.mock.timers.tick(20)
      assert.equal(
        socket.send.mock.calls[0].arguments[0],
        typeof pingData === 'string' ? pingData : JSON.stringify(pingData),
      )

      for (let elapsed = 10; elapsed <= 60; elapsed += 10) {
        t.mock.timers.tick(10)
        socket.message({
          type: 'message',
          topic: '/market/ticker:BTC-USDT',
          data: { price: String(elapsed) },
        })
      }

      assert.equal(onTimeout.mock.callCount(), 0)
      assert.equal(socket.terminate.mock.callCount(), 0)
    })
  }

  it('reconnects when pongs are missing despite market traffic', async function (t) {
    t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
    const firstSocket = createSocket(t)
    const secondSocket = createSocket(t)
    const sockets = [firstSocket, secondSocket]
    const urls = []
    const createTransport = t.mock.fn((targetUrl) => {
      urls.push(targetUrl)
      return sockets.shift()
    })
    const webSocket = createPublicWebSocket(
      {
        automaticOpen: false,
        reconnect: { initialDelay: 10, maxDelay: 10, randomizeDelay: false },
      },
      {
        market: 'spot',
        tokenProvider: async () =>
          tokenResponse('token', { pingInterval: 20, pingTimeout: 70 }),
        createTransport,
      },
    )
    t.after(() => webSocket.close())
    const onTimeout = t.mock.fn()
    webSocket.on('timeout', onTimeout)

    await connectAndOpen(webSocket, firstSocket)
    const connectId = connectIdOf(urls[0])
    firstSocket.message({ type: 'welcome', id: connectId })

    for (let elapsed = 10; elapsed <= 80; elapsed += 10) {
      t.mock.timers.tick(10)
      firstSocket.message({
        type: 'message',
        topic: '/market/ticker:BTC-USDT',
        data: { price: String(elapsed) },
      })
    }
    firstSocket.message({ type: 'pong', id: 'not-this-connection' })

    assert.equal(firstSocket.send.mock.callCount(), 4)
    assert.equal(firstSocket.terminate.mock.callCount(), 0)
    t.mock.timers.tick(9)
    assert.equal(firstSocket.terminate.mock.callCount(), 0)
    t.mock.timers.tick(1)

    assert.equal(onTimeout.mock.callCount(), 1)
    assert.equal(firstSocket.terminate.mock.callCount(), 1)

    await flushTasks()
    t.mock.timers.tick(10)
    await flushTasks()
    assert.equal(createTransport.mock.callCount(), 2)
  })

  it('keeps a topic subscribed until every matching callback is removed', async function (t) {
    const { socket, webSocket } = await createAvailablePublicWebSocket(t)
    const topic = '/market/ticker:BTC-USDT'
    const firstCallback = t.mock.fn()
    const secondCallback = t.mock.fn()
    const firstId = webSocket.subscribe({ topic }, firstCallback)
    const secondId = webSocket.subscribe({ topic }, secondCallback)
    const sentAfterSubscribing = socket.send.mock.callCount()

    webSocket.unsubscribe({ id: firstId })
    assert.equal(socket.send.mock.callCount(), sentAfterSubscribing)

    socket.message({
      type: 'message',
      topic,
      data: { price: '1' },
    })
    assert.equal(firstCallback.mock.callCount(), 0)
    assert.equal(secondCallback.mock.callCount(), 1)

    webSocket.unsubscribe({ id: secondId })
    assert.equal(socket.send.mock.callCount(), sentAfterSubscribing + 1)
    assert.deepEqual(
      JSON.parse(socket.send.mock.calls.at(-1).arguments[0]),
      {
        id: secondId,
        response: true,
        topic,
        type: 'unsubscribe',
      },
    )
  })

  it('rejects duplicate subscription IDs without changing existing state', async function (t) {
    const { socket, webSocket } = await createAvailablePublicWebSocket(t)
    const firstTopic = '/market/ticker:BTC-USDT'
    const secondTopic = '/market/ticker:ETH-USDT'
    const firstCallback = t.mock.fn()
    const secondCallback = t.mock.fn()
    const id = 'shared-id'

    webSocket.subscribe({ id, topic: firstTopic }, firstCallback)
    const sentAfterFirstSubscription = socket.send.mock.callCount()

    assert.throws(
      () => webSocket.subscribe({ id, topic: secondTopic }, secondCallback),
      {
        message: 'Subscription ID "shared-id" is already in use',
      },
    )
    assert.equal(socket.send.mock.callCount(), sentAfterFirstSubscription)

    socket.message({
      type: 'message',
      topic: firstTopic,
      data: { price: '1' },
    })
    socket.message({
      type: 'message',
      topic: secondTopic,
      data: { price: '2' },
    })
    assert.equal(firstCallback.mock.callCount(), 1)
    assert.equal(secondCallback.mock.callCount(), 0)

    webSocket.unsubscribe({ id })
    assert.deepEqual(
      socket.send.mock.calls
        .map((call) => JSON.parse(call.arguments[0]))
        .filter((message) => message.type === 'unsubscribe'),
      [{ id, response: true, topic: firstTopic, type: 'unsubscribe' }],
    )
  })

  it('generates missing subscription IDs and routes messages by topic', async function (t) {
    const { socket, webSocket } = await createAvailablePublicWebSocket(t)
    const firstTopic = '/market/ticker:BTC-USDT'
    const secondTopic = '/market/ticker:ETH-USDT'
    const firstCallback = t.mock.fn()
    const secondCallback = t.mock.fn()

    const firstId = webSocket.subscribe({ topic: firstTopic }, firstCallback)
    const secondId = webSocket.subscribe(
      { id: undefined, topic: secondTopic },
      secondCallback,
    )
    const uuidPattern =
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    assert.match(firstId, uuidPattern)
    assert.match(secondId, uuidPattern)
    assert.notEqual(firstId, secondId)

    assert.deepEqual(
      socket.send.mock.calls.map((call) => JSON.parse(call.arguments[0])),
      [
        {
          id: firstId,
          response: true,
          topic: firstTopic,
          type: 'subscribe',
        },
        {
          id: secondId,
          response: true,
          topic: secondTopic,
          type: 'subscribe',
        },
      ],
    )

    socket.message({
      type: 'message',
      topic: '/market/ticker:SOL-USDT',
      data: { price: '1' },
    })
    assert.equal(firstCallback.mock.callCount(), 0)
    assert.equal(secondCallback.mock.callCount(), 0)

    socket.message({
      type: 'message',
      topic: secondTopic,
      data: { price: '2' },
    })
    assert.equal(firstCallback.mock.callCount(), 0)
    assert.equal(secondCallback.mock.callCount(), 1)
  })

  it('rejects non-string and empty explicit subscription IDs', async function (t) {
    const { socket, webSocket } = await createAvailablePublicWebSocket(t)
    const topic = '/market/ticker:BTC-USDT'
    const callback = t.mock.fn()
    const sentAfterSetup = socket.send.mock.callCount()

    for (const id of ['', null, 0, false, {}, []]) {
      assert.throws(
        () => webSocket.subscribe({ id, topic }, callback),
        {
          name: 'TypeError',
          message: 'Subscription ID must be a non-empty string',
        },
      )
    }

    assert.equal(socket.send.mock.callCount(), sentAfterSetup)
    socket.message({
      type: 'message',
      topic,
      data: { price: '1' },
    })
    assert.equal(callback.mock.callCount(), 0)
  })

  it('removes all matching local callbacks when unsubscribing by topic', async function (t) {
    const { socket, webSocket } = await createAvailablePublicWebSocket(t)
    const topic = '/market/ticker:BTC-USDT'
    const firstCallback = t.mock.fn()
    const secondCallback = t.mock.fn()
    webSocket.subscribe({ topic }, firstCallback)
    webSocket.subscribe({ topic }, secondCallback)
    const sentAfterSubscribing = socket.send.mock.callCount()

    webSocket.unsubscribe({ topic })

    assert.equal(socket.send.mock.callCount(), sentAfterSubscribing + 1)
    const message = JSON.parse(
      socket.send.mock.calls.at(-1).arguments[0],
    )
    assert.equal(message.type, 'unsubscribe')
    assert.equal(message.topic, topic)

    socket.message({
      type: 'message',
      topic,
      data: { price: '1' },
    })
    assert.equal(firstCallback.mock.callCount(), 0)
    assert.equal(secondCallback.mock.callCount(), 0)
  })

  it('unsubscribes only topics released by overlapping multi-symbol subscriptions', async function (t) {
    const { socket, webSocket } = await createAvailablePublicWebSocket(t)
    const firstCallback = t.mock.fn()
    const secondCallback = t.mock.fn()
    const firstId = webSocket.subscribe(
      { topic: '/market/ticker:BTC-USDT,ETH-USDT' },
      firstCallback,
    )
    const secondId = webSocket.subscribe(
      { topic: '/market/ticker:ETH-USDT,SOL-USDT' },
      secondCallback,
    )

    webSocket.unsubscribe({ id: firstId })
    assert.deepEqual(
      socket.send.mock.calls
        .map((call) => JSON.parse(call.arguments[0]))
        .filter((message) => message.type === 'unsubscribe')
        .map((message) => message.topic),
      ['/market/ticker:BTC-USDT'],
    )

    socket.message({
      type: 'message',
      topic: '/market/ticker:ETH-USDT',
      data: { price: '2' },
    })
    assert.equal(firstCallback.mock.callCount(), 0)
    assert.equal(secondCallback.mock.callCount(), 1)

    webSocket.unsubscribe({ id: secondId })
    assert.deepEqual(
      socket.send.mock.calls
        .map((call) => JSON.parse(call.arguments[0]))
        .filter((message) => message.type === 'unsubscribe')
        .map((message) => message.topic),
      [
        '/market/ticker:BTC-USDT',
        '/market/ticker:ETH-USDT',
        '/market/ticker:SOL-USDT',
      ],
    )
  })

  it('filters KuCoin protocol pongs and emits them locally', async function (t) {
    const socket = createSocket(t)
    let url
    const webSocket = createPublicWebSocket(
      { automaticOpen: false, reconnect: null },
      {
        market: 'spot',
        tokenProvider: async () => tokenResponse('token'),
        createTransport: (targetUrl) => {
          url = targetUrl
          return socket
        },
      },
    )
    t.after(() => webSocket.close())
    const pong = t.mock.fn()
    webSocket.on('pong', pong)

    await connectAndOpen(webSocket, socket)
    const connectId = connectIdOf(url)
    socket.message({ type: 'welcome', id: connectId })
    socket.message({ type: 'pong', id: connectId, timestamp: 1 })

    assert.equal(pong.mock.callCount(), 1)
    assert.equal(pong.mock.calls[0].arguments[0].timestamp, 1)
  })

  it('propagates token-request failures and does not create a transport', async function (t) {
    const createTransport = t.mock.fn()
    const webSocket = createAuthenticatedWebSocket(
      { automaticOpen: false, reconnect: null },
      {
        market: 'spot',
        tokenProvider: async () => {
          throw new Error('token request failed')
        },
        createTransport,
      },
    )
    const onError = t.mock.fn()
    webSocket.on('error', onError)

    await webSocket.connect()
    assert.equal(createTransport.mock.callCount(), 0)
    assert.equal(onError.mock.callCount(), 1)
    assert.equal(onError.mock.calls[0].arguments[0].message, 'token request failed')
  })

  it('does not log tokens, query parameters, credentials or messages', async function (t) {
    const previousNamespaces = Debug.disable()
    t.after(() => Debug.enable(previousNamespaces))
    Debug.enable('kucoin:ws:*')
    const log = t.mock.method(Debug, 'log', () => {})
    const socket = createSocket(t)
    let url
    const webSocket = createAuthenticatedWebSocket(
      { automaticOpen: false, reconnect: null },
      {
        market: 'spot',
        tokenProvider: async () => tokenResponse('sensitive-token'),
        createTransport: (targetUrl) => {
          url = targetUrl
          return socket
        },
      },
    )
    t.after(() => webSocket.close())

    await connectAndOpen(webSocket, socket)
    const connectId = connectIdOf(url)
    socket.message({ type: 'welcome', id: connectId })
    webSocket.subscribe(
      { topic: '/account/balance' },
      () => {},
    )
    socket.message({ type: 'pong', id: connectId })
    socket.close()
    await flushTasks()

    const messages = log.mock.calls
      .map((call) => stripVTControlCharacters(call.arguments.join(' ')))
      .join('\n')
    assert.match(messages, /kucoin:ws:auth open/)
    assert.match(messages, /kucoin:ws:auth available/)
    assert.doesNotMatch(
      messages,
      /sensitive-token|connectId|token=|api-key|balance|subscribe/,
    )
  })
})
