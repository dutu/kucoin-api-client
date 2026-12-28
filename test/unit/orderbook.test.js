import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { describe, it } from 'node:test'
import { createOrderbookSubscriptionManager } from '../../src/orderbook.js'
import { flushTasks, waitFor } from '../helpers/websocket.js'

class FakeManagedWebSocket extends EventEmitter {
  connected = false
  closed = false
  subscription
  callback
  unsubscribeMessage

  connect() {
    this.connected = true
  }

  subscribe(subscription, callback) {
    this.subscription = subscription
    this.callback = callback
  }

  unsubscribe(subscription) {
    this.unsubscribeMessage = subscription
  }

  close() {
    this.closed = true
  }

  makeAvailable() {
    this.emit('available', { type: 'welcome' })
  }

  ack() {
    this.push({ type: 'ack' })
  }

  push(message) {
    this.callback(message)
  }
}

function spotSnapshot(sequence, overrides = {}) {
  return {
    data: {
      sequence: String(sequence),
      time: 10,
      asks: [
        ['100', '1'],
        ['101', '2'],
        ['102', '3'],
        ['103', '4'],
      ],
      bids: [
        ['90', '5'],
        ['89', '6'],
      ],
      ...overrides,
    },
  }
}

function spotUpdate({ start, end, asks = [], bids = [], time = 20 }) {
  return {
    type: 'message',
    subject: 'trade.l2update',
    data: {
      sequenceStart: start,
      sequenceEnd: end,
      time,
      changes: { asks, bids },
    },
  }
}

