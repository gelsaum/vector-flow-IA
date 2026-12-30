const { getBusinessConfig } = require('./businessConfig');
const { redactSecrets } = require('./errorLogService');

function escapeHtml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function redactTelegramSecret(text) {
    return redactSecrets(text)
        .replace(/((?:X-Tenant-Key|X-API-Key|apikey)\s*[:=]\s*)([^\s,;'"}\]]+)/gi, '$1[REDACTED]')
        .replace(/bot[^\s/]+/gi, 'bot[REDACTED]');
}

class TelegramAlert {
    constructor() {
        this.lastAlert = new Map();
        this.inFlight = new Set();
        this.COOLDOWN_MS = 5 * 60 * 1000;
    }

    getConfig() {
        const disabled = String(process.env.TELEGRAM_ALERTS_ENABLED || '').toLowerCase() === 'false';
        const token = process.env.TELEGRAM_BOT_TOKEN;
        const chatId = process.env.TELEGRAM_CHAT_ID;
        return { token, chatId, enabled: !disabled && Boolean(token && chatId) };
    }

    async send(tipo, mensagem, options = {}) {
        const { token, chatId, enabled } = this.getConfig();
        if (!enabled) return false;

        const now = Date.now();
        const cooldownKey = options.cooldownKey || tipo;
        const cooldownMs = Number.isFinite(options.cooldownMs) ? options.cooldownMs : this.COOLDOWN_MS;
        if (this.inFlight.has(cooldownKey)) {
            return false;
        }
        const lastSent = this.lastAlert.get(cooldownKey);
        if (cooldownMs > 0 && lastSent && (now - lastSent) < cooldownMs) {
            return false;
        }

        const hora = new Date().toLocaleString('pt-BR', { timeZone: 'America/Asuncion' });
        const { name } = getBusinessConfig();
        const traceLine = options.traceId ? `<b>Trace ID:</b> ${escapeHtml(options.traceId)}\n` : '';
        const safeMessage = redactTelegramSecret(String(mensagem || '').slice(0, 1500));
        const texto = `🚨 <b>ALERTA — ${escapeHtml(name)} Bot</b>\n\n` +
            `<b>Tipo:</b> ${escapeHtml(tipo)}\n` +
            `<b>Hora:</b> ${escapeHtml(hora)}\n` +
            `${traceLine}\n` +
            `${escapeHtml(safeMessage)}`;

        this.inFlight.add(cooldownKey);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
            const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    chat_id: chatId,
                    text: texto,
                    parse_mode: 'HTML'
                }),
                signal: controller.signal
            });

            if (response.ok) {
                const body = await response.json().catch(() => null);
                if (body?.ok === true) {
                    if (cooldownMs > 0) {
                        this.lastAlert.set(cooldownKey, Date.now());
                    }
                    return true;
                }
                console.error('[TelegramAlert] Resposta com ok=false:', redactTelegramSecret(JSON.stringify(body || {})).slice(0, 200));
                return false;
            }
            const errBody = await response.text().catch(() => '');
            console.error(`[TelegramAlert] HTTP ${response.status}:`, redactTelegramSecret(errBody).slice(0, 200));
            return false;
        } catch (err) {
            console.error('[TelegramAlert] Falha ao enviar alerta:', redactTelegramSecret(err.message));
            return false;
        } finally {
            clearTimeout(timer);
            this.inFlight.delete(cooldownKey);
        }
    }
}

module.exports = new TelegramAlert();
