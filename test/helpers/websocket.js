import { EventEmitter } from 'node:events'

export function createSocket(t, { url = '' } = {}) {
  const socket = new EventEmitter()
  socket.url = url
  socket.readyState = 0
  socket.send = t.mock.fn((data) => socket.emit('sent', data))
  socket.close = t.mock.fn(() => {
    socket.readyState = 3
    socket.emit('close', 1000, Buffer.alloc(0))
  })
  socket.terminate = socket.close
  socket.open = () => {
    socket.readyState = 1
    socket.emit('open')
  }
  socket.message = (data) => {
    socket.emit('message', Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)))
  }
  return socket
}

export async function connectAndOpen(webSocket, socket) {
  await webSocket.connect()
  socket.open()
}

export function flushTasks() {
  return new Promise((resolve) => setImmediate(resolve))
}

export async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return predicate()
}
