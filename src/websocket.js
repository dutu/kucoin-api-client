import { randomUUID } from 'node:crypto'
import Debug from 'debug'
import { ForeverWebSocket } from 'forever-websocket'
import WebSocket from 'ws'

const defaultEndpoints = Object.freeze({
  spot: 'wss://ws-api-spot.kucoin.com/',
  futures: 'wss://ws-api-futures.kucoin.com/',
})
const ignoredConnectionOptions = [
  'agent',
  'createWebSocket',
  'createConnection',
  'followRedirects',
]

const debugPublic = Debug('kucoin:ws:pub')
const debugAuthenticated = Debug('kucoin:ws:auth')

function isObject(value) {
  return value !== null && typeof value === 'object'
}

function getPingId(data) {
  let payload = data
  if (typeof data === 'string') {
    try {
      payload = JSON.parse(data)
    } catch {
      return undefined
    }
  }
  if (!isObject(payload) || payload.type !== 'ping') return undefined
  if (typeof payload.id !== 'string' || payload.id === '') return undefined
  return payload.id
}

function validateMarket(market) {
  if (market !== 'spot' && market !== 'futures') {
    throw new Error('market must be "spot" or "futures"')
  }
}

function logLifecycle(webSocket, debug) {
  if (!debug.enabled) return
  for (const event of [
    'open',
    'close',
    'connectTimeout',
    'timeout',
    'reconnected',
    'delay',
  ]) {
    webSocket.on(event, () => debug(event))
  }
}

function prepareOptions(options) {
  const prepared = { ...options }
  for (const name of ignoredConnectionOptions) delete prepared[name]

  const {
    automaticOpen,
    reconnect,
    timeout,
    connectTimeout,
    ping,
    ...transportOptions
  } = prepared

  const foreverOptions = { automaticOpen: false }
  if (reconnect !== undefined) foreverOptions.reconnect = reconnect
  if (timeout !== undefined) foreverOptions.timeout = timeout
  if (connectTimeout !== undefined) foreverOptions.connectTimeout = connectTimeout
  if (ping !== undefined) foreverOptions.ping = ping

  return {
    shouldOpen: automaticOpen !== false,
    foreverOptions,
    transportOptions,
    hasExplicitPing: ping !== undefined,
    hasExplicitTimeout: timeout !== undefined,
    pingOption: ping,
  }
}

function getTokenDetails(response) {
  const data = response?.data
  const token = data?.token
  const server = data?.instanceServers?.[0]
  if (typeof token !== 'string' || token === '') {
    throw new Error('KuCoin WebSocket token response did not include a token')
  }
  if (
    !isObject(server) ||
    typeof server.endpoint !== 'string' ||
    server.endpoint.trim() === ''
  ) {
    throw new Error('KuCoin WebSocket token response did not include an instance server')
  }

  const pingInterval = Number(server.pingInterval)
  const pingTimeout = Number(server.pingTimeout)
  if (
    !Number.isFinite(pingInterval) ||
    pingInterval <= 0 ||
    !Number.isFinite(pingTimeout) ||
    pingTimeout <= 0
  ) {
    throw new Error('KuCoin WebSocket token response did not include heartbeat settings')
  }

  return {
    token,
    endpoint: server.endpoint,
    pingInterval,
    pingTimeout,
  }
}

function expandedTopics(topic) {
  const separator = topic.lastIndexOf(':')
  if (separator === -1) return [topic]

  const base = topic.slice(0, separator + 1)
  const identifiers = topic.slice(separator + 1).split(',')
  if (identifiers.length === 1) return [topic]
  return identifiers.map((identifier) => base + identifier)
}

function createExchangeError(message) {
  const code =
    typeof message.code === 'string' || typeof message.code === 'number'
      ? message.code
      : undefined
  const detail = typeof message.data === 'string'
    ? message.data.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 500)
    : undefined
  const description = [code, detail]
    .filter((value) => value !== undefined && value !== '')
    .join(': ')

  return Object.assign(
    new Error(
      description === ''
        ? 'KuCoin WebSocket exchange error'
        : `KuCoin WebSocket exchange error: ${description}`,
    ),
    { code },
  )
}

