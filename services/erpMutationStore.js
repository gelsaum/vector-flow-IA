const { createHash, randomUUID } = require('node:crypto');
const sessionService = require('./sessionService');

const databaseSchemas = new WeakMap();

async function getDb() {
    if (!sessionService.db) await sessionService.init();
    const db = sessionService.db;
    if (!databaseSchemas.has(db)) {
        const schema = db.exec(`
            CREATE TABLE IF NOT EXISTS ErpMutations (
                mutation_key TEXT PRIMARY KEY,
                kind TEXT NOT NULL,
                operation_id TEXT,
                claim_token TEXT NOT NULL,
                status TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                details TEXT NOT NULL,
                result TEXT
            );
            CREATE UNIQUE INDEX IF NOT EXISTS idx_erp_mutations_operation
                ON ErpMutations(kind, operation_id) WHERE operation_id IS NOT NULL;
        `).catch((error) => {
            databaseSchemas.delete(db);
            throw error;
        });
        databaseSchemas.set(db, schema);
    }
    await databaseSchemas.get(db);
    return db;
}

function fingerprint(values) {
    return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

async function find(key) {
    const db = await getDb();
    const row = await db.get('SELECT * FROM ErpMutations WHERE mutation_key = ?', key);
    if (!row) return null;
    return { ...row, details: JSON.parse(row.details), result: JSON.parse(row.result) };
}

async function getOperationKey(kind, operationId) {
    if (!operationId) return null;
    const db = await getDb();
    const row = await db.get(
        'SELECT mutation_key FROM ErpMutations WHERE kind = ? AND operation_id = ?',
        [kind, operationId]
    );
    return row ? row.mutation_key : null;
}

async function claim({ key, kind, operationId, details }) {
    const db = await getDb();
    const token = randomUUID();
    const result = await db.run(`
        INSERT INTO ErpMutations (mutation_key, kind, operation_id, claim_token, status, updated_at, details)
        VALUES (?, ?, ?, ?, 'pending', ?, ?)
        ON CONFLICT DO NOTHING
    `, [key, kind, operationId || null, token, Date.now(), JSON.stringify(details)]);
    return result.changes === 1 ? token : null;
}

async function finish(key, token, status, result = null) {
    const db = await getDb();
    await db.run(`
        UPDATE ErpMutations SET status = ?, updated_at = ?, result = ?
        WHERE mutation_key = ? AND claim_token = ? AND status != 'done'
    `, [status, Date.now(), JSON.stringify(result), key, token]);
}

async function reclaim(key, priorToken, priorStatus) {
    const db = await getDb();
    const token = randomUUID();
    const result = await db.run(`
        UPDATE ErpMutations SET claim_token = ?, status = 'pending', updated_at = ?
        WHERE mutation_key = ? AND claim_token = ? AND status = ?
    `, [token, Date.now(), key, priorToken, priorStatus]);
    return result.changes === 1 ? token : null;
}

async function clear(key, token) {
    const db = await getDb();
    await db.run(
        'DELETE FROM ErpMutations WHERE mutation_key = ? AND claim_token = ?',
        [key, token]
    );
}

module.exports = { fingerprint, find, getOperationKey, claim, finish, reclaim, clear };
