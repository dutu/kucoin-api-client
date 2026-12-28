# Development

Requires Node.js 22.13.0 or later and npm. No build step is required.

Install dependencies and run the offline unit tests from the repository root:

```sh
npm ci
npm test
```

Tests use the native Node.js test runner and `node:assert/strict`. Unit tests live under `test/unit/` and do not require API credentials or network access.

## Integration tests

Integration tests connect to KuCoin Classic APIs and require internet access. **All live tests are read-only:** no orders are placed, modified or cancelled, and no transfers or withdrawals are performed.

| Suite | Command |
| --- | --- |
| Public Spot and Futures REST/WebSocket | `npm run test:integration:public` |
| Authenticated Spot and Futures REST/WebSocket | `npm run test:integration:authenticated` |

`npm test` runs only offline unit tests. Running `node --test` directly also discovers integration tests.

### Credentials

Public integration tests require no credentials. Authenticated tests read these environment variables:

* `KUCOIN_API_KEY`
* `KUCOIN_API_SECRET`
* `KUCOIN_API_PASSPHRASE`
* `KUCOIN_API_KEY_VERSION`

Either set all four variables or leave all four unset. The authenticated public entry points are skipped when credentials are not configured, and incomplete environment configuration fails immediately. Grant the API key only the read permissions required by the suite.

Enter the credentials interactively in Bash to keep them out of shell history:

```bash
read -r -p 'API key: ' KUCOIN_API_KEY
read -r -s -p 'API secret: ' KUCOIN_API_SECRET
printf '\n'
read -r -s -p 'API passphrase: ' KUCOIN_API_PASSPHRASE
printf '\n'
read -r -p 'API key version: ' KUCOIN_API_KEY_VERSION
export KUCOIN_API_KEY KUCOIN_API_SECRET KUCOIN_API_PASSPHRASE KUCOIN_API_KEY_VERSION
```

Run the authenticated command from the table in the same shell.

## Continuous integration

GitHub Actions runs:

* Offline unit tests on Node.js 22, 24 and 26.
* A packed-installation smoke test on Node.js 22.13.0, verifying installation, native ESM named/default imports and CommonJS interoperability.

Live exchange integration tests are excluded from CI because they require account credentials and must not depend on exchange availability.
