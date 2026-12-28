import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import Kucoin from 'kucoin-api-client'

describe('KuCoin Spot public REST', function () {
  const kucoin = new Kucoin()

  it('returns server time', async function () {
    const response = await kucoin.spot.market.getServerTime()
    assert.equal(response.code, '200000')
    assert.equal(typeof response.data, 'number')
  })

  it('returns tradable symbols', async function () {
    const response = await kucoin.spot.market.getAllSymbols()
    assert.equal(response.code, '200000')
    assert.ok(Array.isArray(response.data))
    assert.ok(response.data.length > 0)
  })
})