describe('Orderbook subscriptions', function () {
  it('waits for subscription acknowledgement before requesting a snapshot', async function () {
    let socket
    let snapshotRequests = 0
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => {
        snapshotRequests += 1
        return spotSnapshot(10)
      },
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const callback = () => {}

    manager.subscribe({ symbol: 'BTC-USDT' }, callback)
    socket.makeAvailable()
    await flushTasks()
    assert.equal(snapshotRequests, 0)

    socket.ack()
    await flushTasks()
    assert.equal(snapshotRequests, 1)

    manager.unsubscribe({ symbol: 'BTC-USDT' }, callback)
  })

  it('starts snapshot synchronization after the first valid orderbook update', async function () {
    let socket
    let snapshotRequests = 0
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => {
        snapshotRequests += 1
        return spotSnapshot(10)
      },
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const updates = []
    const callback = (book) => updates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, callback)
    socket.makeAvailable()
    socket.push({
      type: 'message',
      subject: 'trade.l2update',
      data: { sequenceStart: 'invalid', sequenceEnd: 'invalid' },
    })
    await flushTasks()
    assert.equal(snapshotRequests, 0)

    socket.push(spotUpdate({ start: 10, end: 11 }))
    await flushTasks()

    assert.equal(snapshotRequests, 1)
    assert.equal(updates.filter(Boolean)[0].sequence, 11)

    manager.unsubscribe({ symbol: 'BTC-USDT' }, callback)
  })

  it('notifies subscribers when the WebSocket reports a transport error', function () {
    let socket
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => spotSnapshot(10),
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const updates = []
    const callback = (book) => updates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, callback)
    socket.emit('error', new Error('token request failed'))
    socket.emit('error', new Error('proxy connection failed'))

    assert.deepEqual(updates, [undefined, undefined])

    manager.unsubscribe({ symbol: 'BTC-USDT' }, callback)
  })

  it('loses synchronization when a subscription receives an exchange error', async function () {
    let socket
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => spotSnapshot(10),
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const updates = []
    const callback = (book) => updates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, callback)
    socket.makeAvailable()
    socket.ack()
    await flushTasks()
    assert.equal(updates.at(-1).sequence, '10')

    socket.push({
      type: 'error',
      code: 404,
      data: 'topic does not exist',
    })

    assert.equal(updates.at(-1), undefined)

    const lateUpdates = []
    const lateCallback = (book) => lateUpdates.push(book)
    manager.subscribe({ symbol: 'BTC-USDT' }, lateCallback)
    assert.deepEqual(lateUpdates, [])

    manager.unsubscribe({ symbol: 'BTC-USDT' }, lateCallback)
    manager.unsubscribe({ symbol: 'BTC-USDT' }, callback)
  })

  it('resynchronizes after an exchange error when a valid update arrives', async function () {
    let socket
    let snapshotRequests = 0
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => {
        snapshotRequests += 1
        return spotSnapshot(10)
      },
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const updates = []
    const callback = (book) => updates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, callback)
    socket.makeAvailable()
    socket.ack()
    await flushTasks()
    assert.equal(snapshotRequests, 1)
    assert.equal(updates.at(-1).sequence, '10')

    socket.push({
      type: 'error',
      code: 404,
      data: 'topic does not exist',
    })
    assert.equal(snapshotRequests, 1)
    assert.equal(updates.at(-1), undefined)

    socket.push(spotUpdate({ start: 11, end: 11, asks: [['103', '0', '11']] }))
    await flushTasks()

    assert.equal(snapshotRequests, 2)
    assert.equal(updates.at(-1).sequence, 11)
    assert.deepEqual(updates.at(-1).asks, [
      ['100', '1'],
      ['101', '2'],
      ['102', '3'],
    ])

    manager.unsubscribe({ symbol: 'BTC-USDT' }, callback)
  })

  it('clears shared orderbook state when the WebSocket reports an error', async function () {
    let socket
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => spotSnapshot(10),
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const firstUpdates = []
    const secondUpdates = []
    const firstCallback = (book) => firstUpdates.push(book)
    const secondCallback = (book) => secondUpdates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, firstCallback)
    manager.subscribe({ symbol: 'BTC-USDT' }, secondCallback)
    socket.makeAvailable()
    socket.ack()
    await flushTasks()

    assert.equal(firstUpdates.at(-1).sequence, '10')
    assert.equal(secondUpdates.at(-1).sequence, '10')

    socket.emit('error', new Error('connection lost'))

    assert.equal(firstUpdates.at(-1), undefined)
    assert.equal(secondUpdates.at(-1), undefined)

    const lateUpdates = []
    const lateCallback = (book) => lateUpdates.push(book)
    manager.subscribe({ symbol: 'BTC-USDT' }, lateCallback)
    assert.deepEqual(lateUpdates, [])

    manager.unsubscribe({ symbol: 'BTC-USDT' }, lateCallback)
    manager.unsubscribe({ symbol: 'BTC-USDT' }, secondCallback)
    manager.unsubscribe({ symbol: 'BTC-USDT' }, firstCallback)
  })

  it('aborts an in-flight snapshot when the WebSocket reports an error', async function () {
    let socket
    let snapshotSignal
    let resolveSnapshot
    let snapshotRequests = 0
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: (_market, _symbol, signal) => {
        snapshotRequests += 1
        if (snapshotRequests > 1) return spotSnapshot(10)
        snapshotSignal = signal
        return new Promise((resolve) => {
          resolveSnapshot = resolve
        })
      },
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const updates = []
    const callback = (book) => updates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, callback)
    socket.makeAvailable()
    socket.ack()
    await flushTasks()
    assert.equal(snapshotSignal.aborted, false)

    socket.push(spotUpdate({ start: 11, end: 11 }))
    socket.emit('error', new Error('connection lost'))
    assert.equal(snapshotSignal.aborted, true)
    const deliveryCountAfterError = updates.length

    resolveSnapshot(spotSnapshot(10))
    await flushTasks()
    assert.equal(updates.length, deliveryCountAfterError)
    assert.equal(updates.at(-1), undefined)

    socket.makeAvailable()
    socket.ack()
    await flushTasks()

    assert.equal(snapshotRequests, 2)
    assert.equal(updates.filter(Boolean).at(-1).sequence, '10')

    manager.unsubscribe({ symbol: 'BTC-USDT' }, callback)
  })

  it('requires depth to be a positive integer', async function () {
    let socket
    let webSocketsCreated = 0
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => spotSnapshot(10),
      createWebSocket: () => {
        webSocketsCreated += 1
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const callback = () => {}
    const error = {
      name: 'TypeError',
      message: 'depth must be a positive integer',
    }

    for (const depth of [0, -1, 1.5, NaN, Infinity, '2']) {
      assert.throws(
        () => manager.subscribe({ symbol: 'BTC-USDT', depth }, callback),
        error,
        `depth ${String(depth)} should be rejected`,
      )
    }
    assert.equal(webSocketsCreated, 0)

    manager.subscribe({ symbol: 'BTC-USDT', depth: 1 }, callback)
    socket.makeAvailable()
    socket.ack()
    await flushTasks()

    assert.equal(webSocketsCreated, 1)
    socket.push(
      spotUpdate({
        start: 10,
        end: 11,
        asks: [['101', '0', '11'], ['102', '9', '11']],
      }),
    )

    assert.throws(
      () => manager.unsubscribe({ symbol: 'BTC-USDT', depth: 0 }, callback),
      error,
    )
    assert.equal(socket.closed, false)

    manager.unsubscribe({ symbol: 'BTC-USDT', depth: 1 }, callback)
  })

  it('shares one feed, supports multiple subscribers and handles omitted depth', async function () {
    const sockets = []
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => spotSnapshot(10),
      createWebSocket: (market, options) => {
        const socket = new FakeManagedWebSocket()
        sockets.push({ socket, market, options })
        return socket
      },
    })
    const full = () => {}
    const depthTwoA = () => {}
    const depthTwoB = () => {}
    const fullUpdates = []
    const depthAUpdates = []
    const depthBUpdates = []

    const fullCallback = (book, params) => {
      full(book, params)
      fullUpdates.push([book, params])
    }
    const depthCallbackA = (book) => {
      depthTwoA(book)
      depthAUpdates.push(book)
    }
    const depthCallbackB = (book) => {
      depthTwoB(book)
      depthBUpdates.push(book)
    }
    manager.subscribe({ symbol: 'BTC-USDT' }, fullCallback)
    manager.subscribe({ symbol: 'BTC-USDT', depth: 2 }, depthCallbackA)
    manager.subscribe({ symbol: 'BTC-USDT', depth: 2 }, depthCallbackB)

    assert.equal(sockets.length, 1)
    assert.deepEqual(sockets[0].options, { automaticOpen: false })
    assert.equal(sockets[0].market, 'spot')
    assert.equal(sockets[0].socket.subscription.topic, '/market/level2:BTC-USDT')

    sockets[0].socket.makeAvailable()
    sockets[0].socket.ack()
    await flushTasks()

    const fullBooks = () => fullUpdates.map(([book]) => book).filter(Boolean)
    const depthABooks = () => depthAUpdates.filter(Boolean)
    const depthBBooks = () => depthBUpdates.filter(Boolean)
    assert.equal(fullBooks().length, 1)
    assert.equal(fullBooks()[0].asks.length, 4)
    assert.deepEqual(depthABooks()[0].asks, [
      ['100', '1'],
      ['101', '2'],
    ])
    assert.deepEqual(depthBBooks()[0].bids, [
      ['90', '5'],
      ['89', '6'],
    ])

    sockets[0].socket.push(
      spotUpdate({
        start: 10,
        end: 12,
        asks: [
          ['101', '0', '11'],
          ['99', '7', '12'],
          ['102', '9', '10'],
        ],
        bids: [['90', '8', '11']],
      }),
    )

    assert.equal(fullBooks().length, 2)
    assert.equal(fullBooks()[1].sequence, 12)
    assert.deepEqual(fullBooks()[1].asks, [
      ['99', '7'],
      ['100', '1'],
      ['102', '3'],
      ['103', '4'],
    ])
    assert.deepEqual(depthABooks().at(-1).asks, [
      ['99', '7'],
      ['100', '1'],
    ])
    assert.deepEqual(depthBBooks().at(-1).bids, [
      ['90', '8'],
      ['89', '6'],
    ])

    const fullCountBeforeDuplicate = fullBooks().length
    sockets[0].socket.push(spotUpdate({ start: 11, end: 12, asks: [['99', '0', '12']] }))
    assert.equal(fullBooks().length, fullCountBeforeDuplicate)

    sockets[0].socket.push(
      spotUpdate({ start: 12, end: 13, asks: [['103', '9', '13']] }),
    )
    assert.equal(fullBooks().length, fullCountBeforeDuplicate + 1)
    assert.equal(depthABooks().length, 2, 'outside-depth updates should be filtered')

    manager.unsubscribe({ symbol: 'BTC-USDT' }, fullCallback)
    assert.equal(sockets[0].socket.closed, false)
    manager.unsubscribe({ symbol: 'BTC-USDT', depth: 2 }, depthCallbackA)
    assert.equal(sockets[0].socket.closed, false)
    manager.unsubscribe({ symbol: 'BTC-USDT', depth: 2 }, depthCallbackB)

    assert.equal(sockets[0].socket.closed, true)
    assert.equal(
      sockets[0].socket.unsubscribeMessage.topic,
      '/market/level2:BTC-USDT',
    )
  })

  it('delivers an initial depth-limited book when buffered updates only affect deeper levels', async function () {
    let socket
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => spotSnapshot(10),
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const updates = []
    const callback = (book) => updates.push(book)
    const books = () => updates.filter(Boolean)

    manager.subscribe({ symbol: 'BTC-USDT', depth: 2 }, callback)
    socket.makeAvailable()
    socket.push(
      spotUpdate({
        start: 10,
        end: 11,
        asks: [['103', '9', '11']],
      }),
    )
    await flushTasks()

    assert.equal(books().length, 1)
    assert.equal(books()[0].sequence, 11)
    assert.deepEqual(books()[0].asks, [
      ['100', '1'],
      ['101', '2'],
    ])
    assert.deepEqual(books()[0].bids, [
      ['90', '5'],
      ['89', '6'],
    ])

    socket.push(
      spotUpdate({
        start: 11,
        end: 12,
        asks: [['103', '0', '12']],
      }),
    )
    assert.equal(books().length, 1, 'outside-depth incremental updates should be filtered')

    manager.unsubscribe({ symbol: 'BTC-USDT', depth: 2 }, callback)
  })

  it('delivers the synchronized book immediately to a newly registered depth subscriber', async function () {
    let socket
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => spotSnapshot(10),
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const fullCallback = () => {}
    const updates = []
    const depthCallback = (book) => updates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, fullCallback)
    socket.makeAvailable()
    socket.ack()
    await flushTasks()

    manager.subscribe({ symbol: 'BTC-USDT', depth: 2 }, depthCallback)

    assert.equal(updates.length, 1)
    assert.equal(updates[0].sequence, '10')
    assert.deepEqual(updates[0].asks, [
      ['100', '1'],
      ['101', '2'],
    ])
    assert.deepEqual(updates[0].bids, [
      ['90', '5'],
      ['89', '6'],
    ])

    manager.unsubscribe({ symbol: 'BTC-USDT', depth: 2 }, depthCallback)
    manager.unsubscribe({ symbol: 'BTC-USDT' }, fullCallback)
  })

  it('isolates delivered orderbooks from internal and subscriber state', async function () {
    let socket
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => spotSnapshot(10),
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const fullUpdates = []
    const depthUpdates = []
    const fullBooks = () => fullUpdates.filter(Boolean)
    const depthBooks = () => depthUpdates.filter(Boolean)
    const fullCallback = (book) => fullUpdates.push(book)
    const depthCallback = (book) => depthUpdates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, fullCallback)
    manager.subscribe({ symbol: 'BTC-USDT', depth: 2 }, depthCallback)
    socket.makeAvailable()
    socket.ack()
    await flushTasks()

    fullBooks()[0].asks[0][1] = '999'
    fullBooks()[0].asks.push(['1', '1'])
    depthBooks()[0].asks[0][1] = '999'
    depthBooks()[0].asks.push(['1', '1'])

    socket.push(
      spotUpdate({
        start: 10,
        end: 11,
        asks: [['102', '0', '11']],
        bids: [['89', '7', '11']],
      }),
    )

    assert.deepEqual(fullBooks()[1].asks, [
      ['100', '1'],
      ['101', '2'],
      ['103', '4'],
    ])
    assert.deepEqual(fullBooks()[1].bids, [
      ['90', '5'],
      ['89', '7'],
    ])
    assert.deepEqual(depthBooks()[1].asks, [
      ['100', '1'],
      ['101', '2'],
    ])

    manager.unsubscribe({ symbol: 'BTC-USDT', depth: 2 }, depthCallback)
    manager.unsubscribe({ symbol: 'BTC-USDT' }, fullCallback)
  })

  it('isolates subscriber callback errors from synchronization and delivery', async function (t) {
    let socket
    let snapshotRequests = 0
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => {
        snapshotRequests += 1
        return spotSnapshot(10)
      },
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const failingCallback = () => {
      throw new Error('subscriber failed')
    }
    const updates = []
    const books = () => updates.filter(Boolean)
    const healthyCallback = (book) => updates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, failingCallback)
    manager.subscribe({ symbol: 'BTC-USDT' }, healthyCallback)
    t.after(() => {
      manager.unsubscribe({ symbol: 'BTC-USDT' }, failingCallback)
      manager.unsubscribe({ symbol: 'BTC-USDT' }, healthyCallback)
    })

    socket.makeAvailable()
    socket.ack()
    await flushTasks()

    assert.equal(snapshotRequests, 1)
    assert.equal(books().length, 1)
    assert.equal(books()[0].sequence, '10')
    assert.equal(
      await waitFor(() => snapshotRequests > 1, 100),
      false,
      'callback errors should not start another snapshot request',
    )

    socket.push(spotUpdate({ start: 10, end: 11, asks: [['103', '0', '11']] }))

    assert.equal(books().length, 2)
    assert.equal(Number(books()[1].sequence), 11)
    assert.equal(snapshotRequests, 1)
  })

  it('handles rejected async subscriber callbacks', async function (t) {
    let socket
    const unhandledRejections = []
    const onUnhandledRejection = (reason) => {
      unhandledRejections.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)
    t.after(() => process.off('unhandledRejection', onUnhandledRejection))

    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => spotSnapshot(10),
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const failingCallback = async () => {
      throw new Error('async subscriber failed')
    }
    const updates = []
    const books = () => updates.filter(Boolean)
    const healthyCallback = (book) => updates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, failingCallback)
    manager.subscribe({ symbol: 'BTC-USDT' }, healthyCallback)
    t.after(() => {
      manager.unsubscribe({ symbol: 'BTC-USDT' }, failingCallback)
      manager.unsubscribe({ symbol: 'BTC-USDT' }, healthyCallback)
    })

    socket.makeAvailable()
    socket.ack()
    await flushTasks()

    assert.equal(books().length, 1)
    assert.deepEqual(unhandledRejections, [])
  })

  it('replays cached updates onto a snapshot and recovers from sequence gaps and reconnects', async function () {
    const sockets = []
    const snapshots = [spotSnapshot(10), spotSnapshot(20), spotSnapshot(30)]
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => snapshots.shift(),
      createWebSocket: () => {
        const socket = new FakeManagedWebSocket()
        sockets.push(socket)
        return socket
      },
    })
    const updates = []
    const callback = (book) => updates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, callback)
    sockets[0].makeAvailable()
    sockets[0].push(
      spotUpdate({
        start: 10,
        end: 12,
        asks: [
          ['101', '0', '11'],
          ['99', '7', '12'],
        ],
      }),
    )
    await flushTasks()

    const books = () => updates.filter(Boolean)
    assert.equal(books().length, 1)
    assert.equal(books()[0].sequence, 12)
    assert.equal(books()[0].asks[0][0], '99')

    sockets[0].push(spotUpdate({ start: 14, end: 14, asks: [['98', '1', '14']] }))
    await flushTasks()

    assert.equal(books().at(-1).sequence, '20')
    assert.equal(updates.some((book) => book === undefined), true)

    sockets[0].emit('close', 1006, Buffer.alloc(0))
    sockets[0].makeAvailable()
    await flushTasks()
    assert.equal(books().at(-1).sequence, '20')

    sockets[0].ack()
    await flushTasks()
    assert.equal(updates.at(-1).sequence, '30')

    manager.unsubscribe({ symbol: 'BTC-USDT' }, callback)
  })

  it('bounds updates buffered while snapshot synchronization is pending', async function () {
    let socket
    let snapshotRequests = 0
    let resolveFirstSnapshot
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: (_market, _symbol, signal) => {
        snapshotRequests += 1
        if (snapshotRequests === 1) {
          return new Promise((resolve) => {
            resolveFirstSnapshot = resolve
          })
        }
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason))
        })
      },
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const callback = () => {}

    manager.subscribe({ symbol: 'BTC-USDT' }, callback)
    socket.makeAvailable()
    socket.ack()
    await flushTasks()
    assert.equal(snapshotRequests, 1)

    for (let sequence = 11; sequence <= 2011; sequence += 1) {
      socket.push(spotUpdate({ start: sequence, end: sequence }))
    }

    resolveFirstSnapshot(spotSnapshot(10))
    assert.equal(await waitFor(() => snapshotRequests === 2), true)

    manager.unsubscribe({ symbol: 'BTC-USDT' }, callback)
  })

  it('ignores zero-size spot updates for absent levels while advancing sequence', async function () {
    let socket
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => spotSnapshot(10),
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const updates = []
    const callback = (book) => updates.push(book)
    const books = () => updates.filter(Boolean)

    manager.subscribe({ symbol: 'BTC-USDT' }, callback)
    socket.makeAvailable()
    socket.ack()
    await flushTasks()

    socket.push(
      spotUpdate({
        start: 11,
        end: 12,
        asks: [['104', '0', '11']],
      }),
    )
    assert.equal(books().length, 1)

    socket.push(
      spotUpdate({
        start: 13,
        end: 13,
        asks: [['98', '7', '13']],
      }),
    )
    assert.equal(books().length, 2)
    assert.equal(books().at(-1).sequence, 13)
    assert.equal(books().at(-1).asks.some(([price]) => price === '104'), false)
    assert.equal(books().at(-1).asks[0][0], '98')

    manager.unsubscribe({ symbol: 'BTC-USDT' }, callback)
  })

  it('ignores stale snapshot responses after reconnect', async function () {
    const sockets = []
    const resolvers = []
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: () => new Promise((resolve) => resolvers.push(resolve)),
      createWebSocket: () => {
        const socket = new FakeManagedWebSocket()
        sockets.push(socket)
        return socket
      },
    })
    const updates = []
    const callback = (book) => updates.push(book)

    manager.subscribe({ symbol: 'BTC-USDT' }, callback)
    sockets[0].makeAvailable()
    sockets[0].ack()
    await flushTasks()
    assert.equal(resolvers.length, 1)

    sockets[0].emit('close', 1006, Buffer.alloc(0))
    sockets[0].makeAvailable()
    sockets[0].ack()
    await flushTasks()
    assert.equal(resolvers.length, 2)

    resolvers[1](spotSnapshot(20))
    await flushTasks()
    assert.equal(updates.at(-1).sequence, '20')

    resolvers[0](spotSnapshot(10))
    await flushTasks()
    assert.equal(updates.at(-1).sequence, '20')

    manager.unsubscribe({ symbol: 'BTC-USDT' }, callback)
  })

  it('synchronizes and updates futures orderbooks', async function () {
    let socket
    const snapshot = {
      data: {
        sequence: 16,
        asks: [
          [3988.6, 47],
          [3988.61, 32],
        ],
        bids: [
          [3988.51, 56],
          [3988.5, 15],
        ],
      },
    }
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => snapshot,
      createWebSocket: (market) => {
        assert.equal(market, 'futures')
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const updates = []
    const callback = (book) => updates.push(book)

    manager.subscribe({ symbol: 'XBTUSDTM', market: 'futures' }, callback)
    assert.equal(
      socket.subscription.topic,
      '/contractMarket/level2:XBTUSDTM',
    )
    socket.makeAvailable()
    socket.ack()
    await flushTasks()

    assert.deepEqual(updates.at(-1).asks, [
      ['3988.6', '47'],
      ['3988.61', '32'],
    ])
    assert.deepEqual(updates.at(-1).bids, [
      ['3988.51', '56'],
      ['3988.5', '15'],
    ])
    assert.deepEqual(snapshot.data.asks, [
      [3988.6, 47],
      [3988.61, 32],
    ])

    socket.push({
      type: 'message',
      subject: 'level2',
      data: {
        sequence: 17,
        change: '3988.50,buy,44',
        timestamp: 100,
      },
    })
    socket.push({
      type: 'message',
      subject: 'level2',
      data: {
        sequence: 18,
        change: '3988.61,sell,0',
        timestamp: 101,
      },
    })

    assert.equal(updates.at(-1).sequence, 18)
    assert.equal(updates.at(-1).bids[1][1], '44')
    assert.deepEqual(updates.at(-1).asks, [['3988.6', '47']])

    manager.unsubscribe({ symbol: 'XBTUSDTM', market: 'futures' }, callback)
    assert.equal(socket.closed, true)
  })

  it('ignores zero-size futures updates for absent levels while advancing sequence', async function () {
    let socket
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: async () => ({
        data: {
          sequence: 16,
          asks: [['3988.60', '47']],
          bids: [['3988.51', '56']],
        },
      }),
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const updates = []
    const callback = (book) => updates.push(book)
    const books = () => updates.filter(Boolean)

    manager.subscribe({ symbol: 'XBTUSDTM', market: 'futures' }, callback)
    socket.makeAvailable()
    socket.ack()
    await flushTasks()

    socket.push({
      type: 'message',
      subject: 'level2',
      data: {
        sequence: 17,
        change: '3988.40,buy,0',
        timestamp: 100,
      },
    })
    assert.equal(books().length, 1)

    socket.push({
      type: 'message',
      subject: 'level2',
      data: {
        sequence: 18,
        change: '3988.40,buy,44',
        timestamp: 101,
      },
    })
    assert.equal(books().length, 2)
    assert.equal(books().at(-1).sequence, 18)
    assert.deepEqual(books().at(-1).bids, [
      ['3988.51', '56'],
      ['3988.40', '44'],
    ])

    manager.unsubscribe({ symbol: 'XBTUSDTM', market: 'futures' }, callback)
  })

  it('aborts an in-flight snapshot when the final subscriber is removed', async function () {
    let socket
    let snapshotSignal
    const manager = createOrderbookSubscriptionManager({
      getSnapshot: (_market, _symbol, signal) => {
        snapshotSignal = signal
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason))
        })
      },
      createWebSocket: () => {
        socket = new FakeManagedWebSocket()
        return socket
      },
    })
    const callback = () => {}

    manager.subscribe({ symbol: 'BTC-USDT' }, callback)
    socket.makeAvailable()
    socket.ack()
    await flushTasks()
    assert.ok(snapshotSignal)
    assert.equal(snapshotSignal.aborted, false)

    manager.unsubscribe({ symbol: 'BTC-USDT' }, callback)
    assert.equal(snapshotSignal.aborted, true)
    assert.equal(socket.closed, true)
  })
})
