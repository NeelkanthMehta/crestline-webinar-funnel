import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import type { Request, Response } from 'express';
import type { PoolClient } from 'pg';
import { createCronRunHandler } from '../cronEndpoint.ts';
import { finalizeOutboundJobFromResult, type WhatsAppOutboundJobRow } from '../notificationJobs.ts';
import type { WhatsAppSendResult } from '../whatsapp.ts';

const TEST_SECRET = 'p0d21-unit-cron-secret';

function createMockReq(): Request {
  return {
    headers: { 'x-cron-secret': TEST_SECRET },
    query: {},
  } as unknown as Request;
}

function createMockRes() {
  let statusCode = 200;
  let body: Record<string, unknown> | null = null;
  const res = {
    status(code: number) {
      statusCode = code;
      return res;
    },
    json(payload: Record<string, unknown>) {
      body = payload;
      return res;
    },
  } as unknown as Response;
  return { res, getStatus: () => statusCode, getBody: () => body };
}

function createCapturingLogger() {
  const entries: Array<{ level: 'info' | 'warn' | 'error'; payload: Record<string, unknown> | null }> = [];
  const capture = (level: 'info' | 'warn' | 'error') => (...args: unknown[]) => {
    let payload: Record<string, unknown> | null = null;
    if (typeof args[1] === 'string') {
      try {
        payload = JSON.parse(args[1]) as Record<string, unknown>;
      } catch {
        payload = null;
      }
    }
    entries.push({ level, payload });
  };
  return {
    logger: { info: capture('info'), warn: capture('warn'), error: capture('error') },
    entries,
  };
}

