const { randomUUID } = require('node:crypto');
const path = require('node:path');
const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const debounceService = require('./debounceService');
const telegramAlert = require('./telegramAlert');

const DAY_MS = 24 * 60 * 60 * 1000;
const TERMINAL_RETENTION_MS = 30 * DAY_MS;
const DEAD_PAYLOAD_RETENTION_MS = 7 * DAY_MS;
const BATCH_LIMIT = 32;

class WebhookInbox {
    constructor({
        pollMs = 200,
        retryBaseMs = 1000,
        maxAttempts = 4,
        concurrency = 4,
        leaseMs = 120_000,
        coalesceMs,
        onDead = ({ sequence, attempts, reason }) => telegramAlert.send(
            'FALHA NA FILA DO WEBHOOK',
            `Evento ${sequence}, tentativas ${attempts}, motivo ${reason}.`
        )
    } = {}) {
        this.pollMs = pollMs;
        this.retryBaseMs = retryBaseMs;
        this.maxAttempts = maxAttempts;
        this.concurrency = concurrency;
        this.leaseMs = leaseMs;
        this.coalesceMs = coalesceMs;
        this.onDead = onDead;
        this.owner = randomUUID();
        this.db = null;
        this.handler = null;
        this.stopping = false;
        this.timer = null;
        this.poll = null;
        this.active = new Map();
        this.nextHeartbeat = 0;
        this.nextCleanup = 0;
    }

    async init(dbPath = process.env.DATABASE_PATH || path.join(__dirname, '..', 'sessions.sqlite')) {
        if (this.db) return;
        const db = await open({ filename: dbPath, driver: sqlite3.Database });
        try {
            await db.exec(`
                PRAGMA busy_timeout = 1500;
                PRAGMA journal_mode = WAL;
                PRAGMA synchronous = FULL;
                CREATE TABLE IF NOT EXISTS WebhookInbox (
                    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                    instance TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    conversation TEXT NOT NULL,
                    human INTEGER NOT NULL,
                    payload TEXT,
                    state TEXT NOT NULL DEFAULT 'pending',
                    attempts INTEGER NOT NULL DEFAULT 0,
                    batch_id INTEGER,
                    claim_owner TEXT,
                    lease_until INTEGER,
                    created_at INTEGER NOT NULL,
                    available_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    last_error TEXT,
                    UNIQUE (instance, message_id)
                );
                CREATE INDEX IF NOT EXISTS idx_webhook_inbox_conversation
                    ON WebhookInbox(instance, conversation, sequence)
                    WHERE state IN ('pending', 'processing');
                CREATE INDEX IF NOT EXISTS idx_webhook_inbox_pending
                    ON WebhookInbox(sequence, available_at) WHERE state = 'pending';
                CREATE INDEX IF NOT EXISTS idx_webhook_inbox_lease
                    ON WebhookInbox(lease_until) WHERE state = 'processing';
                CREATE INDEX IF NOT EXISTS idx_webhook_inbox_terminal
                    ON WebhookInbox(state, updated_at) WHERE state IN ('done', 'dead');
            `);
            this.db = db;
            this.stopping = false;
        } catch (error) {
            await db.close();
            throw error;
        }
    }

    isReady() {
        return Boolean(this.db && this.handler && !this.stopping);
    }

    async enqueue(entries) {
        if (!this.db) throw new Error('Webhook inbox is closed');
        if (!entries.length) return;

        const now = Date.now();
        const coalesceMs = this.coalesceMs ?? debounceService.getDelayMs();
        await this.db.run(
            `INSERT INTO WebhookInbox (instance, message_id, conversation, human, payload, created_at, available_at, updated_at)
             SELECT
                 value ->> '$.instance', value ->> '$.id', value ->> '$.conversation',
                 COALESCE(value ->> '$.message.isHumanAttendantReply', 0),
                 value -> '$.message', ?,
                 CASE WHEN value ->> '$.message.isHumanAttendantReply' THEN ? ELSE ? END, ?
             FROM json_each(?)
             WHERE true
             ON CONFLICT (instance, message_id) DO NOTHING`,
            now, now, now + coalesceMs, now, JSON.stringify(entries)
        );
        this._wake();
    }

    start(handler) {
        if (!this.db) throw new Error('Webhook inbox is closed');
        if (typeof handler !== 'function') throw new TypeError('Webhook inbox requires a handler');
        if (this.timer) throw new Error('Webhook inbox worker is already running');
        this.handler = handler;
        this.timer = setInterval(() => this._wake(), Math.min(this.pollMs, this.leaseMs / 3));
        this.timer.unref();
        this._wake();
    }

    async close() {
        if (!this.db) return;
        this.stopping = true;
        await this.poll;
        await Promise.allSettled(this.active.keys());
        clearInterval(this.timer);
        this.timer = null;
        this.handler = null;
        await this.poll;
        await this.db.close();
        this.db = null;
    }

