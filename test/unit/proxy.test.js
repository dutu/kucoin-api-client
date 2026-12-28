import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import Kucoin from 'kucoin-api-client'
import {
  createSocksAgent,
  maskProxySecrets,
  parseSocksProxyUri,
} from '../../src/proxy.js'

describe('SOCKS proxy configuration', function () {
  it('rejects the legacy second constructor argument instead of ignoring its proxy', function () {
    const proxyUri = 'socks5h://proxy-user:secret-password@127.0.0.1:1080'

    assert.throws(
      () => new Kucoin({}, { socksProxyUri: proxyUri }),
      (error) => {
        assert.match(error.message, /second constructor argument/)
        assert.match(error.message, /new Kucoin\(\{ socksProxyUri \}\)/)
        assert.ok(!error.message.includes(proxyUri))
        assert.ok(!error.message.includes('secret-password'))
        return true
      },
    )
  })

  it('fails closed for every invalid socksProxyUri value', function () {
    const invalidValues = [
      ['an empty string', ''],
      ['a whitespace only string', '   '],
      ['null', null],
      ['zero', 0],
      ['false', false],
      ['NaN', Number.NaN],
      ['a number', 12345],
      ['an object', {}],
      ['an array', ['socks5://user:password@127.0.0.1:1080']],
      ['a URL instance', new URL('socks5://user:password@127.0.0.1:1080')],
      ['a function', () => {}],
      ['an unparseable URI', 'not a uri'],
      ['an unsupported protocol', 'http://127.0.0.1:1080'],
      ['a missing host', 'socks5://'],
      ['a missing port', 'socks5://127.0.0.1'],
      ['an empty port', 'socks5://127.0.0.1:'],
      ['port zero', 'socks5://127.0.0.1:0'],
    ]

    for (const [label, socksProxyUri] of invalidValues) {
      assert.throws(
        () => createSocksAgent(socksProxyUri),
        /Invalid socksProxyUri/,
        `expected ${label} to be rejected`,
      )
      assert.throws(
        () => new Kucoin({ socksProxyUri }),
        /Invalid socksProxyUri/,
        `expected construction with ${label} to throw`,
      )
    }

    assert.doesNotThrow(() => new Kucoin())
    assert.doesNotThrow(() => new Kucoin({ socksProxyUri: undefined }))
  })

  it('accepts every documented SOCKS scheme and requires an explicit port', function () {
    for (const protocol of ['socks', 'socks4', 'socks4a', 'socks5', 'socks5h']) {
      const uri = `${protocol}://user:password@127.0.0.1:1080`
      assert.deepEqual(parseSocksProxyUri(uri), {
        protocol: `${protocol}:`,
        host: '127.0.0.1',
        port: 1080,
      })
      assert.ok(createSocksAgent(uri))
    }
    assert.throws(
      () => createSocksAgent('socks5://127.0.0.1'),
      /explicit port is required/,
    )
  })

  it('never exposes proxy credentials in validation failures', function () {
    const password = 'S3cr3t-pw'
    const malformedUris = [
      `socks5:user:${password}@127.0.0.1:1080`,
      `socks5://user:S3/cr3t@127.0.0.1`,
      `socks5://user:${password}@127.0.0.1`,
      `http://user:${password}@127.0.0.1:1080`,
      `not a uri carrying ${password}`,
    ]

    for (const socksProxyUri of malformedUris) {
      for (const create of [
        () => createSocksAgent(socksProxyUri),
        () => new Kucoin({ socksProxyUri }),
      ]) {
        assert.throws(create, (error) => {
          assert.match(error.message, /socksProxyUri/)
          assert.ok(!error.message.includes(password))
          assert.ok(!error.message.includes(socksProxyUri))
          return true
        })
      }
    }
  })

  it('masks proxy credentials in diagnostic text', function () {
    const uri = 'socks5://proxy-user:proxy-pass@proxy.example.com:1080'
    assert.equal(
      maskProxySecrets(`Failed via ${uri}`, uri),
      'Failed via socks5://***:***@proxy.example.com:1080',
    )
  })
})