function createSubscriptionStore(debug) {
  const subscriptions = new Map()
  const topics = new Map()

  function invokeCallback(callback, message) {
    try {
      Promise.resolve(callback(message)).catch(() => {
        debug('subscriber callback failed')
      })
    } catch {
      debug('subscriber callback failed')
    }
  }

  function add(subscription, callback) {
    if (subscriptions.has(subscription.id)) {
      throw new Error(`Subscription ID "${subscription.id}" is already in use`)
    }

    const subscriptionTopics = new Set(expandedTopics(subscription.topic))
    subscriptions.set(subscription.id, {
      subscription,
      callback,
      topics: subscriptionTopics,
    })
    for (const topic of subscriptionTopics) {
      topics.set(topic, (topics.get(topic) ?? new Set()).add(subscription.id))
    }
  }

  function remove(id) {
    const entry = subscriptions.get(id)
    if (!entry) return []

    const orphanedTopics = []
    for (const topic of entry.topics) {
      const ids = topics.get(topic)
      ids?.delete(id)
      if (ids?.size === 0) {
        topics.delete(topic)
        orphanedTopics.push(topic)
      }
    }
    subscriptions.delete(id)
    return orphanedTopics
  }

  function find({ id, topic }) {
    if (id !== undefined) {
      const entry = subscriptions.get(id)
      if (!entry) return []
      if (topic !== undefined && entry.subscription.topic !== topic) return []
      return [entry.subscription]
    }
    if (topic !== undefined) {
      return [...subscriptions.values()]
        .filter((entry) => entry.subscription.topic === topic)
        .map((entry) => entry.subscription)
    }
    return []
  }

  function distribute(message) {
    const byId = subscriptions.get(message.id)
    if (byId) {
      invokeCallback(byId.callback, message)
      return true
    }

    const ids = topics.get(message.topic)
    if (!ids) return false
    for (const id of ids) {
      const entry = subscriptions.get(id)
      if (entry) invokeCallback(entry.callback, message)
    }
    return true
  }

  return {
    add,
    remove,
    find,
    distribute,
    values: () => [...subscriptions.values()].map((entry) => entry.subscription),
  }
}

