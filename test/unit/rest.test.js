import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { stripVTControlCharacters } from 'node:util'
import axios, { AxiosError } from 'axios'
import Debug from 'debug'
import Kucoin from 'kucoin-api-client'
import {
  createRequestError,
  serializeQuery,
  signRequest,
} from '../../src/rest.js'

const apiKey = 'test-api-key'
const apiSecret = 'test-api-secret'
const apiPassphrase = 'test-api-passphrase'
const credentials = {
  apiKey,
  apiSecret,
  apiPassphrase,
  apiKeyVersion: '3',
}
const originalAdapter = axios.defaults.adapter
const originalTimeout = axios.defaults.timeout
const originalTransformRequest = axios.defaults.transformRequest

let adapter

beforeEach(function (t) {
  t.mock.method(Date, 'now', () => 1700000000123)
  adapter = t.mock.fn(async () => ({
    status: 200,
    statusText: 'OK',
    headers: {},
    data: { code: '200000', data: { ok: true } },
  }))
  axios.defaults.adapter = adapter
})

afterEach(function () {
  axios.defaults.adapter = originalAdapter
  axios.defaults.timeout = originalTimeout
  axios.defaults.transformRequest = originalTransformRequest
})

function lastRequest() {
  assert.equal(adapter.mock.callCount(), 1)
  return adapter.mock.calls[0].arguments[0]
}

function header(config, name) {
  if (typeof config.headers?.get === 'function') return config.headers.get(name)
  return config.headers?.[name]
}

function hmac(message) {
  return createHmac('sha256', apiSecret).update(message).digest('base64')
}

describe('Constructor', function () {
  it('allows public requests without credentials', async function () {
    const kucoin = new Kucoin()
    assert.deepEqual(await kucoin.spot.market.getServerTime(), {
      code: '200000',
      data: { ok: true },
    })

    const config = lastRequest()
    assert.equal(config.url, 'https://api.kucoin.com/api/v1/timestamp')
    assert.equal(header(config, 'KC-API-KEY'), undefined)
    assert.equal(header(config, 'KC-API-SIGN'), undefined)
    assert.equal(config.proxy, false)
    assert.equal(config.maxRedirects, 0)
  })

  it('rejects incomplete credentials only when authentication is requested', async function () {
    for (const options of [
      { apiKey },
      { apiKey, apiSecret, apiPassphrase },
      { apiKey, apiSecret, apiPassphrase, apiKeyVersion: ' ' },
    ]) {
      const kucoin = new Kucoin(options)
      await assert.doesNotReject(() => kucoin.spot.market.getServerTime())
      await assert.rejects(kucoin.account.account.getAccountInfo(), {
        message:
          'Authentication requires apiKey, apiSecret, apiPassphrase and apiKeyVersion',
      })
    }
    assert.equal(adapter.mock.callCount(), 3)
  })
})

