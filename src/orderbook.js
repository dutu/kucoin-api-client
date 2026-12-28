import { EventEmitter } from 'node:events'
import Debug from 'debug'
import { setTimeout as delay } from 'node:timers/promises'

const baseTopics = Object.freeze({
  spot: '/market/level2:',
  futures: '/contractMarket/level2:',
})
const maxBufferedUpdates = 1000
const debugOrderbook = Debug('kucoin:orderbook')

function assertMarket(market) {
  if (market !== 'spot' && market !== 'futures') {
    throw new Error('market must be "spot" or "futures"')
  }
}

function assertDepth(depth) {
  if (depth !== undefined && (!Number.isInteger(depth) || depth <= 0)) {
    throw new TypeError('depth must be a positive integer')
  }
}

function copyLevels(levels, depth) {
  if (!Array.isArray(levels)) return []
  const selectedLevels = depth === undefined ? levels : levels.slice(0, depth)
  return selectedLevels
    .filter((level) => Array.isArray(level) && level.length >= 2)
    .map(([price, size]) => [String(price), String(size)])
}

function numeric(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function cloneSnapshot(snapshot) {
  return {
    ...snapshot,
    asks: copyLevels(snapshot.asks),
    bids: copyLevels(snapshot.bids),
  }
}

function cloneSnapshotAtDepth(snapshot, depth) {
  return {
    sequence: snapshot.sequence,
    time: snapshot.time,
    asks: copyLevels(snapshot.asks, depth),
    bids: copyLevels(snapshot.bids, depth),
  }
}

function compareSpotUpdates(left, right) {
  return left.sequenceStart - right.sequenceStart || left.sequenceEnd - right.sequenceEnd
}

function compareFuturesUpdates(left, right) {
  return left.sequence - right.sequence
}

class OrderbookManager extends EventEmitter {
  #symbol
  #market
  #webSocket
  #getSnapshot
  #debug
  #book
  #bookSequence
  #cache = []
  #snapshotController
  #isActive = true
  #connectionAvailable = false
  #subscriptionActive = false

  constructor({ symbol, market, createWebSocket, getSnapshot, debug = debugOrderbook }) {
    super()
    this.#symbol = symbol
    this.#market = market
    this.#getSnapshot = getSnapshot
    this.#debug = debug
    this.#webSocket = createWebSocket(market, { automaticOpen: false })
    this.#webSocket.subscribe(
      {
        type: 'subscribe',
        topic: baseTopics[market] + symbol,
        response: true,
      },
      this.#onWebSocketMessage,
    )
    this.#webSocket.on('available', this.#onAvailable)
    this.#webSocket.on('close', this.#onClose)
    this.#webSocket.on('error', this.#onWebSocketError)
    void this.#webSocket.connect()
  }

  get currentOrderbook() {
    return this.#book
  }

  destroy() {
    if (!this.#isActive) return
    this.#isActive = false
    this.#snapshotController?.abort()
    this.#snapshotController = undefined
    this.#cache = []
    this.#book = undefined
    this.#bookSequence = undefined
    this.removeAllListeners()

    this.#webSocket.unsubscribe({
      type: 'unsubscribe',
      topic: baseTopics[this.#market] + this.#symbol,
      response: true,
    })
    this.#webSocket.close()
  }

  #onAvailable = () => {
    if (!this.#isActive) return
    this.#connectionAvailable = true
    this.#subscriptionActive = false
    this.#loseSynchronization()
  }

  #onClose = () => {
    if (!this.#isActive) return
    this.#connectionAvailable = false
    this.#subscriptionActive = false
    this.#loseSynchronization()
  }

  #onWebSocketError = () => {
    if (!this.#isActive) return
    this.#debug('snapshot or WebSocket error')
    this.#subscriptionActive = false
    this.#loseSynchronization()
  }

  #loseSynchronization() {
    this.#snapshotController?.abort()
    this.#snapshotController = undefined
    this.#cache = []
    this.#book = undefined
    this.#bookSequence = undefined
    this.emit('orderbook', undefined)
  }

  #parseWebSocketMessage = (message) => {
    if (!this.#isActive || message?.type !== 'message' || !message.data) return undefined

    if (this.#market === 'spot' && message.subject === 'trade.l2update') {
      const sequenceStart = numeric(message.data.sequenceStart)
      const sequenceEnd = numeric(message.data.sequenceEnd)
      if (sequenceStart === undefined || sequenceEnd === undefined) return undefined

      const changes = []
      for (const side of ['asks', 'bids']) {
        for (const change of message.data.changes?.[side] ?? []) {
          if (!Array.isArray(change) || change.length < 3) continue
          const sequence = numeric(change[2])
          if (sequence === undefined) continue
          changes.push({
            price: change[0],
            size: change[1],
            sequence,
            side,
          })
        }
      }

      return {
        sequenceStart,
        sequenceEnd,
        sequenceValue: message.data.sequenceEnd,
        changes,
        time: message.data.time,
      }
    }

    if (this.#market === 'futures' && message.subject === 'level2') {
      const sequence = numeric(message.data.sequence ?? message.sn)
      if (sequence === undefined || typeof message.data.change !== 'string') {
        return undefined
      }
      const [price, sideName, size] = message.data.change.split(',')
      const side = sideName === 'buy' ? 'bids' : sideName === 'sell' ? 'asks' : undefined
      if (!side || price === undefined || size === undefined) return undefined

      return {
        sequence,
        sequenceValue: message.data.sequence ?? message.sn,
        changes: [{ price, size, sequence, side }],
        time: message.data.timestamp,
      }
    }

    return undefined
  }

  #onWebSocketMessage = (message) => {
    if (message?.type === 'error') {
      this.#onWebSocketError()
      return
    }

    if (message?.type === 'ack') {
      this.#activateSubscription()
      return
    }

    const update = this.#parseWebSocketMessage(message)
    if (!update) return

    if (!this.#book) {
      this.#cache.push(update)
      if (this.#cache.length > maxBufferedUpdates) this.#cache.shift()
      this.#activateSubscription()
      return
    }

    const result = this.#applyLiveUpdate(update)
    if (result === 'gap') {
      this.#loseSynchronization()
      this.#cache = [update]
      this.#startSnapshot()
    } else if (result?.changed) {
      this.emit('orderbook', this.#book, {
        minModifiedIndex: result.minModifiedIndex ?? 0,
      })
    }
  }

  #activateSubscription() {
    if (
      !this.#isActive ||
      !this.#connectionAvailable ||
      this.#subscriptionActive
    ) {
      return
    }
    this.#subscriptionActive = true
    this.#startSnapshot()
  }

  #applyLiveUpdate(update) {
    if (this.#market === 'spot') {
      if (update.sequenceEnd <= this.#bookSequence) return { changed: false }
      if (update.sequenceStart > this.#bookSequence + 1) return 'gap'
      return this.#applySpotChanges(update)
    }

    if (update.sequence <= this.#bookSequence) return { changed: false }
    if (update.sequence !== this.#bookSequence + 1) return 'gap'
    return this.#applyFuturesChanges(update)
  }

  #applySpotChanges(update) {
    let minModifiedIndex
    const changes = [...update.changes].sort((left, right) => left.sequence - right.sequence)
    for (const change of changes) {
      if (change.sequence <= this.#bookSequence || change.sequence > update.sequenceEnd) continue
      const modifiedIndex = this.#applyChange(change)
      if (
        modifiedIndex !== undefined &&
        (minModifiedIndex === undefined || modifiedIndex < minModifiedIndex)
      ) {
        minModifiedIndex = modifiedIndex
      }
    }

    this.#book.sequence = update.sequenceValue
    this.#book.time = update.time
    this.#bookSequence = update.sequenceEnd
    return { changed: minModifiedIndex !== undefined, minModifiedIndex }
  }

  #applyFuturesChanges(update) {
    const minModifiedIndex = this.#applyChange(update.changes[0])
    this.#book.sequence = update.sequenceValue
    if (update.time !== undefined) this.#book.time = update.time
    this.#bookSequence = update.sequence
    return { changed: minModifiedIndex !== undefined, minModifiedIndex }
  }

  #applyChange(change) {
    const side = change.side
    const price = Number(change.price)
    if (!Number.isFinite(price) || (side !== 'asks' && side !== 'bids')) return undefined
    const normalizedPrice = String(change.price)
    const normalizedSize = String(change.size)
    this.#book[side] ??= []
    const levels = this.#book[side]

    if (price === 0) return undefined

    if (Number(normalizedSize) === 0) {
      const index = levels.findIndex((entry) => Number(entry[0]) === price)
      if (index === -1) return undefined
      levels.splice(index, 1)
      return index
    }

    let index = levels.findIndex((entry) => {
      const entryPrice = Number(entry[0])
      return side === 'asks' ? entryPrice >= price : entryPrice <= price
    })

    if (index === -1) {
      levels.push([normalizedPrice, normalizedSize])
      return levels.length - 1
    }
    if (Number(levels[index][0]) === price) {
      levels[index][1] = normalizedSize
      return index
    }

    levels.splice(index, 0, [normalizedPrice, normalizedSize])
    return index
  }

  #validateSpotChain(snapshotSequence) {
    let current = snapshotSequence
    const applicable = []
    const updates = [...this.#cache].sort(compareSpotUpdates)

    for (const update of updates) {
      if (update.sequenceEnd <= current) continue
      if (update.sequenceStart > current + 1) return undefined
      applicable.push(update)
      current = update.sequenceEnd
    }
    return applicable
  }

  #validateFuturesChain(snapshotSequence) {
    let current = snapshotSequence
    const applicable = []
    const updates = [...this.#cache].sort(compareFuturesUpdates)

    for (const update of updates) {
      if (update.sequence <= current) continue
      if (update.sequence !== current + 1) return undefined
      applicable.push(update)
      current = update.sequence
    }
    return applicable
  }

  #synchronize(snapshot) {
    if (
      !snapshot ||
      numeric(snapshot.sequence) === undefined ||
      !Array.isArray(snapshot.asks) ||
      !Array.isArray(snapshot.bids)
    ) {
      throw new Error('Invalid orderbook snapshot')
    }

    const sequence = numeric(snapshot.sequence)
    const applicable = this.#market === 'spot'
      ? this.#validateSpotChain(sequence)
      : this.#validateFuturesChain(sequence)

    if (!applicable) {
      this.#cache = this.#cache.filter((update) => {
        const updateSequence = this.#market === 'spot' ? update.sequenceEnd : update.sequence
        return updateSequence > sequence
      })
      return false
    }

    this.#book = cloneSnapshot(snapshot)
    this.#bookSequence = sequence
    let minModifiedIndex
    for (const update of applicable) {
      const result = this.#market === 'spot'
        ? this.#applySpotChanges(update)
        : this.#applyFuturesChanges(update)
      if (
        result.minModifiedIndex !== undefined &&
        (minModifiedIndex === undefined || result.minModifiedIndex < minModifiedIndex)
      ) {
        minModifiedIndex = result.minModifiedIndex
      }
    }
    this.#cache = []
    this.#debug('%s %s synchronized at %s', this.#market, this.#symbol, this.#bookSequence)
    this.emit('orderbook', this.#book, {
      initial: true,
      minModifiedIndex: minModifiedIndex ?? 0,
    })
    return true
  }

  #startSnapshot() {
    this.#snapshotController?.abort()
    const controller = new AbortController()
    this.#snapshotController = controller
    void this.#snapshotLoop(controller)
  }

  async #snapshotLoop(controller) {
    let retryDelay = 50
    while (this.#isActive && !controller.signal.aborted) {
      try {
        const response = await this.#getSnapshot(
          this.#market,
          this.#symbol,
          controller.signal,
        )
        if (controller.signal.aborted) return
        if (this.#synchronize(response?.data)) {
          if (this.#snapshotController === controller) {
            this.#snapshotController = undefined
          }
          return
        }
      } catch {
        if (controller.signal.aborted) return
        this.#debug('%s %s snapshot request failed', this.#market, this.#symbol)
      }

      if (controller.signal.aborted) return
      try {
        await delay(retryDelay, undefined, { signal: controller.signal })
      } catch {
        return
      }
      retryDelay = Math.min(retryDelay * 2, 10000)
    }
  }
}

