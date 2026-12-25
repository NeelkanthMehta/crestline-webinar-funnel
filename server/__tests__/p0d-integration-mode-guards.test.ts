import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AUTHORIZED_P0D_DATABASE, AUTHORIZED_P0D_HOST } from '../p0dIntegrationRunner.ts';
import {
  assertP0dIntegrationWriteAuthorized,
  buildP0dCronPoolConfig,
  buildP0dDirectClientConfig,
  P0D_CRON_DB_CONNECTION_TIMEOUT_MS,
  P0D_CRON_DB_QUERY_TIMEOUT_MS,
  P0D_CRON_POOL_IDLE_TIMEOUT_MS,
  P0D_CRON_POOL_MAX,
  P0D_INTEGRATION_MODE_FLAG,
  P0D_WRITE_OPT_IN_ENV,
} from '../p0dIntegrationMode.ts';

const FAKE_PWD = 'FakeP0dIntPwd_987';
const AUTH_URL = `postgresql://neondb_owner:${FAKE_PWD}@${AUTHORIZED_P0D_HOST}/${AUTHORIZED_P0D_DATABASE}?sslmode=require`;

describe('P0-D.2 integration mode authorization & isolation guards', () => {
  it('requires explicit --mode=integration and ALLOW_P0D_INTEGRATION_WRITES=true', () => {
    assert.doesNotThrow(() =>
      assertP0dIntegrationWriteAuthorized([P0D_INTEGRATION_MODE_FLAG], {
        [P0D_WRITE_OPT_IN_ENV]: 'true',
      })
    );

    assert.throws(
      () => assertP0dIntegrationWriteAuthorized([], { [P0D_WRITE_OPT_IN_ENV]: 'true' }),
      /Explicit mode required/
    );
    assert.throws(
      () =>
        assertP0dIntegrationWriteAuthorized(['--mode=inspect'], {
          [P0D_WRITE_OPT_IN_ENV]: 'true',
        }),
      /Explicit mode required/
    );
    assert.throws(
      () =>
        assertP0dIntegrationWriteAuthorized(
          [P0D_INTEGRATION_MODE_FLAG, '--mode=inspect'],
          { [P0D_WRITE_OPT_IN_ENV]: 'true' }
        ),
      /Explicit mode required/
    );
    assert.throws(
      () => assertP0dIntegrationWriteAuthorized([P0D_INTEGRATION_MODE_FLAG], {}),
      /without explicit authorization/
    );
    assert.throws(
      () =>
        assertP0dIntegrationWriteAuthorized([P0D_INTEGRATION_MODE_FLAG], {
          [P0D_WRITE_OPT_IN_ENV]: '1',
        }),
      /without explicit authorization/
    );
  });

  it('reuses P0-D.1 endpoint denylist, non-pooled, and TLS guards for pool/client configs', () => {
    const prodUrl = `postgresql://u:${FAKE_PWD}@ep-cold-math-biqzbepv.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
    const legacyUrl = `postgresql://u:${FAKE_PWD}@ep-long-breeze-bi2sbau4.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
    const poolerUrl = `postgresql://u:${FAKE_PWD}@ep-floral-leaf-bi1vakj3-pooler.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`;
    const insecureUrl = `postgresql://u:${FAKE_PWD}@${AUTHORIZED_P0D_HOST}/neondb?sslmode=disable`;

    assert.throws(() => buildP0dCronPoolConfig(prodUrl), /PROHIBITED ENDPOINT.*production/);
    assert.throws(() => buildP0dCronPoolConfig(legacyUrl), /PROHIBITED ENDPOINT.*legacy/);
    assert.throws(() => buildP0dCronPoolConfig(poolerUrl), /Pooled Neon endpoint rejected/);
    assert.throws(() => buildP0dCronPoolConfig(insecureUrl), /insecure or unsupported sslmode/);

    assert.throws(() => buildP0dDirectClientConfig(prodUrl), /PROHIBITED ENDPOINT.*production/);
    assert.throws(() => buildP0dDirectClientConfig(legacyUrl), /PROHIBITED ENDPOINT.*legacy/);
  });

  it('applies exact production cron pool constants and verify-full TLS SNI', () => {
    const { poolConfig } = buildP0dCronPoolConfig(AUTH_URL);
    assert.equal(poolConfig.max, P0D_CRON_POOL_MAX);
    assert.equal(poolConfig.idleTimeoutMillis, P0D_CRON_POOL_IDLE_TIMEOUT_MS);
    assert.equal(poolConfig.connectionTimeoutMillis, P0D_CRON_DB_CONNECTION_TIMEOUT_MS);
    assert.equal(poolConfig.query_timeout, P0D_CRON_DB_QUERY_TIMEOUT_MS);
    assert.deepEqual(poolConfig.ssl, {
      rejectUnauthorized: true,
      servername: AUTHORIZED_P0D_HOST,
    });
    assert.match(String(poolConfig.connectionString), /sslmode=verify-full/);
  });

  it('keeps p0dIntegrationMode.ts isolated from dotenv, server/db.ts, and fallback env vars', async () => {
    const src = await fs.readFile(
      path.resolve(process.cwd(), 'server/p0dIntegrationMode.ts'),
      'utf8'
    );
    assert.ok(!/(?:^|\n)\s*import\b[^;\n]*['"]dotenv(?:\/config)?['"]/.test(src));
    assert.ok(!/(?:^|\n)\s*import\b[^;\n]*['"][^'"]*db\.ts['"]/.test(src));
    assert.ok(!src.includes('process.env.DATABASE_URL'));
    assert.ok(!src.includes('process.env.STAGING_DATABASE_URL'));
  });
});
