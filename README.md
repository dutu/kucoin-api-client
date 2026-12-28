# kucoin-api-client

[![Tests](https://github.com/dutu/kucoin-api-client/actions/workflows/nodejs-ci.yml/badge.svg)](https://github.com/dutu/kucoin-api-client/actions/workflows/nodejs-ci.yml)

**kucoin-api-client** is a lightweight Node.js wrapper for the KuCoin Classic REST and WebSocket APIs, with configurable orderbook management, automatic WebSocket reconnection and optional SOCKS proxy routing. It does not implement Unified Trading Account (UTA) endpoints.

## Requirements and installation

Requires Node.js 22.13.0 or later.

```sh
npm install kucoin-api-client
```

The package uses native ES modules (ESM). Use a `.mjs` file or set `"type": "module"` in your project's `package.json`.

## Quick start

The package exports `Kucoin` as both the default and a named export.

```js
import Kucoin from 'kucoin-api-client'

const kucoin = new Kucoin()
const response = await kucoin.spot.market.getServerTime()

console.log(response.data)
```

Authenticated operations require all four credential fields:

```js
const kucoin = new Kucoin({
  apiKey: process.env.KUCOIN_API_KEY,
  apiSecret: process.env.KUCOIN_API_SECRET,
  apiPassphrase: process.env.KUCOIN_API_PASSPHRASE,
  apiKeyVersion: process.env.KUCOIN_API_KEY_VERSION,
})
```

Grant only the permissions required by the application. Never commit or log API credentials.

## Configuration

`new Kucoin(options)` accepts one optional object.

| Option | Description | Default |
| --- | --- | --- |
| `apiKey` | KuCoin API key | None |
| `apiSecret` | KuCoin API secret | None |
| `apiPassphrase` | Passphrase specified when creating the API key | None |
| `apiKeyVersion` | API key version shown in KuCoin API management | None |
| `onApiCallRateInfo` | Callback receiving `limit`, `remaining` and `reset` response-header values, including for failed HTTP responses | None |
| `restTimeout` | Axios timeout for REST requests, in milliseconds | `5000` |
| `socksProxyUri` | SOCKS proxy URI for all REST and WebSocket traffic | Direct connection |

Credentials are optional for public operations. Authenticated REST methods reject when any credential field is missing. `newAuthenticatedWebSocket()` and Spot `orderbook.subscribe()` throw synchronously when credentials are incomplete. An explicit `restTimeout` of `0` disables the REST timeout.

### Debug logging

Logging uses the [`debug`](https://www.npmjs.com/package/debug) package and is disabled by default:

```sh
DEBUG=kucoin:* node app.js
```

| Namespace | Output |
| --- | --- |
| `kucoin:rest` | REST method, endpoint path and predefined completion or failure category |
| `kucoin:ws:pub` | Public WebSocket lifecycle events |
| `kucoin:ws:auth` | Authenticated WebSocket lifecycle events |
| `kucoin:orderbook` | Orderbook snapshot and synchronization events |

Debug output does not include request or response bodies, query parameters, API keys, signatures, passphrases, WebSocket tokens or proxy credentials.

## REST API

REST methods preserve KuCoin's response envelope and are grouped on the client:

* `kucoin.account`: `account`, `subAccount`, `deposit`, `withdrawal`, `transfer`, and `fee`
* `kucoin.spot`: `market` and `order`
* `kucoin.margin`: `market`, `orders`, `debit`, `credit`, and `riskLimit`
* `kucoin.futures`: `market`

Pass endpoint parameters in one object using the names from the [KuCoin API documentation](https://www.kucoin.com/docs-new). Public methods can be called without credentials. Authenticated methods send the configured API key version and sign KuCoin's unencoded logical URL (the path and query string before URL encoding) and the exact transmitted JSON body when one is sent, while transmitting URL-encoded path and query values.

The client does not enforce rate limits or retry REST requests. Handle request frequency and retries in the application. `onApiCallRateInfo` receives KuCoin's rate-limit headers for HTTP responses, including 429 responses. A transport failure can occur after KuCoin has accepted a state-changing request, so verify the result before retrying.

REST and exchange failures reject with a standard JavaScript `Error`. When available, the error includes `code`, `status`, `statusText`, `retryAfter`, `rateLimitReset`, `method`, and `path`. `rateLimitReset` preserves KuCoin's `gw-ratelimit-reset` countdown in milliseconds. Redirects are not followed, and HTTP 401/403 response details are omitted to reduce credential exposure.

## WebSocket API

### Public connections

```js
import Kucoin from 'kucoin-api-client'

const kucoin = new Kucoin()
const ws = kucoin.newPublicWebSocket({
  market: 'spot', // "spot" (default) or "futures"
  automaticOpen: false,
})

ws.on('error', (error) => console.error(error.message))

ws.subscribe(
  { topic: '/market/ticker:BTC-USDT', response: true },
  (message) => console.log(message),
)

await ws.connect()
```

Each call returns an independent [`forever-websocket`](https://www.npmjs.com/package/forever-websocket) v2 instance. Objects passed to `ws.send()` are serialized to JSON automatically.

### Authenticated connections

```js
import Kucoin from 'kucoin-api-client'

const kucoin = new Kucoin({
  apiKey: process.env.KUCOIN_API_KEY,
  apiSecret: process.env.KUCOIN_API_SECRET,
  apiPassphrase: process.env.KUCOIN_API_PASSPHRASE,
  apiKeyVersion: process.env.KUCOIN_API_KEY_VERSION,
})

const ws = kucoin.newAuthenticatedWebSocket({
  market: 'spot',
  automaticOpen: false,
})

await ws.connect()
```

The client requests a fresh token and instance server before every connection attempt, including reconnects. The token and request headers are never written to debug output. Public and authenticated factories accept `market: 'spot'` or `market: 'futures'` and strip transport overrides that could bypass token retrieval or SOCKS routing.

### Lifecycle and subscriptions

Connections open automatically by default. Set `automaticOpen: false` to register listeners before calling `connect()`. `reconnect`, `connectTimeout`, `timeout`, `ping`, and other `forever-websocket` v2 options are accepted.

After receipt of KuCoin's matching `welcome` message, the connection becomes available and stored subscriptions are sent. If the connection is replaced, the client obtains a new token and restores all local subscriptions after the next welcome message. Calling `ws.close()` stops reconnection.

Use `ws.subscribe(subscription, callback)` to register a callback and return its generated subscription ID. Use `ws.unsubscribe({ id })` or `ws.unsubscribe({ topic })` to release local subscription state. The exchange is unsubscribed from each topic only after the final local subscriber using that topic is removed, including overlapping multi-symbol subscriptions. An explicitly supplied `id` must be a non-empty string and unique among active subscriptions; when `id` is omitted or `undefined`, the client generates a UUID. Exceptions and rejected promises from subscriber callbacks are isolated and do not interrupt message dispatch or delivery to other subscribers.

KuCoin exchange error messages are delivered unchanged to the matching subscription callback when their `id` matches a local subscription, or to all matching callbacks when they identify a subscribed topic. Connection-level errors that cannot be matched to a subscription are emitted as local `Error` events with the exchange `code` and a sanitized message.

By default, the heartbeat interval, pong deadline and general inactivity timeout come from the token response and are refreshed for every connection. Each KuCoin protocol ping starts a separate deadline equal to the advertised `pingTimeout`; a matching pong clears it, while other traffic does not. Missing pongs terminate the connection and use the normal reconnect policy. An explicit `ping` option customizes or disables the protocol heartbeat, while an explicit `timeout` customizes the general inactivity timeout.

## Orderbook management

```js
const kucoin = new Kucoin({
  apiKey: process.env.KUCOIN_API_KEY,
  apiSecret: process.env.KUCOIN_API_SECRET,
  apiPassphrase: process.env.KUCOIN_API_PASSPHRASE,
  apiKeyVersion: process.env.KUCOIN_API_KEY_VERSION,
})

function onOrderbook(orderbook) {
  if (!orderbook) {
    console.log('Orderbook is being synchronized')
    return
  }
  console.log(orderbook.sequence, orderbook.asks, orderbook.bids)
}

kucoin.orderbook.subscribe(
  { market: 'spot', symbol: 'BTC-USDT', depth: 20 },
  onOrderbook,
)

// Later, release this subscriber:
kucoin.orderbook.unsubscribe(
  { market: 'spot', symbol: 'BTC-USDT', depth: 20 },
  onOrderbook,
)
```

`subscribe()` accepts `market: 'spot'` (default), `symbol`, an optional positive-integer `depth`, and a callback. When `depth` is omitted, callbacks receive the full maintained orderbook. When it is set, callbacks always receive the depth-limited initial synchronized book, including when joining an already synchronized subscription; subsequent changes trigger an update only when they affect the requested top levels. Price and quantity values are normalized to strings in delivered orderbooks, including numeric Futures REST snapshot levels, without modifying the original REST response. Each callback receives its own copy of the `asks` and `bids` arrays and price levels, so changes made to a delivered orderbook do not affect the maintained book or other callbacks. Exceptions and rejected promises from subscriber callbacks are isolated and do not interrupt orderbook synchronization or delivery to other subscribers.

To remove a subscriber, call `unsubscribe({ market, symbol, depth }, callback)` with the same callback reference and exact subscription options. An omitted `depth` identifies a full-orderbook subscriber and must also be omitted when unsubscribing; `depth: 20` only removes the callback registered for `depth: 20`. Passing a different depth than the one used to subscribe throws instead of removing another subscriber. `market` defaults to `'spot'`, so omitting it is equivalent to passing `market: 'spot'`.

Subscribers for the same market and symbol share one WebSocket feed and one snapshot synchronizer. Buffered WebSocket updates are replayed against a REST snapshot, sequence gaps trigger a fresh snapshot, and reconnects reset and resynchronize the book. Callbacks receive `undefined` when synchronization is lost, including WebSocket transport errors and subscription-scoped exchange errors; the shared book, buffered updates, and any in-flight snapshot are cleared before notification so stale books are not delivered to existing or newly registered subscribers. Initial and reconnected sessions request a snapshot only after KuCoin acknowledges the subscription or sends the first valid incremental update, so the feed is active before the snapshot is captured. A valid update after a subscription-scoped exchange error restarts snapshot synchronization without requiring a new acknowledgement. Up to 1,000 recent updates are buffered while awaiting a snapshot; if persistent failures discard older updates, synchronization waits for a snapshot that overlaps the retained window. Multiple callbacks and multiple depths are tracked independently. Removing the final subscriber closes the underlying feed and releases its snapshot loop.

Spot subscriptions validate credentials synchronously before opening a WebSocket. The Spot full-orderbook snapshot endpoint requires credentials; the Futures snapshot is public. The official [KuCoin API documentation](https://www.kucoin.com/docs-new) remains the source of truth for endpoint fields and limits.

## SOCKS proxy

`socksProxyUri` routes REST requests, WebSocket token requests, public and authenticated WebSocket connections, orderbook snapshots and orderbook subscriptions through one shared SOCKS agent:

```js
const kucoin = new Kucoin({
  socksProxyUri: 'socks5h://user:password@127.0.0.1:1080',
})
```

Supported schemes are `socks:`, `socks4:`, `socks4a:`, `socks5:` and `socks5h:`. A host and explicit port from 1 to 65535 are required. `socks5h:`, `socks4a:` and `socks:` delegate destination DNS resolution to the proxy; `socks5:` and `socks4:` resolve locally.

Invalid proxy configuration throws during construction without including the supplied URI in the error. An unavailable proxy fails the request or connection without a direct-connection fallback. Environment proxy variables do not override the selected network path.

## Migrating from v0.x

Version 1 is a breaking release with no v0 compatibility layer.

* **Runtime and packaging:** Node.js 22.13.0+, native ESM and npm.
* **Constructor:** Pass credentials and settings in one options object: `new Kucoin({ apiKey, apiSecret, apiPassphrase, apiKeyVersion, socksProxyUri })`. Passing the legacy second constructor argument throws a migration error before a client is created.
* **WebSockets:** Replace `createSpotWebSocketClient()` and `createFuturesWebSocketClient()` with `newPublicWebSocket({ market })` or `newAuthenticatedWebSocket({ market })`.
* **Logging:** Replace the custom `logger` option with `DEBUG=kucoin:*`.
* **Orderbook:** The `orderbook` grouping is retained and now supports multiple independent subscribers and omitted depth without truncating updates.
* **Margin ETF:** `margin.market.getETFInfo()` is no longer available; the `/api/v3/etf/info` request has been removed from the client.
* **REST definitions:** `spot.market.getPartOrderBook()` now uses `{ size, symbol }` to match `/api/v1/market/orderbook/level2_{size}`. Corrected authentication, signing, request serialization, endpoint paths and HTTP methods take effect without compatibility aliases.

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md) for offline tests, read-only integration tests, credentials and CI details.

## License

[MIT](LICENSE)
