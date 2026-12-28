/** @module kucoin-api-client */

import { createOrderbookSubscriptionManager } from './orderbook.js'
import { createSocksAgent } from './proxy.js'
import { defaultRestTimeout, RestClient } from './rest.js'
import { AccountWrapper } from './rest/accountWrapper.js'
import { FuturesTradingWrapper } from './rest/futuresTradingWrapper.js'
import { MarginTradingWrapper } from './rest/marginTradingWrapper.js'
import { SpotTradingWrapper } from './rest/spotTradingWrapper.js'
import {
  createAuthenticatedWebSocket,
  createPublicWebSocket,
} from './websocket.js'

/**
 * KuCoin Classic REST and WebSocket API client.
 */
export class Kucoin {
  #agent
  #rest

  /**
   * Creates a KuCoin client. Credentials are optional for public operations and
   * are checked when a Spot orderbook subscription or authenticated REST or
   * WebSocket operation is requested.
   *
   * @param {Object} [options]
   * @param {string} [options.apiKey]
   * @param {string} [options.apiSecret]
   * @param {string} [options.apiPassphrase]
   * @param {string|number} [options.apiKeyVersion]
   * @param {(info: Object) => void} [options.onApiCallRateInfo]
   * @param {number} [options.restTimeout=5000] - Axios timeout in milliseconds
   * @param {string} [options.socksProxyUri] - SOCKS proxy URI with host and port
   * @throws {Error} If a defined legacy second argument is supplied; pass
   * `socksProxyUri` in the first options object instead.
   */
  constructor(options = {}, legacyOptions) {
    if (legacyOptions !== undefined) {
      throw new Error(
        'Passing a second constructor argument is no longer supported in v1. Move socksProxyUri into the first options object: new Kucoin({ socksProxyUri }).',
      )
    }

    const {
      apiKey = '',
      apiSecret = '',
      apiPassphrase = '',
      apiKeyVersion = '',
      onApiCallRateInfo,
      restTimeout = defaultRestTimeout,
      socksProxyUri,
    } = options

    this.#agent = socksProxyUri === undefined
      ? undefined
      : createSocksAgent(socksProxyUri)
    this.#rest = new RestClient(
      {
        apiKey,
        apiSecret,
        apiPassphrase,
        apiKeyVersion,
        onApiCallRateInfo,
        restTimeout,
      },
      {
        agent: this.#agent,
        socksProxyUri,
      },
    )

    this.account = new AccountWrapper(this.#rest)
    this.spot = new SpotTradingWrapper(this.#rest)
    this.margin = new MarginTradingWrapper(this.#rest)
    this.futures = new FuturesTradingWrapper(this.#rest)

    this.orderbook = createOrderbookSubscriptionManager({
      getSnapshot: (market, symbol, signal) => {
        if (market === 'spot') {
          return this.spot.market.getFullOrderBook({ symbol }, signal)
        }
        return this.futures.market.getFullOrderBook({ symbol }, signal)
      },
      createWebSocket: (market, options) => {
        if (market === 'spot') this.#rest.assertAuthenticated()
        return this.newPublicWebSocket({
          market,
          ...options,
        })
      },
    })
  }

  #getWebSocketToken(market, authenticated) {
    if (market === 'spot') {
      return authenticated
        ? this.spot.market.getPrivateToken()
        : this.spot.market.getPublicToken()
    }
    return authenticated
      ? this.futures.market.getPrivateToken()
      : this.futures.market.getPublicToken()
  }

  /**
   * Creates a public Classic Spot or Futures WebSocket.
   *
   * @param {Object} [options] - forever-websocket options
   * @param {'spot'|'futures'} [options.market='spot']
   * @returns {import('forever-websocket').ForeverWebSocket}
   */
  newPublicWebSocket({ market = 'spot', ...options } = {}) {
    return createPublicWebSocket(options, {
      market,
      tokenProvider: () => this.#getWebSocketToken(market, false),
      agent: this.#agent,
    })
  }

  /**
   * Creates an authenticated Classic Spot or Futures WebSocket. A fresh token is
   * requested for every connection attempt.
   *
   * @param {Object} [options] - forever-websocket options
   * @param {'spot'|'futures'} [options.market='spot']
   * @returns {import('forever-websocket').ForeverWebSocket}
   * @throws {Error} If API credentials are incomplete.
   */
  newAuthenticatedWebSocket({ market = 'spot', ...options } = {}) {
    this.#rest.assertAuthenticated()
    return createAuthenticatedWebSocket(options, {
      market,
      tokenProvider: () => this.#getWebSocketToken(market, true),
      agent: this.#agent,
    })
  }
}

export default Kucoin