    async getMetrics() {
        const row = await this.db.get(`
            SELECT
                count(*) FILTER (WHERE state IN ('pending', 'processing')) AS pending,
                min(created_at) FILTER (WHERE state IN ('pending', 'processing')) AS oldest,
                count(*) FILTER (WHERE state = 'dead') AS dead
            FROM WebhookInbox
            WHERE state IN ('pending', 'processing', 'dead')
        `);
        return {
            pending: row.pending,
            oldestPendingMs: row.oldest === null ? null : Date.now() - row.oldest,
            dead: row.dead
        };
    }

    async checkStorage() {
        await this.db.get('SELECT sequence FROM WebhookInbox LIMIT 1');
    }

    _wake() {
        if (this.poll || !this.handler) return;
        this.poll = this._pollOnce()
            .catch((error) => console.error('[WebhookInbox] Falha no worker:', error.code || error.name))
            .finally(() => { this.poll = null; });
    }

    async _pollOnce() {
        const now = Date.now();
        if (now >= this.nextHeartbeat) {
            const activeSequences = [...this.active.values()].flat();
            if (activeSequences.length) {
                await this.db.run(
                    `UPDATE WebhookInbox SET lease_until = ?
                     WHERE state = 'processing' AND claim_owner = ?
                         AND sequence IN (SELECT value FROM json_each(?))`,
                    now + this.leaseMs, this.owner, JSON.stringify(activeSequences)
                );
            }
            this.nextHeartbeat = now + this.leaseMs / 3;
        }
        if (this.stopping) return;

        const abandoned = await this.db.all(
            `UPDATE WebhookInbox
             SET state = CASE WHEN attempts >= ? THEN 'dead' ELSE 'pending' END,
                 claim_owner = NULL, lease_until = NULL, updated_at = ?, last_error = 'lease_expired'
             WHERE state = 'processing' AND lease_until <= ?
             RETURNING sequence, attempts, state`,
            this.maxAttempts, now, now
        );
        for (const entry of abandoned) {
            if (entry.state === 'dead') this._alertDead(entry.sequence, entry.attempts, 'lease_expired');
        }

        if (now >= this.nextCleanup) {
            await this.db.run(
                `DELETE FROM WebhookInbox WHERE state IN ('done', 'dead') AND updated_at < ?`,
                now - TERMINAL_RETENTION_MS
            );
            await this.db.run(
                `UPDATE WebhookInbox SET payload = NULL, conversation = ''
                 WHERE state = 'dead' AND updated_at < ? AND payload IS NOT NULL`,
                now - DEAD_PAYLOAD_RETENTION_MS
            );
            this.nextCleanup = now + 60 * 60 * 1000;
        }

        while (!this.stopping && this.active.size < this.concurrency) {
            const batch = await this._claimBatch();
            if (!batch.length) return;
            const processing = this._processBatch(batch)
                .catch((error) => console.error('[WebhookInbox] Falha ao gravar resultado:', error.code || error.name))
                .finally(() => { this.active.delete(processing); });
            this.active.set(processing, batch.map((entry) => entry.sequence));
        }
    }

    async _claimBatch() {
        const now = Date.now();
        const coalesceMs = this.coalesceMs ?? debounceService.getDelayMs();
        const batch = await this.db.all(
            `WITH head AS MATERIALIZED (
                SELECT event.*
                FROM WebhookInbox AS event
                WHERE event.state = 'pending' AND event.available_at <= ?
                    AND NOT EXISTS (
                        SELECT 1 FROM WebhookInbox AS earlier
                        WHERE earlier.instance = event.instance AND earlier.conversation = event.conversation
                            AND earlier.sequence < event.sequence
                            AND earlier.state IN ('pending', 'processing')
                    )
                ORDER BY event.sequence LIMIT 1
             ), batch AS MATERIALIZED (
                SELECT event.sequence
                FROM WebhookInbox AS event JOIN head
                    ON event.instance = head.instance AND event.conversation = head.conversation
                WHERE event.state = 'pending' AND event.sequence >= head.sequence AND (
                    (head.batch_id IS NOT NULL AND event.batch_id = head.batch_id)
                    OR (head.batch_id IS NULL AND event.batch_id IS NULL AND (
                        event.sequence = head.sequence OR (
                            head.human = 0 AND event.created_at <= head.created_at + ? AND NOT EXISTS (
                            SELECT 1 FROM WebhookInbox AS barrier
                            WHERE barrier.instance = head.instance AND barrier.conversation = head.conversation
                                AND barrier.sequence > head.sequence AND barrier.sequence <= event.sequence
                                AND barrier.human = 1 AND barrier.state = 'pending'
                            )
                        )
                    ))
                )
                ORDER BY event.sequence LIMIT ?
             )
             UPDATE WebhookInbox
             SET state = 'processing', batch_id = COALESCE(batch_id, (SELECT sequence FROM head)),
                 attempts = attempts + 1, claim_owner = ?, lease_until = ?, updated_at = ?
             WHERE sequence IN (SELECT sequence FROM batch)
             RETURNING sequence, instance, message_id, attempts, payload`,
            now, coalesceMs, BATCH_LIMIT, this.owner, now + this.leaseMs, now
        );
        return batch.sort((a, b) => a.sequence - b.sequence);
    }