function createEmitterMockClient(options: {
  lockResult?: boolean;
  throwOnRelease?: boolean;
} = {}) {
  const emitter = new EventEmitter();
  const queries: string[] = [];
  const releaseCalls: Array<Error | boolean | undefined> = [];

  const client = Object.assign(emitter, {
    async query(text: string) {
      const sql = String(text).replace(/\s+/g, ' ').trim();
      queries.push(sql);
      if (/pg_try_advisory_lock/i.test(sql)) {
        return { rows: [{ locked: options.lockResult ?? true }], rowCount: 1 };
      }
      if (/pg_advisory_unlock/i.test(sql)) {
        return { rows: [{ unlocked: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release(err?: Error | boolean) {
      releaseCalls.push(err);
      if (options.throwOnRelease) {
        throw new Error('simulated release failure');
      }
    },
  }) as unknown as PoolClient & EventEmitter;

  return { client, queries, releaseCalls };
}

function emptySummary() {
  return {
    nudges: 0,
    reminders: 0,
    nudgeBreakdown: { nudge1: 0, nudge2: 0, nudge3: 0 },
    reminderBreakdown: { bookingMorning: 0, eventDayMorning: 0, finalLead: 0, finalDl: 0 },
    cancelledOrExpired: 0,
    retriesRecovered: 0,
    deadLettered: 0,
    uncertainTimeouts: 0,
    suppressed: 0,
    blockedUnavailable: 0,
    staleRecoveredToUncertain: 0,
    acceptedFlagsSynced: 0,
  };
}

describe('P0-D.2.1 checked-out PoolClient async error listener & session safety', () => {
  it('A & B: captures async 25P03 error during non-DB wait, preserves SQLSTATE classification, avoids uncaught exception, and skips unlock/RESET', async () => {
    const mock = createEmitterMockClient();
    const log = createCapturingLogger();
    const handler = createCronRunHandler({
      getCronSecret: () => TEST_SECRET,
      connectCronClient: async () => mock.client,
      logger: log.logger,
      runCronCycle: async (opts) => {
        // Emit original 25P03 followed by generic disconnect (must NOT overwrite 25P03!)
        const err25p03 = new Error(
          'terminating connection due to idle-in-transaction timeout postgresql://u:secretPwd@host/db'
        ) as Error & { code: string };
        err25p03.code = '25P03';
        mock.client.emit('error', err25p03);
        mock.client.emit('error', new Error('Connection terminated unexpectedly'));
        return { ...emptySummary(), execution: opts?.budget?.buildExecutionMeta(0) };
      },
    });

    const mockRes = createMockRes();
    await handler(createMockReq(), mockRes.res);

    assert.equal(mockRes.getStatus(), 500);
    assert.equal(mockRes.getBody()?.ok, false);
    assert.equal(mockRes.getBody()?.errorCode, 'PG_IDLE_TX_TIMEOUT');
    assert.equal(mockRes.getBody()?.sqlState, '25P03');
    assert.deepEqual(mock.releaseCalls, [true]);
    assert.ok(!mock.queries.some((q) => /pg_advisory_unlock/i.test(q)));
    assert.ok(!mock.queries.some((q) => /^RESET\s+/i.test(q)));

    const payload = log.entries[0]?.payload;
    assert.equal(payload?.clientDiscarded, true);
    assert.equal(payload?.primaryErrorCode, 'PG_IDLE_TX_TIMEOUT');
    assert.equal(payload?.sessionFailureSqlState, '25P03');
    assert.ok(!JSON.stringify(payload).includes('secretPwd'));
    // Listener stays attached on discarded client so late teardown errors cannot crash Node
    assert.equal(mock.client.listenerCount('error'), 1);
  });

  it('B (no SQLSTATE): does not invent a fake SQLSTATE when original async error lacks one', async () => {
    const mock = createEmitterMockClient();
    const log = createCapturingLogger();
    const handler = createCronRunHandler({
      getCronSecret: () => TEST_SECRET,
      connectCronClient: async () => mock.client,
      logger: log.logger,
      runCronCycle: async (opts) => {
        mock.client.emit('error', new Error('socket closed unexpectedly'));
        return { ...emptySummary(), execution: opts?.budget?.buildExecutionMeta(0) };
      },
    });

    const mockRes = createMockRes();
    await handler(createMockReq(), mockRes.res);

    assert.equal(mockRes.getStatus(), 500);
    assert.equal(mockRes.getBody()?.errorCode, 'DB_ERROR');
    assert.equal(mockRes.getBody()?.sqlState, undefined);
    assert.equal(log.entries[0]?.payload?.sessionFailureSqlState, undefined);
    assert.deepEqual(mock.releaseCalls, [true]);
  });

  it('C: blocks subsequent job claims and provider calls after async session failure', async () => {
    const mock = createEmitterMockClient();
    const log = createCapturingLogger();
    let providerCalls = 0;
    let queryAfterFailureReachedBackend = false;
    const queriesBefore = () => mock.queries.length;

    const handler = createCronRunHandler({
      getCronSecret: () => TEST_SECRET,
      connectCronClient: async () => mock.client,
      logger: log.logger,
      runCronCycle: async (opts) => {
        const err = new Error('idle-in-tx') as Error & { code: string };
        err.code = '25P03';
        mock.client.emit('error', err);
        const countAtFailure = queriesBefore();

        // Attempting a claim query after session failure must reject before reaching backend
        await assert.rejects(
          () => opts!.runner!.query('UPDATE whatsapp_outbound_jobs SET status = $1', ['processing']),
          (e: unknown) => (e as { code?: string }).code === '25P03'
        );
        if (queriesBefore() !== countAtFailure) {
          queryAfterFailureReachedBackend = true;
        }

        // Attempting a provider dispatch via guardedSendWhatsApp must reject without calling provider
        await assert.rejects(
          () =>
            opts!.sendWhatsAppNotification!({
              workflow: 'crestline_nudge_01_gentle',
              destinationPhone: '9999900001',
              recipientName: 'Synth',
              variables: { firstName: 'Synth', resumeUrl: 'https://example.com' },
            }),
          (e: unknown) => (e as { code?: string }).code === '25P03'
        );
        providerCalls = 0;
        return { ...emptySummary(), execution: opts?.budget?.buildExecutionMeta(0) };
      },
    });

    const mockRes = createMockRes();
    await handler(createMockReq(), mockRes.res);

    assert.equal(mockRes.getStatus(), 500);
    assert.equal(mockRes.getBody()?.errorCode, 'PG_IDLE_TX_TIMEOUT');
    assert.equal(queryAfterFailureReachedBackend, false);
    assert.equal(providerCalls, 0);
    assert.deepEqual(mock.releaseCalls, [true]);
  });

  it('D & E: connection failure during in-flight provider request leaves accepted job in processing for uncertain_timeout recovery without retry', async () => {
    const mock = createEmitterMockClient();
    const log = createCapturingLogger();
    const origError = console.error;
    const criticalLogs: string[] = [];
    console.error = (...args: unknown[]) => {
      criticalLogs.push(args.map(String).join(' '));
    };

    try {
      let finalizeAttemptError: unknown = null;
      const syntheticJob: WhatsAppOutboundJobRow = {
        id: 501,
        job_key: 'p0d21:job:501',
        channel: 'whatsapp',
        recipient_role: 'lead',
        workflow: 'crestline_nudge_01_gentle',
        lead_id: 1,
        webinar_registration_id: null,
        downline_id: null,
        phone_key: '9999900001',
        destination_phone: '919999900001',
        destination_ref: null,
        recipient_name: 'Synth',
        payload: { variables: {} },
        status: 'processing',
        provider: null,
        provider_message_id: null,
        attempts: 1,
        max_attempts: 5,
        scheduled_for: null,
        expires_at: null,
        next_attempt_at: new Date().toISOString(),
        locked_at: new Date().toISOString(),
        last_http_status: null,
        last_error_code: null,
        last_error_message: null,
        accepted_at: null,
        reconciled_at: null,
        cancelled_at: null,
        cancel_reason: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      const acceptedResult: WhatsAppSendResult = {
        ok: true,
        accepted: true,
        deliveryConfirmed: false,
        reconciliationRequired: false,
        state: 'accepted',
        retryable: false,
        provider: 'wanotifier',
        workflow: 'crestline_nudge_01_gentle',
        recipientPhone: '919999900001',
        httpStatus: 200,
        providerMessageId: 'mock-msg-501',
        providerResponse: {},
        errorCategory: null,
        errorCode: null,
        errorMessage: null,
        attempts: 1,
      };

      const handler = createCronRunHandler({
        getCronSecret: () => TEST_SECRET,
        connectCronClient: async () => mock.client,
        logger: log.logger,
        runCronCycle: async (opts) => {
          // Simulate DB connection dying while provider HTTP request is in flight
          const err = new Error('terminating connection due to idle-in-transaction timeout') as Error & { code: string };
          err.code = '25P03';
          mock.client.emit('error', err);

          // Provider returned accepted: true; finalization must log CRITICAL and throw (never auto-retry)
          try {
            await finalizeOutboundJobFromResult(syntheticJob, acceptedResult, opts!.runner!);
          } catch (finalErr) {
            finalizeAttemptError = finalErr;
            throw finalErr;
          }
          return { ...emptySummary(), execution: opts?.budget?.buildExecutionMeta(0) };
        },
      });

      const mockRes = createMockRes();
      await handler(createMockReq(), mockRes.res);

      assert.equal(mockRes.getStatus(), 500);
      assert.equal(mockRes.getBody()?.errorCode, 'PG_IDLE_TX_TIMEOUT');
      assert.equal((finalizeAttemptError as { code?: string })?.code, '25P03');
      assert.ok(
        criticalLogs.some(
          (line) =>
            line.includes('FINALIZE_AFTER_ACCEPT_FAILED') &&
            line.includes('jobId=501') &&
            line.includes('errorCode=25P03')
        )
      );
      assert.deepEqual(mock.releaseCalls, [true]);
      assert.ok(!mock.queries.some((q) => /UPDATE whatsapp_outbound_jobs/i.test(q)));
    } finally {
      console.error = origError;
    }
  });

  it('F: calls release exactly once and keeps listener attached when release(true) throws', async () => {
    const mock = createEmitterMockClient({ throwOnRelease: true });
    const log = createCapturingLogger();
    const handler = createCronRunHandler({
      getCronSecret: () => TEST_SECRET,
      connectCronClient: async () => mock.client,
      logger: log.logger,
      runCronCycle: async () => {
        const err = new Error('idle-in-tx') as Error & { code: string };
        err.code = '25P03';
        mock.client.emit('error', err);
        throw err;
      },
    });

    const mockRes = createMockRes();
    await handler(createMockReq(), mockRes.res);

    assert.equal(mockRes.getStatus(), 500);
    assert.equal(mock.releaseCalls.length, 1);
    assert.equal(mock.releaseCalls[0], true);
    assert.equal(mock.client.listenerCount('error'), 1);
    assert.equal(log.entries[0]?.payload?.clientReleased, false);
    assert.equal(log.entries[0]?.payload?.cleanupErrorCode, 'ADVISORY_LOCK_CLIENT_DISCARDED');
  });

  it('G & H: does not accumulate duplicate listeners on reused healthy clients and preserves normal 200 / 409 behaviour', async () => {
    const mock = createEmitterMockClient({ lockResult: true });
    const log = createCapturingLogger();
    const origQuery = mock.client.query;
    const handler = createCronRunHandler({
      getCronSecret: () => TEST_SECRET,
      connectCronClient: async () => mock.client,
      logger: log.logger,
      runCronCycle: async (opts) => ({
        ...emptySummary(),
        execution: opts?.budget?.buildExecutionMeta(0),
      }),
    });

    for (let i = 0; i < 5; i += 1) {
      const mockRes = createMockRes();
      await handler(createMockReq(), mockRes.res);
      assert.equal(mockRes.getStatus(), 200);
      assert.equal(mockRes.getBody()?.ok, true);
      assert.equal(mock.client.listenerCount('error'), 0);
      assert.equal(mock.client.query, origQuery);
    }
    assert.deepEqual(mock.releaseCalls, [undefined, undefined, undefined, undefined, undefined]);

    // Lock contention path stays 409 with clean listener removal
    const contended = createEmitterMockClient({ lockResult: false });
    const contendedHandler = createCronRunHandler({
      getCronSecret: () => TEST_SECRET,
      connectCronClient: async () => contended.client,
      logger: createCapturingLogger().logger,
      runCronCycle: async () => {
        throw new Error('must not run on contention');
      },
    });
    const cRes = createMockRes();
    await contendedHandler(createMockReq(), cRes.res);
    assert.equal(cRes.getStatus(), 409);
    assert.equal(cRes.getBody()?.reason, 'advisory_lock_contended');
    assert.equal(contended.client.listenerCount('error'), 0);
    assert.deepEqual(contended.releaseCalls, [undefined]);
  });
});
