const apiService = require('./apiService');
const sessionService = require('./sessionService');
const whatsappService = require('./whatsappService');
const telegramAlert = require('./telegramAlert');
const { reportFailure } = require('./operationAlert');
const msgs = require('../constants/messages');
const { format } = require('date-fns');
const { getAsuncionDateTimeParts, normalizeReminderPhone } = require('./phoneUtils');
const { formatProfessionalName } = require('./professionalName');
const { groupAppointments } = require('./appointmentGroup');

const MAX_TIMEOUT_MS = 2_147_483_647;

function reminderAppointments(citas) {
    return groupAppointments(citas.filter((cita) => cita.estado !== 'cancelada'))
        .filter((cita) => !cita.incomplete);
}

class ReminderService {
    constructor() {
        this.activeTimers = new Map();
        this.sentReminders = new Set();
        this.REMINDER_MINUTES = 20;
        this.MIN_LATE_REMINDER_MINUTES = 5;
        this.SYNC_INTERVAL_MS = 5 * 60 * 1000;
        this._syncInterval = null;
        this._bootTimer = null;
    }

    async init() {
        console.info('[ReminderService] Inicializando...');

        const reminders = await sessionService.getReminders({ includeSent: true });
        const now = Date.now();

        for (const r of reminders) {
            const key = String(r.id_agendamento);
            if (r.sent_at) {
                this.sentReminders.add(key);
                continue;
            }
            if (r.target_time > now) {
                this.setTimer(r.id_agendamento, r.phone, r.target_time, r.hora_inicio, r.profesional_nombre);
            } else {
                const appointmentMs = (r.data && r.hora_inicio)
                    ? this._toAsuncionEpochMs(r.data, r.hora_inicio)
                    : NaN;
                if (Number.isFinite(appointmentMs) && (appointmentMs - now) >= this.MIN_LATE_REMINDER_MINUTES * 60 * 1000) {
                    this.setTimer(r.id_agendamento, r.phone, now, r.hora_inicio, r.profesional_nombre);
                } else {
                    await sessionService.deleteReminder(r.id_agendamento);
                }
            }
        }

        console.info(`[ReminderService] Restabelecidos ${this.activeTimers.size} alarmes salvos.`);

        this._syncInterval = setInterval(() => this.syncAppointments(), this.SYNC_INTERVAL_MS);
        if (typeof this._syncInterval.unref === 'function') this._syncInterval.unref();

        this._bootTimer = setTimeout(() => this.syncAppointments(), 5000);
        if (typeof this._bootTimer.unref === 'function') this._bootTimer.unref();
    }

    stop() {
        if (this._syncInterval) {
            clearInterval(this._syncInterval);
            this._syncInterval = null;
        }
        if (this._bootTimer) {
            clearTimeout(this._bootTimer);
            this._bootTimer = null;
        }
        for (const timer of this.activeTimers.values()) {
            clearTimeout(timer);
        }
        this.activeTimers.clear();
    }

    cancelTimer(cita_id) {
        const key = String(cita_id);
        if (this.activeTimers.has(key)) {
            clearTimeout(this.activeTimers.get(key));
            this.activeTimers.delete(key);
        }
    }

    _toAsuncionEpochMs(fechaStr, horaInicioStr) {
        const dateMatch = String(fechaStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/);
        const timeMatch = String(horaInicioStr || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/);
        if (!dateMatch || !timeMatch) return NaN;

        const year = Number(dateMatch[1]);
        const month = Number(dateMatch[2]);
        const day = Number(dateMatch[3]);
        const hour = Number(timeMatch[1]);
        const minute = Number(timeMatch[2]);
        const second = Number(timeMatch[3] || 0);
        if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return NaN;

        const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, second);
        const checkDate = new Date(wallUtcMs);
        if (checkDate.getUTCFullYear() !== year || checkDate.getUTCMonth() !== month - 1 || checkDate.getUTCDate() !== day) {
            return NaN;
        }