    async _processBatch(batch) {
        const completions = [];
        let flushBatch;
        let waitingForRetry = false;
        const flushBuffered = () => {
            const flush = flushBatch;
            flushBatch = undefined;
            if (flush) flush();
        };
        for (const entry of batch) {
            if (waitingForRetry) {
                completions.push(Promise.resolve(this._deferredOutcome(entry)));
                continue;
            }
            let markBuffered;
            const buffered = new Promise((resolve) => { markBuffered = resolve; });
            const preceding = [...completions];
            const completion = this._processEntry(entry, markBuffered, async () => {
                flushBuffered();
                const earlierOutcomes = await Promise.all(preceding);
                return earlierOutcomes.every((outcome) => outcome.state !== 'pending');
            });
            completions.push(completion);
            // Wait for handoff to the conversation debounce or for a handler that completes without it.
            const staged = await Promise.race([buffered, completion]);
            if (typeof staged === 'function') flushBatch = staged;
            if (staged?.state === 'pending') waitingForRetry = true;
        }
        flushBuffered();

        const outcomes = await Promise.all(completions);
        const now = Date.now();
        const entries = outcomes.map((outcome) => ({
            ...outcome,
            availableAt: outcome.reason && outcome.state === 'pending'
                ? now + this.retryBaseMs * 2 ** (outcome.attempts - 1)
                : now
        }));

        const settled = await this.db.all(
            `WITH outcomes AS MATERIALIZED (
                SELECT
                    value ->> '$.sequence' AS sequence,
                    value ->> '$.attempts' AS attempts,
                    value ->> '$.state' AS state,
                    value ->> '$.reason' AS reason,
                    value ->> '$.availableAt' AS available_at
                FROM json_each(?)
             )
             UPDATE WebhookInbox AS event
             SET state = outcomes.state, attempts = outcomes.attempts, last_error = outcomes.reason,
                 available_at = outcomes.available_at,
                 updated_at = ?, claim_owner = NULL, lease_until = NULL,
                 payload = CASE WHEN outcomes.state = 'done' THEN NULL ELSE event.payload END,
                 conversation = CASE WHEN outcomes.state = 'done' THEN '' ELSE event.conversation END
             FROM outcomes WHERE event.sequence = outcomes.sequence AND event.claim_owner = ?
             RETURNING sequence, attempts, state, last_error`,
            JSON.stringify(entries), now, this.owner
        );

        for (const entry of settled) {
            if (entry.state === 'dead') this._alertDead(entry.sequence, entry.attempts, entry.last_error);
        }
    }

    _deferredOutcome(entry) {
        return { sequence: entry.sequence, attempts: entry.attempts - 1, state: 'pending', reason: null };
    }

    async _processEntry(entry, onBuffered, onBeforeImmediate) {
        const finalAttempt = entry.attempts >= this.maxAttempts;
        const outcome = { sequence: entry.sequence, attempts: entry.attempts, state: 'done', reason: null };
        try {
            const result = await this.handler({
                ...JSON.parse(entry.payload),
                onBuffered,
                onBeforeImmediate,
                operationId: JSON.stringify([entry.instance, entry.message_id]),
                reliableDelivery: true,
                finalAttempt
            });
            if (result?.status === 'permanent_error') {
                return { ...outcome, state: 'dead', reason: 'permanent_error' };
            }
            if (result?.status === 'deferred') return this._deferredOutcome(entry);
            if (result?.status !== 'retryable' && result?.status !== 'error') return outcome;
            return { ...outcome, state: finalAttempt ? 'dead' : 'pending', reason: result.status };
        } catch {
            return { ...outcome, state: finalAttempt ? 'dead' : 'pending', reason: 'handler_failed' };
        }
    }

    _alertDead(sequence, attempts, reason) {
        console.error(`[WebhookInbox] Evento ${sequence} encerrado após ${attempts} tentativa(s): ${reason}.`);
        Promise.resolve()
            .then(() => this.onDead({ sequence, attempts, reason }))
            .catch((error) => console.error('[WebhookInbox] Falha ao enviar alerta:', error.name));
    }
}

module.exports = { WebhookInbox };
