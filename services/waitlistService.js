const apiService = require('./apiService');
const sessionService = require('./sessionService');
const whatsappService = require('./whatsappService');
const defaultTelegramAlert = require('./telegramAlert');
const { reportFailure } = require('./operationAlert');
const msgs = require('../constants/messages');

const POLL_MS = 5 * 60 * 1000;
const PERIODS = new Map([
    ['manha', [0, 719]],
    ['manana', [0, 719]],
    ['tarde', [720, 1079]],
    ['noite', [1080, 1439]],
    ['noche', [1080, 1439]]
]);

function clockMinutes(value) {
    const match = String(value).trim().match(/^(\d{1,2})(?::([0-5]\d)|h([0-5]\d)?)$/i);
    if (!match || Number(match[1]) >= 24) return null;
    return Number(match[1]) * 60 + Number(match[2] || match[3] || 0);
}

function parseWaitlistTime(value) {
    if (!value) return null;
    const text = String(value).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    if (!text) return null;
    if (PERIODS.has(text)) return PERIODS.get(text);
    const parts = text.split('-');
    if (parts.length > 2) return undefined;
    const start = clockMinutes(parts[0]);
    const end = parts.length === 2 ? clockMinutes(parts[1]) : start;
    if (start === null || end === null || end < start) return undefined;
    return [start, end];
}

class WaitlistService {
    constructor() {
        this.timer = null;
        this.activeScan = null;
    }

    start() {
        if (this.timer) return;
        const run = () => {
            if (this.activeScan) return;
            this.activeScan = this.check().finally(() => { this.activeScan = null; });
        };
        this.timer = setInterval(run, POLL_MS);
        this.timer.unref();
        run();
    }

    async stop() {
        clearInterval(this.timer);
        this.timer = null;
        await this.activeScan;
    }

    async check({ date = null, api = apiService, sessions = sessionService, whatsapp = whatsappService, telegramAlert = defaultTelegramAlert } = {}) {
        let sentCount = 0;
        try {
            const entries = await sessions.getPendingWaitlist(date);
            if (!entries.length) return sentCount;

            const [professionals, services] = await Promise.all([
                api.listarProfissionaisDisponiveis(),
                api.listarServicios()
            ]);
            const lookup = new Map();
            for (const entry of entries) {
                try {
                    const match = await this._findSlot(entry, professionals, services, api, lookup);
                    if (!match || !await sessions.claimWaitlistNotification(entry.id)) continue;

                    const reply = msgs.getLocalized(
                        entry.lang || 'es', 'WAITLIST_OPEN_SLOT',
                        entry.desired_date, match.time, match.professional.name, match.service.nombre
                    );
                    const sent = await whatsapp.sendText(entry.phone, reply);
                    if (!sent || sent.sent === false || sent.success === false) {
                        console.warn(`[WaitlistService] Entrega incerta para inscrição #${entry.id}.`);
                        await reportFailure('ERRO NA LISTA DE ESPERA', {
                            phone: entry.phone,
                            action: 'avisar_vaga',
                            reason: 'delivery_uncertain',
                            detail: 'Falha ao confirmar envio da vaga na lista de espera.',
                            summary: `waitlist_id=${entry.id} data=${entry.desired_date}`
                        }, telegramAlert);
                        continue;
                    }
                    await sessions.markWaitlistNotified(entry.id);
                    await sessions.addHistory(entry.phone, 'assistant', reply);
                    sentCount++;
                } catch (error) {
                    console.error(`[WaitlistService] Falha na inscrição #${entry.id}:`, error.code || error.name);
                }
            }
        } catch (error) {
            console.error('[WaitlistService] Falha ao verificar lista de espera:', error.code || error.name);
        }
        return sentCount;
    }

    async _findSlot(entry, professionals, services, api, lookup) {
        const timePreference = parseWaitlistTime(entry.desired_time);
        if (timePreference === undefined) return null;

        const eligiblePros = professionals.filter((professional) =>
            entry.profesional_id == null || Number(professional.id) === Number(entry.profesional_id)
        );
        const eligibleServices = services.filter((service) =>
            entry.servicio_id == null || Number(service.id) === Number(entry.servicio_id)
        );
        for (const professional of eligiblePros) {
            for (const service of eligibleServices) {
                const key = JSON.stringify([entry.desired_date, professional.id, service.id]);
                if (!lookup.has(key)) {
                    lookup.set(key, api.getAvailableSlots(entry.desired_date, professional.id, service.id, {
                        requireVerified: true, includeAllStarts: true
                    }).catch(() => []));
                }
                const slots = await lookup.get(key);
                const time = slots.find((slot) => {
                    const minutes = clockMinutes(slot);
                    return minutes !== null && (!timePreference || (minutes >= timePreference[0] && minutes <= timePreference[1]));
                });
                if (time) return { time, professional, service };
            }
        }
        return null;
    }
}

module.exports = { waitlistService: new WaitlistService(), parseWaitlistTime };
