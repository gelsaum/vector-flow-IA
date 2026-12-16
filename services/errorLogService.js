const crypto = require('crypto');
const defaultSessionService = require('./sessionService');
const { getAsuncionDateTimeParts } = require('./phoneUtils');

function redactSecrets(text) {
    return String(text || '')
        .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
        .replace(/ak_live_[A-Za-z0-9_-]+/g, 'ak_live_[REDACTED]')
        .replace(/gsk_[A-Za-z0-9_-]+/g, 'gsk_[REDACTED]')
        .replace(/AIza[A-Za-z0-9_-]+/g, 'AIza[REDACTED]')
        .replace(/bot\d+:[^\s/]+/gi, 'bot[REDACTED]')
        .replace(/Bearer\s+[^\s"'}]+/gi, 'Bearer [REDACTED]');
}

function generateTraceId() {
    return `ERR-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
}

class ErrorLogService {
    async record(entry = {}, { sessionService = defaultSessionService } = {}) {
        const traceId = entry.traceId || generateTraceId();
        const localDate = entry.localDate || getAsuncionDateTimeParts().dateStr;
        const safeMessage = redactSecrets(entry.message || 'Erro desconhecido').slice(0, 500);
        let detailsJson = null;
        if (entry.details !== undefined && entry.details !== null) {
            try {
                const raw = typeof entry.details === 'string' ? entry.details : JSON.stringify(entry.details);
                detailsJson = redactSecrets(raw).slice(0, 1500);
            } catch {
                detailsJson = null;
            }
        }

        try {
            await sessionService.addErrorLog({
                traceId,
                category: String(entry.category || 'GENERAL').slice(0, 64),
                phone: entry.phone ? String(entry.phone).slice(0, 32) : null,
                action: entry.action ? redactSecrets(entry.action).slice(0, 180) : null,
                httpStatus: Number.isInteger(entry.httpStatus) ? entry.httpStatus : null,
                durationMs: Number.isFinite(entry.durationMs) ? Math.max(0, Math.round(entry.durationMs)) : null,
                message: safeMessage,
                detailsJson,
                localDate,
                createdAt: Date.now()
            });
        } catch (err) {
            console.error('[ErrorLogService] Falha ao gravar log no SQLite:', err.message);
        }

        return { traceId, localDate };
    }

    async query(filters = {}, { sessionService = defaultSessionService } = {}) {
        return sessionService.queryErrorLogs(filters);
    }
}

const instance = new ErrorLogService();
instance.redactSecrets = redactSecrets;
instance.generateTraceId = generateTraceId;
module.exports = instance;