function subscriptionKey(symbol, market) {
  return JSON.stringify([market, symbol])
}

function depthKey(depth) {
  return depth === undefined ? 'full' : `${typeof depth}:${String(depth)}`
}

/**
 * Creates a manager for shared Spot and Futures orderbook subscriptions.
 *
 * @param {Object} options
 * @param {(market: string, symbol: string, signal: AbortSignal) => Promise<Object>} options.getSnapshot
 * @param {(market: string, options: Object) => import('forever-websocket').ForeverWebSocket} options.createWebSocket
 * @returns {{subscribe: Function, unsubscribe: Function}}
 */
export function createOrderbookSubscriptionManager({
  getSnapshot,
  createWebSocket,
}) {
  const managers = new Map()
  const registrations = new Map()

  function invokeSubscriber(callback, ...args) {
    try {
      Promise.resolve(callback(...args)).catch(() => {
        debugOrderbook('orderbook subscriber callback failed')
      })
    } catch {
      debugOrderbook('orderbook subscriber callback failed')
    }
  }

  function sendToSubscriber(
    { callback, depth },
    orderbook,
    params,
  ) {
    if (!orderbook) {
      invokeSubscriber(callback, orderbook)
      return
    }
    if (depth === undefined) {
      invokeSubscriber(callback, cloneSnapshot(orderbook))
      return
    }
    if (!params?.initial && params?.minModifiedIndex >= Number(depth)) return

    invokeSubscriber(callback, cloneSnapshotAtDepth(orderbook, depth))
  }

  function subscribe({ symbol, market = 'spot', depth }, callback) {
    assertMarket(market)
    if (typeof callback !== 'function') {
      throw new TypeError('A subscription callback function is required')
    }
    assertDepth(depth)

    const managerKey = subscriptionKey(symbol, market)
    let manager = managers.get(managerKey)
    if (!manager) {
      manager = new OrderbookManager({
        symbol,
        market,
        createWebSocket,
        getSnapshot,
      })
      managers.set(managerKey, manager)
    }

    let byDepth = registrations.get(managerKey)
    if (!byDepth) {
      byDepth = new Map()
      registrations.set(managerKey, byDepth)
    }

    const key = depthKey(depth)
    let subscribers = byDepth.get(key)
    if (!subscribers) {
      subscribers = new Set()
      byDepth.set(key, subscribers)
    }

    const registration = {
      callback,
      depth,
      handler: (orderbook, params) => sendToSubscriber(registration, orderbook, params),
    }
    subscribers.add(registration)
    manager.on('orderbook', registration.handler)

    if (manager.currentOrderbook) {
      sendToSubscriber(registration, manager.currentOrderbook, { initial: true })
    }
  }

  function unsubscribe({ symbol, market = 'spot', depth }, callback) {
    assertMarket(market)
    assertDepth(depth)
    const managerKey = subscriptionKey(symbol, market)
    const manager = managers.get(managerKey)
    const byDepth = registrations.get(managerKey)
    const key = depthKey(depth)
    const subscribers = byDepth?.get(key)
    const registration = [...(subscribers ?? [])].find(
      (entry) => entry.callback === callback,
    )

    if (!manager || !registration) {
      throw new Error(
        `Callback is not registered as a listener for orderbook ${market}:${symbol}:${depth}`,
      )
    }

    subscribers.delete(registration)
    manager.removeListener('orderbook', registration.handler)
    if (subscribers.size === 0) byDepth.delete(key)
    if (byDepth.size === 0) registrations.delete(managerKey)

    if (manager.listenerCount('orderbook') === 0) {
      manager.destroy()
      managers.delete(managerKey)
    }
  }

  return { subscribe, unsubscribe }
}
