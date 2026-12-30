const errorLogService = require('./errorLogService');
const defaultTelegramAlert = require('./telegramAlert');

async function reportFailure(
    tipo,
    { phone, action, reason, detail, summary, cooldownMs = 30 * 1000 } = {},
    telegramAlert = defaultTelegramAlert
) {
    const { traceId } = await errorLogService.record({
        category: tipo || 'USER_ACTION',
        phone,
        action,
        message: `${reason || 'error'}: ${detail || 'Sem detalhes'}`,
        details: summary ? { summary } : null
    });

    if (telegramAlert && typeof telegramAlert.send === 'function') {
        const lines = [
            `Cliente: ${phone || 'N/A'}`,
            `Ação: ${action || 'N/A'}`,
            `Motivo: ${reason || 'error'}`,
            `Detalhe: ${detail || 'Sem detalhes'}`
        ];
        if (summary) lines.push(`Dados: ${summary}`);

        const cooldownKey = `${tipo}:${phone || 'unknown'}:${reason || 'error'}`;
        await Promise.resolve()
            .then(() => telegramAlert.send(tipo, lines.join('\n'), { cooldownKey, cooldownMs, traceId }))
            .catch(() => {});
    }

    return { traceId };
}

module.exports = { reportFailure };