describe('REST endpoint definitions', function () {
  it('corrects reviewed Classic endpoint paths and methods', async function () {
    const kucoin = new Kucoin(credentials)

    await kucoin.account.subAccount.getSpotSubAccountDetail({
      subUserId: 'sub-user',
    })
    let config = adapter.mock.calls.at(-1).arguments[0]
    assert.equal(config.method, 'get')
    assert.equal(config.url, 'https://api.kucoin.com/api/v1/sub-accounts/sub-user')

    await kucoin.account.deposit.getDepositAddressV3({ currency: 'BTC' })
    config = adapter.mock.calls.at(-1).arguments[0]
    assert.equal(config.url, 'https://api.kucoin.com/api/v3/deposit-addresses')

    await kucoin.account.subAccount.deleteSubAccountApi({
      apiKey: 'sub-key',
      subName: 'sub-name',
      passphrase: 'pass',
    })
    config = adapter.mock.calls.at(-1).arguments[0]
    assert.equal(config.url, 'https://api.kucoin.com/api/v1/sub/api-key')
    assert.equal(config.method, 'delete')

    await kucoin.spot.market.getPartOrderBook({
      size: 20,
      symbol: 'BTC-USDT',
    })
    config = adapter.mock.calls.at(-1).arguments[0]
    assert.equal(
      config.url,
      'https://api.kucoin.com/api/v1/market/orderbook/level2_20',
    )
    assert.deepEqual(config.params, { symbol: 'BTC-USDT' })
  })

  it('uses the Spot REST host for sub-account futures permissions', async function () {
    const kucoin = new Kucoin(credentials)
    await kucoin.account.subAccount.addSubAccountFuturesPermission({
      subName: 'sub-account',
    })

    const config = lastRequest()
    assert.equal(config.method, 'post')
    assert.equal(
      config.url,
      'https://api.kucoin.com/api/v3/sub/user/futures/enable',
    )
  })

  it('uses public margin market-data endpoints without credentials', async function () {
    const kucoin = new Kucoin()
    for (const call of [
      () => kucoin.margin.market.getCrossMarginSymbols(),
      () => kucoin.margin.market.getMarginConfig(),
      () => kucoin.margin.market.getMarkPriceList(),
      () => kucoin.margin.market.getMarkPriceDetail({ symbol: 'USDT-BTC' }),
      () => kucoin.margin.market.getIsolatedMarginSymbols(),
      () => kucoin.margin.credit.getLoanMarketInterestRate(),
    ]) {
      await call()
      const config = adapter.mock.calls.at(-1).arguments[0]
      assert.equal(header(config, 'KC-API-KEY'), undefined)
    }
  })

  it('provides the public futures full-orderbook snapshot endpoint', async function () {
    const kucoin = new Kucoin()
    await kucoin.futures.market.getFullOrderBook({ symbol: 'XBTUSDTM' })

    const config = lastRequest()
    assert.equal(
      config.url,
      'https://api-futures.kucoin.com/api/v1/level2/snapshot',
    )
    assert.deepEqual(config.params, { symbol: 'XBTUSDTM' })
    assert.equal(header(config, 'KC-API-KEY'), undefined)
  })

  it('requires authentication for the reviewed Spot full-orderbook endpoint', async function () {
    const kucoin = new Kucoin()
    await assert.rejects(
      kucoin.spot.market.getFullOrderBook({ symbol: 'BTC-USDT' }),
      /Authentication requires/,
    )
    assert.equal(adapter.mock.callCount(), 0)
  })
})