        try {
            const targetParts = getAsuncionDateTimeParts(checkDate);
            const [ty, tm, td] = targetParts.dateStr.split('-').map(Number);
            const [th, tmi, ts] = targetParts.timeStr.split(':').map(Number);
            const asuncionAsUtcMs = Date.UTC(ty, tm - 1, td, th, tmi, ts);
            const offsetDiff = wallUtcMs - asuncionAsUtcMs;
            return wallUtcMs + offsetDiff;
        } catch {
            return wallUtcMs;
        }
    }

    async scheduleReminder(cita_id, phone, fechaStr, horaInicioStr, profesional_nombre, { allowLate = false } = {}) {
        try {
            const key = String(cita_id);
            const canonicalPhone = normalizeReminderPhone(phone);
            if (!canonicalPhone) return false;

            const appointmentMs = this._toAsuncionEpochMs(fechaStr, horaInicioStr);
            if (!Number.isFinite(appointmentMs)) return false;

            const now = Date.now();
            const targetTime = appointmentMs - (this.REMINDER_MINUTES * 60 * 1000);
            let effectiveTargetTime = null;
            if (targetTime > now) {
                effectiveTargetTime = targetTime;
            } else if (
                allowLate
                && !this.sentReminders.has(key)
                && (appointmentMs - now) >= this.MIN_LATE_REMINDER_MINUTES * 60 * 1000
            ) {
                effectiveTargetTime = now;
            } else {
                return false;
            }

            const hhmmMatch = String(horaInicioStr || '').trim().match(/^(\d{1,2}):(\d{2})/);
            if (!hhmmMatch) return false;
            const hhmm = `${hhmmMatch[1].padStart(2, '0')}:${hhmmMatch[2]}`;
            const dateOnly = String(fechaStr || '').trim().slice(0, 10);

            let persisted = true;
            try {
                const saved = await sessionService.addReminder(
                    cita_id,
                    canonicalPhone,
                    effectiveTargetTime,
                    hhmm,
                    profesional_nombre,
                    dateOnly
                );
                if (saved === false) persisted = false;
            } catch (err) {
                persisted = false;
                console.error('[ReminderService] Falha ao persistir lembrete:', err.message);
            }

            this.setTimer(cita_id, canonicalPhone, effectiveTargetTime, hhmm, profesional_nombre);
            console.info(`[ReminderService] Lembrete agendado para cita ${cita_id} às ${format(new Date(effectiveTargetTime), 'HH:mm:ss')}`);

            if (!persisted) {
                await reportFailure('ERRO NO LEMBRETE', {
                    phone: canonicalPhone,
                    action: 'agendar_lembrete',
                    reason: 'persistence_failed',
                    detail: 'Falha ao salvar lembrete no SQLite; mantido em memória.',
                    summary: `cita_id=${cita_id}`
                }, telegramAlert);
            }
            return true;
        } catch (error) {
            console.error('[ReminderService] Erro ao agendar lembrete:', error);
            return false;
        }
    }

    setTimer(cita_id, phone, targetTime, hora_inicio, profesional_nombre) {
        const key = String(cita_id);
        this.cancelTimer(key);

        const delay = Math.max(0, targetTime - Date.now());
        if (delay > MAX_TIMEOUT_MS) {
            const timer = setTimeout(() => {
                this.setTimer(key, phone, targetTime, hora_inicio, profesional_nombre);
            }, MAX_TIMEOUT_MS);
            if (typeof timer.unref === 'function') timer.unref();
            this.activeTimers.set(key, timer);
            return;
        }

        const timer = setTimeout(() => {
            this.triggerReminder(key, phone, hora_inicio, profesional_nombre);
        }, delay);
        if (typeof timer.unref === 'function') timer.unref();

        this.activeTimers.set(key, timer);
    }

    async triggerReminder(cita_id, phone, hora_inicio, profesional_nombre, { retried = false } = {}) {
        console.info(`[ReminderService] Disparando lembrete para cita ${cita_id}...`);
        const key = String(cita_id);
        this.activeTimers.delete(key);

        const canonicalPhone = normalizeReminderPhone(phone);
        try {
            const { dateStr: todayStr } = getAsuncionDateTimeParts();
            let citasHoje;
            try {
                citasHoje = await apiService.getReporteDiario(todayStr, { requireVerified: true });
            } catch (error) {
                console.error('[ReminderService] Erro ao verificar cita antes do lembrete:', error.message);
                await reportFailure('ERRO NO LEMBRETE', {
                    phone: canonicalPhone,
                    action: 'verificar_lembrete',
                    reason: error.name || 'api_error',
                    detail: error.message || 'Falha ao consultar relatório diário.',
                    summary: `cita_id=${cita_id}`
                }, telegramAlert);
                if (!retried) {
                    const appointmentMs = this._toAsuncionEpochMs(todayStr, hora_inicio);
                    const retryAt = Date.now() + 60 * 1000;
                    if (!Number.isFinite(appointmentMs) || appointmentMs > retryAt) {
                        const timer = setTimeout(() => {
                            this.triggerReminder(key, canonicalPhone, hora_inicio, profesional_nombre, { retried: true });
                        }, 60 * 1000);
                        if (typeof timer.unref === 'function') timer.unref();
                        this.activeTimers.set(key, timer);
                        return;
                    }
                }
                return;
            }

            const citaAtiva = reminderAppointments(citasHoje).find(
                (c) => String(c.cita_id) === key && c.estado !== 'realizada'
            );

            if (citaAtiva) {
                const session = await sessionService.getSession(canonicalPhone);
                const customer = await sessionService.getCustomer(canonicalPhone);
                const lang = customer?.preferred_lang || 'es';

                session.step = 'AWAITING_REMINDER_REPLY';
                session.data = {
                    ...session.data,
                    cancelCitaId: cita_id,
                    cancelFecha: citaAtiva.fecha || todayStr
                };

                await sessionService.saveSession(canonicalPhone, session);

                let minutesRemaining = this.REMINDER_MINUTES;
                if (citaAtiva.hora_inicio) {
                    const appointmentMs = this._toAsuncionEpochMs(citaAtiva.fecha || todayStr, citaAtiva.hora_inicio);
                    if (Number.isFinite(appointmentMs)) {
                        minutesRemaining = Math.max(1, Math.min(this.REMINDER_MINUTES, Math.round((appointmentMs - Date.now()) / 60000)));
                    }
                }

                const professionalName = formatProfessionalName(citaAtiva.profesional)
                    || formatProfessionalName({ name: profesional_nombre }) || 'Profissional';
                const msg = msgs.getLocalized(lang, 'REMINDER_MSG', minutesRemaining, hora_inicio, professionalName);
                const sent = await whatsappService.sendText(canonicalPhone, msg);
                if (!sent || sent.sent === false || sent.success === false) {
                    await reportFailure('ERRO NO LEMBRETE', {
                        phone: canonicalPhone,
                        action: 'enviar_lembrete',
                        reason: 'delivery_uncertain',
                        detail: 'Falha ao entregar lembrete no WhatsApp.',
                        summary: `cita_id=${cita_id}`
                    }, telegramAlert);
                }
                this.sentReminders.add(key);
                await sessionService.markReminderSent?.(key, {
                    phone: canonicalPhone,
                    target_time: Date.now(),
                    hora_inicio,
                    profesional_nombre: professionalName,
                    data: citaAtiva.fecha || todayStr
                });
            } else {
                console.info(`[ReminderService] Cita ${cita_id} não encontrada ou cancelada. Abortando lembrete.`);
                this.sentReminders.add(key);
                await sessionService.deleteReminder(key);
            }
        } catch (error) {
            console.error('[ReminderService] Erro ao disparar lembrete:', error);
            await reportFailure('ERRO NO LEMBRETE', {
                phone: canonicalPhone,
                action: 'enviar_lembrete',
                reason: error.name || 'error',
                detail: error.message || 'Erro inesperado ao disparar lembrete.',
                summary: `cita_id=${cita_id}`
            }, telegramAlert);
        }
    }

    async syncAppointments() {
        const asuncionNow = getAsuncionDateTimeParts();
        if (asuncionNow.hour < 6 || asuncionNow.hour >= 22) {
            console.info('[ReminderService] Fora do horário comercial (America/Asuncion). Sincronização pulada.');
            return;
        }

        console.info('[ReminderService] Iniciando sincronização de agendamentos do dia...');
        try {
            const todayStr = asuncionNow.dateStr;
            const citasHoje = await apiService.getReporteDiario(todayStr);
            const nowMs = Date.now();

            let addedCount = 0;
            for (const cita of reminderAppointments(citasHoje)) {
                if (cita.estado === 'realizada') continue;

                const citaIdStr = String(cita.cita_id);
                if (!this.activeTimers.has(citaIdStr) && !this.sentReminders.has(citaIdStr)) {
                    const citaFecha = cita.fecha || todayStr;
                    const appointmentMs = this._toAsuncionEpochMs(citaFecha, cita.hora_inicio);

                    if (Number.isFinite(appointmentMs) && appointmentMs > nowMs) {
                        const phone = normalizeReminderPhone(cita.cliente?.telefono);
                        if (!phone) continue;

                        const scheduled = await this.scheduleReminder(
                            cita.cita_id,
                            phone,
                            citaFecha,
                            cita.hora_inicio,
                            formatProfessionalName(cita.profesional) || 'Profissional',
                            { allowLate: true }
                        );
                        if (scheduled) addedCount++;
                    }
                }
            }
            if (addedCount > 0) {
                console.info(`[ReminderService] Sincronização concluída: ${addedCount} novos lembretes agendados.`);
            }
        } catch (error) {
            console.error('[ReminderService] Erro na sincronização:', error.message);
        }
    }
}

module.exports = new ReminderService();
