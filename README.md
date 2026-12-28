# kucoin-api-client

[![Tests](https://github.com/dutu/kucoin-api-client/actions/workflows/nodejs-ci.yml/badge.svg)](https://github.com/dutu/kucoin-api-client/actions/workflows/nodejs-ci.yml)

A lightweight Node.js wrapper for the KuCoin Classic REST and WebSocket APIs, with optional SOCKS proxy support.

## Installation

Requires Node.js 22.13.0 or later. Uses native ES modules (ESM).

```sh
npm install kucoin-api-client
```

## Usage

```js
import Kucoin from 'kucoin-api-client'

const kucoin = new Kucoin()
const response = await kucoin.spot.market.getTicker({ symbol: 'BTC-USDT' })

console.log(response.data)
```

`Kucoin` is available as both a default and a named export.

### Configuration

All constructor options are optional. Authenticated operations require all four credential options.

```js
const kucoin = new Kucoin({
  apiKey: process.env.KUCOIN_API_KEY,
  apiSecret: process.env.KUCOIN_API_SECRET,
  apiPassphrase: process.env.KUCOIN_API_PASSPHRASE,
  apiKeyVersion: process.env.KUCOIN_API_KEY_VERSION,
})
```

| Option | Description | Default |
| --- | --- | --- |
| `apiKey` | API key | — |
| `apiSecret` | API secret | — |
| `apiPassphrase` | API passphrase | — |
| `apiKeyVersion` | API key version | — |
| `restTimeout` | REST timeout in milliseconds (`0` disables it) | `5000` |
| `onApiCallRateInfo` | Rate-limit callback receiving `{ limit, remaining, reset }` | — |
| `socksProxyUri` | SOCKS proxy URI | Direct connection |

## REST API

Methods are grouped as follows:

| API group | Subgroups |
| --- | --- |
| `kucoin.account` | `account`, `subAccount`, `deposit`, `withdrawal`, `transfer`, `fee` |
| `kucoin.spot` | `market`, `order` |
| `kucoin.margin` | `market`, `orders`, `debit`, `credit`, `riskLimit` |
| `kucoin.futures` | `market` (full orderbook snapshot and WebSocket tokens) |

Pass endpoint parameters as an object using the names in the [official KuCoin API documentation](https://www.kucoin.com/docs-new). Methods return the original KuCoin response envelope, including `code` and `data`.

Failed REST requests reject with an `Error` and, when available, `code`, `status`, `statusText`, `retryAfter`, `rateLimitReset`, `method` and `path` properties.

The wrapper does not enforce rate limits or retry REST requests. `onApiCallRateInfo`, when configured, receives rate-limit headers from HTTP responses, including HTTP 429. `reset` and `rateLimitReset` preserve KuCoin's reset countdown in milliseconds.

## WebSocket API

```js
const ws = kucoin.newPublicWebSocket({ automaticOpen: false })

ws.on('error', (error) => console.error(error.message))

const id = ws.subscribe(
  { topic: '/market/ticker:BTC-USDT' },
  (message) => console.log(message),
)

await ws.connect()

// When no longer needed:
// ws.unsubscribe({ id })
// ws.close()
```

- `newPublicWebSocket(options)` creates a public connection.
- `newAuthenticatedWebSocket(options)` creates an authenticated connection and requires credentials.

Both return a [`forever-websocket`](https://github.com/dutu/forever-websocket) v2 instance. Options include `market` (`'spot'` by default or `'futures'`) and the standard WebSocket lifecycle options.

Connections open automatically unless `automaticOpen: false` is specified. Use the `available` event to detect when KuCoin has welcomed the connection. A fresh WebSocket token and heartbeat settings are obtained for each connection attempt. Subscriptions are restored automatically after reconnecting.

The server determines the default heartbeat settings. Customize the heartbeat with `ping` and the inactivity timeout with `timeout`. Missing protocol pongs trigger reconnection according to the reconnect policy.

`ws.subscribe(subscription, callback)` returns the subscription ID. The subscription object uses the fields from the KuCoin API documentation. Callbacks receive the corresponding exchange messages, including subscription acknowledgements and errors.

Use `ws.unsubscribe({ id })` to remove an individual subscription or `ws.unsubscribe({ topic })` to remove registrations for that topic. Call `ws.close()` when the connection is no longer needed to stop reconnection.

## Orderbook

The client includes optional Spot and Futures orderbook management, with automatic synchronization and configurable depth.

See [ORDERBOOK.md](https://github.com/dutu/kucoin-api-client/blob/master/ORDERBOOK.md).

## SOCKS proxy

```js
const kucoin = new Kucoin({
  socksProxyUri: 'socks5h://127.0.0.1:1080',
})
```

Supported schemes: `socks`, `socks4`, `socks4a`, `socks5` and `socks5h`. Specify a host and port. Authentication can be included in the URI.

`socks`, `socks4a` and `socks5h` resolve destination hostnames through the proxy; `socks4` and `socks5` resolve them locally. All REST and WebSocket traffic uses the configured proxy, with no direct-connection fallback or environment proxy overrides.

## Debug logging

Logging is disabled by default. Enable it using:

```sh
DEBUG=kucoin:* node app.js
```

Available namespaces: `kucoin:rest`, `kucoin:ws:pub`, `kucoin:ws:auth`, `kucoin:orderbook`.

## Upgrading from 0.x

Version 1 introduces breaking changes:

- Native ES modules and Node.js 22.13.0 or later.
- A single constructor options object, including `socksProxyUri`.
- Replace `createSpotWebSocketClient()` and `createFuturesWebSocketClient()` with the new WebSocket factories.
- Replace the `logger` option with `debug` logging.
- `spot.market.getPartOrderBook()` accepts `{ size, symbol }`.
- `margin.market.getETFInfo()` has been removed.

## Development

See [DEVELOPMENT.md](https://github.com/dutu/kucoin-api-client/blob/master/DEVELOPMENT.md).

## License

[MIT](https://github.com/dutu/kucoin-api-client/blob/master/LICENSE)
