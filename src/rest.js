import { createHmac } from 'node:crypto'
import Debug from 'debug'
import axios from 'axios'
import { maskProxySecrets } from './proxy.js'

export const defaultRestTimeout = 5000
export const restUrls = Object.freeze({
  spot: 'https://api.kucoin.com',
  futures: 'https://api-futures.kucoin.com',
})

const supportedMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])
const debugRest = Debug('kucoin:rest')

function hasNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function encodeComponent(value) {
  return encodeURIComponent(String(value)).replace(
    /[!'()]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  )
}

function stringifyQuery(params, encode) {
  return Object.entries(params)
    .map(([key, value]) => {
      const stringValue = String(value)
      return encode
        ? `${encodeComponent(key)}=${encodeComponent(stringValue)}`
        : `${key}=${stringValue}`
    })
    .join('&')
}

/**
 * Serializes endpoint query parameters deterministically.
 *
 * @param {Object} params
 * @param {{encode?: boolean}} [options]
 * @returns {string}
 */
export function serializeQuery(params, { encode = true } = {}) {
  return stringifyQuery(params, encode)
}

/**
 * Signs a KuCoin Classic REST request.
 *
 * @param {string} secret
 * @param {string} timestamp
 * @param {string} method
 * @param {string} endpoint - Unencoded path and query string included in the signature
 * @param {string} body
 * @returns {string}
 */
export function signRequest(secret, timestamp, method, endpoint, body) {
  return createHmac('sha256', secret)
    .update(`${timestamp}${method}${endpoint}${body}`)
    .digest('base64')
}

function signMessage(secret, message) {
  return createHmac('sha256', secret).update(message).digest('base64')
}

function safeText(value, credentials) {
  if (typeof value !== 'string') return undefined
  const text = value.trim().replace(/:+$/, '').trimEnd()
  if (!text || /[\r\n]|<[/!a-z][^>]*>|\{\s*"/i.test(text)) return undefined
  if (credentials.some((credential) => credential && text.includes(String(credential)))) return undefined
  if (/\b(?:authorization|api[-_ ]?key|api[-_ ]?sign|passphrase|signature)\s*[:=]/i.test(text)) return undefined
  if (/https?:\/\/(?:[^/\s?#]*@|\S*[?#])/i.test(text)) return undefined
  return text
}

function safeErrorProperty(value, credentials, proxyUri) {
  const text = safeText(value, credentials)
  return text === undefined ? undefined : maskProxySecrets(text, proxyUri)
}

function safeErrorPath(path, credentials, proxyUri) {
  const pathname = typeof path === 'string' ? path.split(/[?#]/, 1)[0] : undefined
  return safeErrorProperty(pathname, credentials, proxyUri)
}

function safeCode(value, credentials, proxyUri) {
  if (typeof value === 'number') return value
  return safeErrorProperty(value, credentials, proxyUri)
}

function getResponseHeader(response, name) {
  const headers = response?.headers
  const value = headers?.get?.(name)
  return value ?? headers?.[name]
}

function getRateLimitInfo(response) {
  return {
    limit: getResponseHeader(response, 'gw-ratelimit-limit'),
    remaining: getResponseHeader(response, 'gw-ratelimit-remaining'),
    reset: getResponseHeader(response, 'gw-ratelimit-reset'),
  }
}

function requestFailureCategory(error) {
  return typeof error?.status === 'number' ? 'HTTP error' : 'transport error'
}

/**
 * Builds a sanitized Error for an HTTP or transport failure.
 *
 * @param {unknown} failure
 * @param {string} method
 * @param {string} path
 * @param {unknown[]} credentials
 * @param {string} [proxyUri]
 * @returns {Error}
 */
export function createRequestError(failure, method, path, credentials, proxyUri) {
  const response = failure?.response
  const status = typeof response?.status === 'number' ? response.status : undefined
  const statusText = safeErrorProperty(response?.statusText, credentials, proxyUri)
  const summary = [status, statusText].filter((value) => value !== undefined).join(' ')
  const data = response?.data
  const responseCode = safeCode(data?.code, credentials, proxyUri)
  const responseMessage = safeErrorProperty(data?.msg ?? data?.message, credentials, proxyUri)
  const rateLimitInfo = getRateLimitInfo(response)
  const detail = status === 401 || status === 403
    ? undefined
    : responseMessage ?? safeErrorProperty(failure?.message, credentials, proxyUri)
  const exchangeDetail = [responseCode, detail].filter((value) => value !== undefined && value !== '').join(': ')

  let message = summary || exchangeDetail || 'Request failed'
  if (summary && exchangeDetail) {
    const lowerDetail = exchangeDetail.toLowerCase()
    if (
      lowerDetail.startsWith(summary.toLowerCase() + ':') ||
      (!statusText && lowerDetail.startsWith(`${status} `))
    ) {
      message = exchangeDetail
    } else if (
      ![summary, statusText, status?.toString()].some(
        (part) => part?.toLowerCase() === lowerDetail,
      )
    ) {
      message = `${summary}: ${exchangeDetail}`
    }
  }

  message = maskProxySecrets(message, proxyUri)
  return Object.assign(new Error(message), {
    code: responseCode ?? safeCode(failure?.code, credentials, proxyUri),
    status,
    statusText,
    retryAfter: safeErrorProperty(
      getResponseHeader(response, 'retry-after'),
      credentials,
      proxyUri,
    ),
    rateLimitReset: safeErrorProperty(
      rateLimitInfo.reset,
      credentials,
      proxyUri,
    ),
    method: safeErrorProperty(method, credentials, proxyUri),
    path: safeErrorPath(path, credentials, proxyUri),
  })
}

function createExchangeError(response, credentials, method, path, proxyUri) {
  const data = response.data
  const code = safeCode(data?.code, credentials, proxyUri) ?? 'KuCoin request failed'
  const detail = safeErrorProperty(data?.msg ?? data?.message, credentials, proxyUri)
  const rateLimitInfo = getRateLimitInfo(response)
  const message = maskProxySecrets(
    [code, detail].filter((value) => value !== undefined && value !== '').join(': '),
    proxyUri,
  )

  return Object.assign(new Error(message), {
    code,
    status: response.status,
    statusText: safeErrorProperty(response.statusText, credentials, proxyUri),
    retryAfter: safeErrorProperty(
      getResponseHeader(response, 'retry-after'),
      credentials,
      proxyUri,
    ),
    rateLimitReset: safeErrorProperty(
      rateLimitInfo.reset,
      credentials,
      proxyUri,
    ),
    method: safeErrorProperty(method, credentials, proxyUri),
    path: safeErrorPath(path, credentials, proxyUri),
  })
}

export class RestWrapper {
  #rest

  constructor(rest) {
    this.#rest = rest
  }

  makeRequest(config, signal) {
    return this.#rest.request({ ...config, signal })
  }
}

/**
 * Shared REST transport for all KuCoin Classic API groups.
 */
export class RestClient {
  #apiKey
  #apiSecret
  #apiPassphrase
  #apiKeyVersion
  #onApiCallRateInfo
  #restTimeout
  #agent
  #socksProxyUri

  constructor(
    {
      apiKey = '',
      apiSecret = '',
      apiPassphrase = '',
      apiKeyVersion = '',
      onApiCallRateInfo,
      restTimeout = defaultRestTimeout,
    } = {},
    { agent, socksProxyUri } = {},
  ) {
    this.#apiKey = apiKey
    this.#apiSecret = apiSecret
    this.#apiPassphrase = apiPassphrase
    this.#apiKeyVersion = apiKeyVersion === undefined || apiKeyVersion === null
      ? ''
      : String(apiKeyVersion)
    this.#onApiCallRateInfo = onApiCallRateInfo
    this.#restTimeout = restTimeout
    this.#agent = agent
    this.#socksProxyUri = socksProxyUri
  }

  assertAuthenticated() {
    if (
      !hasNonEmptyString(this.#apiKey) ||
      !hasNonEmptyString(this.#apiSecret) ||
      !hasNonEmptyString(this.#apiPassphrase) ||
      this.#apiKeyVersion.trim() === ''
    ) {
      throw new Error(
        'Authentication requires apiKey, apiSecret, apiPassphrase and apiKeyVersion',
      )
    }
  }

  #credentials() {
    return [this.#apiKey, this.#apiSecret, this.#apiPassphrase]
  }

  #reportApiCallRateInfo(response, requestMethod, safePath) {
    if (!this.#onApiCallRateInfo) return

    try {
      Promise.resolve(
        this.#onApiCallRateInfo(getRateLimitInfo(response)),
      ).catch(() => {
        debugRest(
          '%s %s rate-limit observer failed',
          requestMethod,
          safePath,
        )
      })
    } catch {
      debugRest('%s %s rate-limit observer failed', requestMethod, safePath)
    }
  }

  #prepareEndpoint(endpoint, params) {
    let rawEndpoint = endpoint
    let encodedEndpoint = endpoint
    const queryParams = {}

    for (const [key, value] of Object.entries(params)) {
      const placeholder = `{${key}}`
      if (rawEndpoint.includes(placeholder)) {
        rawEndpoint = rawEndpoint.split(placeholder).join(String(value))
        encodedEndpoint = encodedEndpoint
          .split(placeholder)
          .join(encodeComponent(value))
      } else {
        queryParams[key] = value
      }
    }

    const remaining = encodedEndpoint.match(/\{[^}]+}/g)
    if (remaining) {
      throw new Error(`Missing required path parameters: ${remaining.join(', ')}`)
    }

    return { rawEndpoint, encodedEndpoint, queryParams }
  }

  async request({
    endpoint,
    method = 'GET',
    baseUrl,
    requiresAuth = false,
    params = {},
    signal,
  }) {
    const requestMethod = String(method).toUpperCase()
    if (!supportedMethods.has(requestMethod)) {
      throw new Error(`HTTP method '${requestMethod}' is not supported.`)
    }
    if (requiresAuth) this.assertAuthenticated()

    const base = restUrls[baseUrl]
    if (!base) throw new Error(`Unknown KuCoin REST base URL '${baseUrl}'.`)

    const { rawEndpoint, encodedEndpoint, queryParams } = this.#prepareEndpoint(
      endpoint,
      params ?? {},
    )
    const queryMethod = requestMethod === 'GET' || requestMethod === 'DELETE'
    const rawQuery = serializeQuery(queryParams, { encode: false })
    const encodedQuery = serializeQuery(queryParams)
    const body = queryMethod ? '' : JSON.stringify(queryParams)
    const signedEndpoint = queryMethod && rawQuery
      ? `${rawEndpoint}?${rawQuery}`
      : rawEndpoint
    const credentials = this.#credentials()
    const headers = {}
    let signature

    if (requiresAuth) {
      const timestamp = Date.now().toString()
      signature = signRequest(
        this.#apiSecret,
        timestamp,
        requestMethod,
        signedEndpoint,
        body,
      )
      headers['KC-API-KEY'] = this.#apiKey
      headers['KC-API-SIGN'] = signature
      headers['KC-API-TIMESTAMP'] = timestamp
      headers['KC-API-PASSPHRASE'] = signMessage(
        this.#apiSecret,
        this.#apiPassphrase,
      )
      headers['KC-API-KEY-VERSION'] = this.#apiKeyVersion
      headers['Content-Type'] = 'application/json'
    } else if (!queryMethod) {
      headers['Content-Type'] = 'application/json'
    }

    const axiosConfig = {
      method: requestMethod,
      url: base + encodedEndpoint,
      headers,
      timeout: this.#restTimeout,
      maxRedirects: 0,
      proxy: false,
    }
    if (queryMethod) {
      axiosConfig.params = queryParams
      if (encodedQuery) {
        axiosConfig.paramsSerializer = { serialize: () => encodedQuery }
      }
    } else {
      axiosConfig.data = body
      // Sign and send the exact same JSON body.
      axiosConfig.transformRequest = [(data) => data]
    }
    if (this.#agent) {
      axiosConfig.httpAgent = this.#agent
      axiosConfig.httpsAgent = this.#agent
    }
    if (signal) axiosConfig.signal = signal

    const safePath = encodedEndpoint
    debugRest('%s %s', requestMethod, safePath)

    let response
    try {
      response = await axios(axiosConfig)
    } catch (error) {
      const requestError = createRequestError(
        error,
        requestMethod,
        safePath,
        [...credentials, signature, body],
        this.#socksProxyUri,
      )
      if (error.response) {
        this.#reportApiCallRateInfo(
          error.response,
          requestMethod,
          safePath,
        )
      }
      debugRest(
        '%s %s failed (%s)',
        requestMethod,
        safePath,
        requestFailureCategory(requestError),
      )
      throw requestError
    }

    this.#reportApiCallRateInfo(response, requestMethod, safePath)
    if (response.data?.code !== '200000') {
      const exchangeError = createExchangeError(
        response,
        [...credentials, signature, body],
        requestMethod,
        safePath,
        this.#socksProxyUri,
      )
      debugRest('%s %s failed (%s)', requestMethod, safePath, 'exchange error')
      throw exchangeError
    }

    debugRest('%s %s completed (%s)', requestMethod, safePath, response.status)
    return response.data
  }
}
