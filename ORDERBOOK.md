# Orderbook

`kucoin.orderbook` maintains a local Spot or Futures orderbook using REST snapshots and incremental WebSocket updates.

## Usage

```js
import Kucoin from 'kucoin-api-client'

const kucoin = new Kucoin()
const options = { market: 'futures', symbol: 'XBTUSDTM', depth: 20 }

const onOrderbook = (orderbook) => {
  if (!orderbook) {
    console.log('Orderbook unavailable')
    return
  }

  console.log(orderbook.asks, orderbook.bids)
}

kucoin.orderbook.subscribe(options, onOrderbook)

// When no longer needed:
// kucoin.orderbook.unsubscribe(options, onOrderbook)
```

### Subscription options

| Option | Description | Default |
| --- | --- | --- |
| `market` | `'spot'` or `'futures'` | `'spot'` |
| `symbol` | KuCoin market symbol | Required |
| `depth` | Positive integer, maximum number of levels per side | Full orderbook |

Spot subscriptions require API credentials because the full Spot REST snapshot is authenticated. Futures subscriptions do not require credentials.

### Callback

The callback receives a synchronized orderbook containing `sequence`, `time`, `asks` and `bids` (`time` may be absent). Each price level is a `[price, size]` pair of strings. Asks are ordered by increasing price and bids by decreasing price.

Each subscriber receives an initial synchronized orderbook (immediately if already synchronized) and subsequent updates. With `depth` specified, subsequent updates are delivered only for changes within the requested depth. Each callback receives its own copy of the orderbook.

`undefined` indicates that the orderbook is unavailable. Do not use the last received orderbook until a new synchronized book is delivered.

## Synchronization and cleanup

Synchronization starts on the first subscription for each market and symbol. A REST snapshot is requested once the WebSocket subscription becomes active. Subscribers to the same market and symbol share the feed and the synchronized orderbook, regardless of depth.

The orderbook automatically resynchronizes following sequence gaps and reconnects. Snapshot requests are retried while synchronization is active.

Call `unsubscribe(options, callback)` with the same market, symbol, depth and callback used to subscribe. Omitting `depth` identifies a full-orderbook subscription. Removing the final subscriber closes the underlying WebSocket and stops synchronization.