describe('Authenticated REST', function () {
  it('signs raw path and query text while transmitting encoded query parameters', async function () {
    const kucoin = new Kucoin(credentials)
    await kucoin.account.subAccount.deleteSubAccountApi({
      apiKey: '67*b3',
      subName: 'test',
      passphrase: 'abc!@#11',
    })

    const config = lastRequest()
    const rawQuery = 'apiKey=67*b3&subName=test&passphrase=abc!@#11'
    const encodedQuery =
      'apiKey=67*b3&subName=test&passphrase=abc%21%40%2311'
    const expectedSignature = signRequest(
      apiSecret,
      '1700000000123',
      'DELETE',
      `/api/v1/sub/api-key?${rawQuery}`,
      '',
    )

    assert.equal(config.method, 'delete')
    assert.equal(config.paramsSerializer.serialize(), encodedQuery)
    assert.equal(serializeQuery(config.params), encodedQuery)
    assert.equal(serializeQuery(config.params, { encode: false }), rawQuery)
    assert.equal(header(config, 'KC-API-KEY'), apiKey)
    assert.equal(header(config, 'KC-API-TIMESTAMP'), '1700000000123')
    assert.equal(header(config, 'KC-API-KEY-VERSION'), '3')
    assert.equal(header(config, 'KC-API-PASSPHRASE'), hmac(apiPassphrase))
    assert.equal(header(config, 'KC-API-SIGN'), expectedSignature)
  })

  it('serializes, signs and transmits the exact same POST body', async function () {
    const kucoin = new Kucoin({
      ...credentials,
      restTimeout: 2750,
    })
    const params = Object.freeze({
      clientOid: 'client-id',
      side: 'buy',
      nested: { price: '100.5', protected: true },
    })
    await kucoin.spot.order.addOrder(params)

    const config = lastRequest()
    const body =
      '{"clientOid":"client-id","side":"buy","nested":{"price":"100.5","protected":true}}'
    assert.equal(config.method, 'post')
    assert.equal(config.data, body)
    assert.equal(config.transformRequest[0](body), body)
    assert.equal(config.timeout, 2750)
    assert.equal(header(config, 'Content-Type'), 'application/json')
    assert.equal(header(config, 'KC-API-TIMESTAMP'), '1700000000123')
    assert.equal(
      header(config, 'KC-API-SIGN'),
      signRequest(
        apiSecret,
        '1700000000123',
        'POST',
        '/api/v1/hf/orders',
        body,
      ),
    )
    assert.deepEqual(params, {
      clientOid: 'client-id',
      side: 'buy',
      nested: { price: '100.5', protected: true },
    })
  })

  it('signs unencoded path parameters and encodes them in the request URL', async function () {
    const kucoin = new Kucoin(credentials)
    await kucoin.account.account.getSpotAccountDetail({
      accountId: 'account/with space',
      currency: 'US DT',
    })

    const config = lastRequest()
    const expectedSignature = signRequest(
      apiSecret,
      '1700000000123',
      'GET',
      '/api/v1/accounts/account/with space?currency=US DT',
      '',
    )
    assert.equal(
      config.url,
      'https://api.kucoin.com/api/v1/accounts/account%2Fwith%20space',
    )
    assert.equal(config.paramsSerializer.serialize(), 'currency=US%20DT')
    assert.equal(header(config, 'KC-API-SIGN'), expectedSignature)
  })

  it('keeps the default timeout and accepts explicit timeout values', async function () {
    await new Kucoin().spot.market.getServerTime()
    assert.equal(lastRequest().timeout, 5000)

    await new Kucoin({ restTimeout: 0 }).spot.market.getServerTime()
    assert.equal(adapter.mock.calls.at(-1).arguments[0].timeout, 0)
  })

  it('reports response rate-limit headers without enforcing limits', async function () {
    const calls = []
    adapter.mock.mockImplementation(async () => ({
      status: 200,
      statusText: 'OK',
      headers: {
        'gw-ratelimit-limit': '100',
        'gw-ratelimit-remaining': '99',
        'gw-ratelimit-reset': '500',
      },
      data: { code: '200000', data: [] },
    }))
    const kucoin = new Kucoin({
      onApiCallRateInfo: (info) => calls.push(info),
    })

    await kucoin.spot.market.getAllSymbols()
    assert.deepEqual(calls, [{ limit: '100', remaining: '99', reset: '500' }])
  })

  it('preserves the rate-limit reset countdown and reports it on HTTP 429', async function () {
    const calls = []
    adapter.mock.mockImplementation(async (config) => {
      throw new AxiosError(
        'Request failed with status code 429',
        'ERR_BAD_REQUEST',
        config,
        undefined,
        {
          status: 429,
          statusText: 'Too Many Requests',
          headers: {
            'gw-ratelimit-limit': '100',
            'gw-ratelimit-remaining': '0',
            'gw-ratelimit-reset': '1500',
          },
          data: { code: '429000', msg: 'Too many requests' },
        },
      )
    })
    const kucoin = new Kucoin({
      onApiCallRateInfo: (info) => calls.push(info),
    })

    await assert.rejects(
      kucoin.spot.market.getAllSymbols(),
      (error) => {
        assert.equal(error.status, 429)
        assert.equal(error.rateLimitReset, '1500')
        return true
      },
    )
    assert.deepEqual(calls, [
      { limit: '100', remaining: '0', reset: '1500' },
    ])
    assert.equal(adapter.mock.callCount(), 1)
  })

  it('does not let a rate-limit observer replace an HTTP error', async function () {
    adapter.mock.mockImplementation(async (config) => {
      throw new AxiosError(
        'Request failed with status code 429',
        'ERR_BAD_REQUEST',
        config,
        undefined,
        {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'gw-ratelimit-reset': '1500' },
          data: { code: '429000', msg: 'Too many requests' },
        },
      )
    })
    const kucoin = new Kucoin({
      onApiCallRateInfo: () => {
        throw new Error('observer failed')
      },
    })

    await assert.rejects(
      kucoin.spot.market.getAllSymbols(),
      (error) => {
        assert.equal(error.status, 429)
        assert.equal(error.rateLimitReset, '1500')
        assert.ok(!error.message.includes('observer failed'))
        return true
      },
    )
  })

  it('does not reject a successful request when the rate-limit observer throws', async function (t) {
    adapter.mock.mockImplementation(async () => ({
      status: 200,
      statusText: 'OK',
      headers: {
        'gw-ratelimit-limit': '100',
        'gw-ratelimit-remaining': '99',
        'gw-ratelimit-reset': '500',
      },
      data: { code: '200000', data: [] },
    }))
    const previousNamespaces = Debug.disable()
    t.after(() => Debug.enable(previousNamespaces))
    Debug.enable('kucoin:rest')
    const log = t.mock.method(Debug, 'log', () => {})
    const kucoin = new Kucoin({
      onApiCallRateInfo: () => {
        throw new Error('observer failed')
      },
    })

    assert.deepEqual(await kucoin.spot.market.getAllSymbols(), {
      code: '200000',
      data: [],
    })

    const messages = log.mock.calls
      .map((call) => stripVTControlCharacters(call.arguments.join(' ')))
      .join('\n')
    assert.match(messages, /rate-limit observer failed GET \/api\/v2\/symbols/)
    assert.doesNotMatch(messages, /Error: observer failed/)
  })

  it('does not leave a rejected async rate-limit observer unhandled', async function (t) {
    adapter.mock.mockImplementation(async () => ({
      status: 200,
      statusText: 'OK',
      headers: {
        'gw-ratelimit-limit': '100',
        'gw-ratelimit-remaining': '99',
        'gw-ratelimit-reset': '500',
      },
      data: { code: '200000', data: [] },
    }))
    const previousNamespaces = Debug.disable()
    t.after(() => Debug.enable(previousNamespaces))
    Debug.enable('kucoin:rest')
    const log = t.mock.method(Debug, 'log', () => {})
    const kucoin = new Kucoin({
      onApiCallRateInfo: async () => {
        throw new Error('observer failed')
      },
    })

    assert.deepEqual(await kucoin.spot.market.getAllSymbols(), {
      code: '200000',
      data: [],
    })
    await new Promise((resolve) => setImmediate(resolve))

    const messages = log.mock.calls
      .map((call) => stripVTControlCharacters(call.arguments.join(' ')))
      .join('\n')
    assert.match(messages, /rate-limit observer failed GET \/api\/v2\/symbols/)
    assert.doesNotMatch(messages, /Error: observer failed/)
  })
})

