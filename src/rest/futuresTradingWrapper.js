import { RestWrapper } from '../rest.js'

/**
 * Class representing the Futures Trading functionality.
 */
export class FuturesTradingWrapper extends RestWrapper {
  constructor(rest) {
    super(rest)
  }

  market = {
    getFullOrderBook: (params, signal) => {
      return this.makeRequest(
        {
          endpoint: '/api/v1/level2/snapshot',
          method: 'GET',
          baseUrl: 'futures',
          params,
        },
        signal,
      )
    },

    getPublicToken: (params) => {
      return this.makeRequest({
        endpoint: '/api/v1/bullet-public',
        method: 'POST',
        baseUrl: 'futures',
        params,
      })
    },

    getPrivateToken: (params) => {
      return this.makeRequest({
        endpoint: '/api/v1/bullet-private',
        method: 'POST',
        requiresAuth: true,
        baseUrl: 'futures',
        params,
      })
    },
  }
}