function createManagedWebSocket(
  options,
  {
    market,
    authenticated,
    tokenProvider,
    agent,
    createTransport = (url, socketOptions) => new WebSocket(url, socketOptions),
  },
) {
  validateMarket(market)
  const {
    shouldOpen,
    foreverOptions,
    transportOptions,
    hasExplicitPing,
    hasExplicitTimeout,
    pingOption,
  } = prepareOptions(options)
  const debug = authenticated ? debugAuthenticated : debugPublic
  const connectionInfo = new WeakMap()
  const subscriptions = createSubscriptionStore(debug)
  let available = false

  const effectiveTransportOptions = {
    ...transportOptions,
    ...(agent ? { agent } : {}),
  }

  const webSocket = new ForeverWebSocket(defaultEndpoints[market], {
    ...foreverOptions,
    createWebSocket: async () => {
      const info = getTokenDetails(await tokenProvider())
      const connectId = randomUUID()
      let url
      try {
        url = new URL(info.endpoint)
      } catch {
        throw new Error('KuCoin WebSocket instance server endpoint is invalid')
      }
      url.searchParams.set('token', info.token)
      url.searchParams.set('connectId', connectId)

      const transport = createTransport(
        url.toString(),
        effectiveTransportOptions,
      )
      connectionInfo.set(transport, {
        connectId,
        pingId: connectId,
        pingInterval: info.pingInterval,
        pingTimeout: info.pingTimeout,
      })
      return transport
    },
  })

  function clearPongDeadline(info) {
    if (info.pongDeadline === undefined) return
    clearTimeout(info.pongDeadline)
    info.pongDeadline = undefined
  }

  function startPongDeadline(transport, info) {
    if (info.pongDeadline !== undefined) return

    info.pongDeadline = setTimeout(() => {
      info.pongDeadline = undefined
      if (
        webSocket.ws !== transport ||
        transport.readyState !== WebSocket.OPEN
      ) {
        return
      }

      debug('pong timeout')
      try {
        webSocket.emit('timeout', info.lastPongAt)
      } finally {
        if (
          webSocket.ws === transport &&
          transport.readyState === WebSocket.OPEN
        ) {
          transport.terminate()
        }
      }
    }, info.pingTimeout)
    info.pongDeadline.unref?.()
  }

  const send = webSocket.send.bind(webSocket)
  webSocket.send = (data) => {
    const transport = webSocket.ws
    const info = transport ? connectionInfo.get(transport) : undefined
    const result = send(data)
    if (
      info?.protocolPingData !== undefined &&
      data === info.protocolPingData
    ) {
      const pingId = getPingId(data)
      if (pingId !== undefined) {
        info.pingId = pingId
        startPongDeadline(transport, info)
      }
    }
    return result
  }

  function sendIfAvailable(subscription) {
    if (available) webSocket.send(subscription)
  }

  webSocket.subscribe = (subscription, callback) => {
    if (typeof callback !== 'function') {
      throw new TypeError('A subscription callback function is required')
    }

    const prepared = {
      id: randomUUID(),
      response: true,
      type: 'subscribe',
      ...(subscription ?? {}),
    }
    if (prepared.id === undefined) prepared.id = randomUUID()
    if (typeof prepared.id !== 'string' || prepared.id === '') {
      throw new TypeError('Subscription ID must be a non-empty string')
    }
    if (prepared.type !== 'subscribe') {
      throw new Error(
        `subscription.type ${prepared.type} is not supported. Should be "subscribe" or undefined`,
      )
    }
    if (!prepared.topic) {
      throw new Error('A subscription topic is required')
    }

    subscriptions.add(prepared, callback)
    sendIfAvailable(prepared)
    return prepared.id
  }

  webSocket.unsubscribe = (subscription) => {
    const prepared = {
      type: 'unsubscribe',
      ...(subscription ?? {}),
    }
    if (prepared.type !== 'unsubscribe') {
      throw new Error(
        `subscription.type ${prepared.type} is not supported. Should be "unsubscribe" or undefined`,
      )
    }
    if (prepared.id === undefined && !prepared.topic) {
      throw new Error('A topic is required when id is not provided.')
    }

    const registered = subscriptions.find(prepared)
    for (const current of registered) {
      const message = { ...current, ...prepared }
      const orphanedTopics = subscriptions.remove(current.id)
      for (const topic of orphanedTopics) {
        sendIfAvailable({ ...message, topic })
      }
    }
  }

  webSocket.on('open', () => {
    available = false
    const transport = webSocket.ws
    const info = transport ? connectionInfo.get(transport) : undefined
    if (!info) return

    const updates = {}
    let protocolPingData
    if (!hasExplicitPing) {
      protocolPingData = { id: info.pingId, type: 'ping' }
      updates.ping = {
        interval: info.pingInterval,
        data: protocolPingData,
      }
    } else if (isObject(pingOption) && pingOption.data === undefined) {
      protocolPingData = { id: info.pingId, type: 'ping' }
      updates.ping = {
        ...pingOption,
        data: protocolPingData,
      }
    } else if (isObject(pingOption)) {
      protocolPingData = pingOption.data
    }
    info.protocolPingData = protocolPingData
    info.lastPongAt = Date.now()
    if (!hasExplicitTimeout) {
      updates.timeout = info.pingInterval + info.pingTimeout
    }
    if (Object.keys(updates).length > 0) webSocket.updateOptions(updates)
  })

  webSocket.on('close', () => {
    available = false
    const transport = webSocket.ws
    const info = transport ? connectionInfo.get(transport) : undefined
    if (info) clearPongDeadline(info)
  })

  webSocket.on('message', (data) => {
    let message
    try {
      message = JSON.parse(data.toString())
    } catch {
      debug('invalid message')
      return
    }

    const transport = webSocket.ws
    const info = transport ? connectionInfo.get(transport) : undefined

    if (message?.type === 'welcome') {
      if (message.id === info?.connectId) {
        available = true
        debug('available')
        webSocket.emit('available', message)
      }
      return
    }

    if (message?.type === 'pong' && info && message.id === info.pingId) {
      clearPongDeadline(info)
      info.lastPongAt = Date.now()
      debug('pong')
      webSocket.emit('pong', message)
      return
    }

    if (message?.type === 'error') {
      if (!subscriptions.distribute(message)) {
        debug('exchange error')
        webSocket.emit('error', createExchangeError(message))
      }
      return
    }

    subscriptions.distribute(message)
  })

  webSocket.on('available', () => {
    for (const subscription of subscriptions.values()) webSocket.send(subscription)
  })

  logLifecycle(webSocket, debug)

  if (shouldOpen) void webSocket.connect()
  return webSocket
}

/**
 * Creates a public Classic Spot or Futures WebSocket.
 *
 * @param {Object} [options]
 * @param {Object} config
 * @param {'spot'|'futures'} config.market
 * @param {() => Promise<Object>} config.tokenProvider
 * @param {Object} [config.agent]
 * @param {(url: string, options: Object) => WebSocket} [config.createTransport]
 * @returns {ForeverWebSocket}
 */
export function createPublicWebSocket(options = {}, config) {
  return createManagedWebSocket(options, {
    ...config,
    authenticated: false,
  })
}

/**
 * Creates an authenticated Classic Spot or Futures WebSocket. A fresh token is
 * requested for every connection attempt.
 *
 * @param {Object} [options]
 * @param {Object} config
 * @param {'spot'|'futures'} config.market
 * @param {() => Promise<Object>} config.tokenProvider
 * @param {Object} [config.agent]
 * @param {(url: string, options: Object) => WebSocket} [config.createTransport]
 * @returns {ForeverWebSocket}
 */
export function createAuthenticatedWebSocket(options = {}, config) {
  return createManagedWebSocket(options, {
    ...config,
    authenticated: true,
  })
}
