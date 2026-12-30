const { getAsuncionDateTimeParts, isFutureStart } = require('./phoneUtils');
const { exactTime, suggestions, formatPeriodSummary, unavailableTime } = require('./directReplyService');
const { reportFailure } = require('./operationAlert');
const msgs = require('../constants/messages');

function normalize(text) {
    return String(text || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim();
}

function requestsMove(text) {
    const norm = normalize(text);
    if (!norm) return false;
    if (/\b(reagendar|remarcar|reprogramar)\b/.test(norm)) return true;
    const hasMoveVerb = /\b(cambiar|trocar|mudar|alterar|mover)\b/.test(norm);
    const hasBookingRef = /\b(cita|turno|agendamento|reserva|horario|dia|fecha)\b/.test(norm)
        || /\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/.test(norm)
        || /\b\d{4}-\d{2}-\d{2}\b/.test(norm)
        || /\b([01]?\d|2[0-3])[:h.]([0-5]\d)\b/.test(norm);
    return hasMoveVerb && hasBookingRef;
}

function isDecline(text) {
    const norm = normalize(text).replace(/[.!?,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
    return /^(?:nao|no|n|cancelar|desistir|manter|mantener|deixa(?:r)? assim|dejar asi|prefiro manter|prefiero mantener)$/.test(norm);
}

function declinedReply(lang) {
    return lang === 'pt'
        ? 'Mantive seu agendamento atual sem alterações.'
        : 'Conservé tu cita actual sin cambios.';
}

function parseDateToken(token, todayParts = getAsuncionDateTimeParts()) {
    const clean = normalize(token);
    if (!clean) return null;
    if (clean === 'hoje' || clean === 'hoy') return todayParts.dateStr;
    if (clean === 'amanha' || clean === 'manana') {
        const next = new Date(`${todayParts.dateStr}T00:00:00Z`);
        next.setUTCDate(next.getUTCDate() + 1);
        return next.toISOString().slice(0, 10);
    }

    let match = clean.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (match) {
        const iso = `${match[1]}-${match[2]}-${match[3]}`;
        const d = new Date(`${iso}T00:00:00Z`);
        return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
    }

    match = clean.match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/);
    if (match) {
        const day = match[1].padStart(2, '0');
        const month = match[2].padStart(2, '0');
        let year = match[3];
        if (year && year.length === 2) year = `20${year}`;
        if (!year) {
            const currentYear = todayParts.dateStr.slice(0, 4);
            const candidate = `${currentYear}-${month}-${day}`;
            year = candidate < todayParts.dateStr ? String(Number(currentYear) + 1) : currentYear;
        }
        const iso = `${year}-${month}-${day}`;
        const d = new Date(`${iso}T00:00:00Z`);
        return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === iso ? iso : null;
    }
    return null;
}

function extractDates(text, todayParts = getAsuncionDateTimeParts()) {
    const norm = normalize(text);
    const regex = /\b(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|hoje|hoy|amanha|manana)\b/g;
    const dates = [];
    for (const m of norm.matchAll(regex)) {
        const parsed = parseDateToken(m[1], todayParts);
        if (parsed) dates.push(parsed);
    }
    return dates;
}

function extractTimes(text) {
    const exact = exactTime(text);
    if (exact) return [exact];
    const norm = normalize(text);
    const regex = /\b([01]?\d|2[0-3])[:h.]([0-5]\d)\b/g;
    const times = [];
    for (const m of norm.matchAll(regex)) {
        times.push(`${m[1].padStart(2, '0')}:${m[2]}`);
    }
    return times;
}

function parseSourceAndTarget(text) {
    const norm = normalize(text);
    const todayParts = getAsuncionDateTimeParts();
    const sepMatch = norm.match(/\b(?:para|al|por)\b/);
    if (sepMatch) {
        const before = norm.slice(0, sepMatch.index);
        const after = norm.slice(sepMatch.index + sepMatch[0].length);
        const beforeDates = extractDates(before, todayParts);
        const beforeTimes = extractTimes(before);
        const afterDates = extractDates(after, todayParts);
        const afterTimes = extractTimes(after);
        return {
            sourceDate: beforeDates[0] || null,
            sourceTime: beforeTimes[0] || null,
            targetDate: afterDates[0] || null,
            targetTime: afterTimes[0] || null
        };
    }

    const dates = extractDates(norm, todayParts);
    const times = extractTimes(norm);
    return {
        sourceDate: null,
        sourceTime: null,
        targetDate: dates[0] || null,
        targetTime: times[0] || null
    };
}

function formatAppointmentLine(cita, index, lang) {
    const label = cita.servicio_nome || (lang === 'pt' ? 'Serviço' : 'Servicio');
    const pro = cita.funcionario_nome ? ` — ${cita.funcionario_nome}` : '';
    const connector = lang === 'pt' ? 'às' : 'a las';
    return `${index + 1}. *${cita.data}* ${connector} *${cita.horario}* (${label}${pro})`;
}

async function promptForTimeOrConfirm({ selected, targetDate, targetTime, citas, ctx }) {
    const { phone, lang = 'es', apiService, sessionService } = ctx;
    const isPt = lang === 'pt';

    if (!targetDate) {
        await sessionService.saveSession(phone, {
            step: 'RESCHEDULE',
            data: { move: { stage: 'choose_date', citas, selected, targetDate: null, targetTime: targetTime || null } }
        });
        return isPt
            ? `Para qual *nova data* você deseja mover o agendamento de *${selected.data} às ${selected.horario}*?`
            : `¿Para qué *nueva fecha* deseas mover tu cita del *${selected.data} a las ${selected.horario}*?`;
    }

    let rawSlots;
    try {
        rawSlots = await apiService.getAvailableSlots(targetDate, selected.profesional_id, selected.servicio_id, {
            requireVerified: true,
            includeAllStarts: true,
            servicioIds: selected.servicios_ids
        });
    } catch {
        return msgs.getLocalized(lang, 'API_ERROR');
    }

    const now = getAsuncionDateTimeParts();
    const freeSlots = (rawSlots || []).filter((slot) => isFutureStart(targetDate, slot, now));

    if (!targetTime) {
        await sessionService.saveSession(phone, {
            step: 'RESCHEDULE',
            data: { move: { stage: 'choose_time', citas, selected, targetDate, targetTime: null } }
        });
        if (!freeSlots.length) {
            return isPt
                ? `Não há horários livres em *${targetDate}* para esse atendimento. Quer tentar outra data?`
                : `No hay horarios libres el *${targetDate}* para este servicio. ¿Quieres intentar otra fecha?`;
        }
        return formatPeriodSummary(freeSlots, lang);
    }

    if (!isFutureStart(targetDate, targetTime, now) || !freeSlots.includes(targetTime)) {
        await sessionService.saveSession(phone, {
            step: 'RESCHEDULE',
            data: { move: { stage: 'choose_time', citas, selected, targetDate, targetTime: null } }
        });
        return unavailableTime(lang, targetDate, targetTime, suggestions(freeSlots, targetTime));
    }

    await sessionService.saveSession(phone, {
        step: 'RESCHEDULE',
        data: { move: { stage: 'confirm', citas, selected, targetDate, targetTime } }
    });
    return isPt
        ? `Você confirma reagendar de *${selected.data} às ${selected.horario}* para *${targetDate} às ${targetTime}*?`
        : `¿Confirmas cambiar tu cita del *${selected.data} a las ${selected.horario}* para el *${targetDate} a las ${targetTime}*?`;
}

async function handleMove(text, currentSession, ctx = {}, confirmed = false) {
    const {
        phone,
        lang = 'es',
        apiService,
        sessionService,
        reminderService,
        telegramAlert,
        operationId,
        onSlotFreed
    } = ctx;
    const isPt = lang === 'pt';
    const isActive = currentSession?.step === 'RESCHEDULE' && currentSession.data?.move;
    const move = isActive ? currentSession.data.move : null;

    if (!move) {
        const parsed = parseSourceAndTarget(text);
        let citas;
        try {
            citas = (await apiService.listarMinhasCitas(phone) || []).filter((c) => c.cancelable !== false);
        } catch {
            return msgs.getLocalized(lang, 'API_ERROR');
        }
        if (!citas.length) {
            return isPt
                ? 'Você não possui agendamentos ativos que possam ser reagendados.'
                : 'No tienes citas activas que se puedan cambiar.';
        }

        let candidates = citas;
        if (candidates.length > 1 && (parsed.sourceDate || parsed.sourceTime)) {
            const filtered = candidates.filter((c) =>
                (!parsed.sourceDate || c.data === parsed.sourceDate)
                && (!parsed.sourceTime || String(c.horario || '').slice(0, 5) === parsed.sourceTime)
            );
            if (filtered.length > 0) candidates = filtered;
        }

        if (candidates.length > 1) {
            await sessionService.saveSession(phone, {
                step: 'RESCHEDULE',
                data: {
                    move: {
                        stage: 'choose_source',
                        citas: candidates,
                        selected: null,
                        targetDate: parsed.targetDate,
                        targetTime: parsed.targetTime
                    }
                }
            });
            const lines = candidates.map((c, idx) => formatAppointmentLine(c, idx, lang)).join('\n');
            return isPt
                ? `Qual agendamento você deseja reagendar?\n${lines}`
                : `¿Qué cita deseas cambiar?\n${lines}`;
        }

        return promptForTimeOrConfirm({
            selected: candidates[0],
            targetDate: parsed.targetDate,
            targetTime: parsed.targetTime,
            citas,
            ctx
        });
    }

    if (move.stage === 'choose_source') {
        if (isDecline(text)) {
            await sessionService.resetSession(phone);
            return declinedReply(lang);
        }
        const indexMatch = String(text || '').trim().match(/^(\d+)$/);
        const index = indexMatch ? Number(indexMatch[1]) - 1 : -1;
        if (index < 0 || index >= (move.citas || []).length) {
            const lines = (move.citas || []).map((c, idx) => formatAppointmentLine(c, idx, lang)).join('\n');
            return isPt
                ? `Por favor, responda com o número do agendamento que deseja reagendar:\n${lines}`
                : `Por favor, responde con el número de la cita que deseas cambiar:\n${lines}`;
        }
        const selected = move.citas[index];
        return promptForTimeOrConfirm({
            selected,
            targetDate: move.targetDate,
            targetTime: move.targetTime,
            citas: move.citas,
            ctx
        });
    }

    if (move.stage === 'choose_date') {
        if (isDecline(text)) {
            await sessionService.resetSession(phone);
            return declinedReply(lang);
        }
        const dates = extractDates(text);
        const times = extractTimes(text);
        const nextDate = dates[0] || null;
        const nextTime = times[0] || move.targetTime || null;
        if (!nextDate) {
            return isPt
                ? 'Não entendi a nova data. Envie no formato DD/MM/AAAA (ex.: 23/12/2026) ou responda *Não* para cancelar.'
                : 'No entendí la nueva fecha. Envíala en formato DD/MM/AAAA (ej.: 23/12/2026) o responde *No* para cancelar.';
        }
        return promptForTimeOrConfirm({
            selected: move.selected,
            targetDate: nextDate,
            targetTime: nextTime,
            citas: move.citas,
            ctx
        });
    }

    if (move.stage === 'choose_time') {
        if (isDecline(text)) {
            await sessionService.resetSession(phone);
            return declinedReply(lang);
        }
        const times = extractTimes(text);
        const dates = extractDates(text);
        const nextDate = dates[0] || move.targetDate;
        const nextTime = times[0] || null;
        if (!nextTime) {
            return promptForTimeOrConfirm({
                selected: move.selected,
                targetDate: nextDate,
                targetTime: null,
                citas: move.citas,
                ctx
            });
        }
        return promptForTimeOrConfirm({
            selected: move.selected,
            targetDate: nextDate,
            targetTime: nextTime,
            citas: move.citas,
            ctx
        });
    }

    if (move.stage === 'confirm') {
        if (isDecline(text)) {
            await sessionService.resetSession(phone);
            return declinedReply(lang);
        }
        if (confirmed === true) {
            const { selected, targetDate, targetTime } = move;
            const moveArgs = {
                phone,
                citaIdAntiga: selected.id_agendamento,
                nuevaFecha: targetDate,
                nuevoHorario: targetTime,
                employeeId: selected.profesional_id,
                servicioId: selected.servicio_id,
                ...(selected.servicios_ids?.length > 1 ? { servicioIds: selected.servicios_ids } : {}),
                clienteNome: selected.cliente_nome
            };
            let res;
            try {
                res = await apiService.reagendarCita(moveArgs, operationId ? { operationId } : undefined);
            } catch (error) {
                await sessionService.resetSession(phone);
                await reportFailure('ERRO AO REAGENDAR', {
                    phone,
                    action: 'reagendar_cita',
                    reason: error?.name || 'error',
                    detail: error?.message || 'Falha ao reagendar cita.',
                    summary: `antiga=${selected.id_agendamento} nova=${targetDate} ${targetTime}`
                }, telegramAlert);
                return msgs.getLocalized(lang, 'API_ERROR');
            }

            await sessionService.resetSession(phone);

            if (res?.success && res?.old_cancelled === true) {
                try {
                    reminderService?.cancelTimer?.(selected.id_agendamento);
                    await sessionService.deleteReminder?.(selected.id_agendamento);
                    if (res.id_agendamento) {
                        await reminderService?.scheduleReminder?.(
                            res.id_agendamento,
                            phone,
                            targetDate,
                            `${targetTime}:00`,
                            selected.funcionario_nome || 'Profissional'
                        );
                    }
                    const freedDate = res.old_fecha || selected.data;
                    if (freedDate && typeof onSlotFreed === 'function') {
                        await onSlotFreed(freedDate);
                    }
                } catch (err) {
                    await reportFailure('ERRO NO LEMBRETE', {
                        phone,
                        action: 'atualizar_lembrete',
                        reason: err?.name || 'error',
                        detail: err?.message || 'Falha ao atualizar lembrete após reagendamento.',
                        summary: `cita_id=${res.id_agendamento}`
                    }, telegramAlert);
                }
                return isPt
                    ? `✅ Agendamento reagendado para *${targetDate} às ${targetTime}*. A reserva anterior foi cancelada.`
                    : `✅ Cita cambiada para el *${targetDate} a las ${targetTime}*. La reserva anterior fue cancelada.`;
            }

            await reportFailure('ERRO AO REAGENDAR', {
                phone,
                action: 'reagendar_cita',
                reason: res?.partial ? 'old_not_cancelled' : (res?.reason || 'error'),
                detail: res?.message || 'Falha ou conclusão parcial ao reagendar cita.',
                summary: `antiga=${selected.id_agendamento} nova=${res?.id_agendamento || targetDate}`
            }, telegramAlert);

            if (res?.partial || res?.reason === 'needs_review') {
                return msgs.getLocalized(lang, 'APPOINTMENT_REVIEW');
            }
            return msgs.getLocalized(lang, 'API_ERROR');
        }

        const dates = extractDates(text);
        const times = extractTimes(text);
        if (dates.length || times.length) {
            return promptForTimeOrConfirm({
                selected: move.selected,
                targetDate: dates[0] || move.targetDate,
                targetTime: times[0] || null,
                citas: move.citas,
                ctx
            });
        }
        return isPt
            ? `Por favor, responda *Sim* para confirmar a troca para *${move.targetDate} às ${move.targetTime}*, ou *Não* para manter o horário atual.`
            : `Por favor, responde *Sí* para confirmar el cambio para el *${move.targetDate} a las ${move.targetTime}*, o *No* para mantener tu horario actual.`;
    }

    await sessionService.resetSession(phone);
    return msgs.getLocalized(lang, 'API_ERROR');
}

module.exports = { requestsMove, handleMove };
