# Development

Requires Node.js 22.13.0 or later and npm. No build step is required.

## Unit tests

```sh
npm ci
npm test
```

Unit tests use the native Node.js test runner and do not require network access or API credentials.

## Integration tests

Integration tests connect to the live KuCoin API. All tests are read-only.

```sh
npm run test:integration:public
npm run test:integration:authenticated
```

The authenticated suite requires the following environment variables:

- `KUCOIN_API_KEY`
- `KUCOIN_API_SECRET`
- `KUCOIN_API_PASSPHRASE`
- `KUCOIN_API_KEY_VERSION`

Set all four variables before running the authenticated suite. If none are configured, authenticated tests are skipped; incomplete credentials cause the suite to fail. Use API credentials with the required read permissions only.

Run the npm scripts rather than `node --test` directly to select the intended suite.

## Continuous integration

GitHub Actions runs the unit tests on Node.js 22, 24 and 26, and verifies packed installation and imports on Node.js 22.13.0. Live integration tests are not run in CI.