describe('REST errors', function () {
  it('rejects KuCoin exchange errors and does not retry', async function () {
    adapter.mock.mockImplementation(async () => ({
      status: 200,
      statusText: 'OK',
      headers: {},
      data: { code: '400001', msg: 'Invalid request' },
    }))
    const kucoin = new Kucoin(credentials)

    await assert.rejects(kucoin.spot.market.getSymbol({ symbol: 'BAD' }), {
      message: '400001: Invalid request',
      code: '400001',
      status: 200,
      method: 'GET',
      path: '/api/v2/symbols/BAD',
    })
    assert.equal(adapter.mock.callCount(), 1)
  })

  it('sanitizes credentials, request bodies and proxy secrets from errors and debug logs', async function (t) {
    const proxyUri = 'socks5://proxy-user:proxy-pass@proxy.example.com:1080'
    adapter.mock.mockImplementation(async (config) => {
      const signature = header(config, 'KC-API-SIGN')
      throw new AxiosError(
        `Failed with ${apiKey}, ${apiSecret}, ${apiPassphrase}, ${signature}, ${proxyUri}`,
        'ERR_BAD_REQUEST',
        config,
        undefined,
        {
          status: 400,
          statusText: 'Bad Request',
          headers: {},
          data: {
            code: '400100',
            msg: `Credentials ${apiKey} failed through ${proxyUri}`,
          },
        },
      )
    })
    const previousNamespaces = Debug.disable()
    t.after(() => Debug.enable(previousNamespaces))
    Debug.enable('kucoin:rest')
    const log = t.mock.method(Debug, 'log', () => {})
    const kucoin = new Kucoin({
      ...credentials,
      socksProxyUri: proxyUri,
    })

    await assert.rejects(
      kucoin.spot.order.addOrder({ privateValue: 'do-not-log' }),
      (error) => {
        for (const secret of [
          apiKey,
          apiSecret,
          apiPassphrase,
          'privateValue',
          'do-not-log',
          'proxy-user',
          'proxy-pass',
        ]) {
          assert.ok(!error.message.includes(secret))
          assert.ok(!JSON.stringify(error).includes(secret))
        }
        assert.match(error.message, /400 Bad Request/)
        assert.equal(error.method, 'POST')
        assert.equal(error.path, '/api/v1/hf/orders')
        return true
      },
    )

    const messages = log.mock.calls
      .map((call) => stripVTControlCharacters(call.arguments.join(' ')))
      .join('\n')
    assert.match(messages, /kucoin:rest/)
    assert.match(messages, /POST \/api\/v1\/hf\/orders/)
    assert.doesNotMatch(
      messages,
      /test-api-key|test-api-secret|test-api-passphrase|do-not-log|proxy-user|proxy-pass/,
    )
  })

  it('sanitizes errors built directly from transport failures', function () {
    const error = createRequestError(
      new Error(`failed using ${apiKey}`),
      'GET',
      '/api/v1/timestamp?token=secret',
      [apiKey],
    )
    assert.equal(error.path, '/api/v1/timestamp')
    assert.ok(!error.message.includes(apiKey))
  })
})
