const msgs = require('../constants/messages');
const { getAsuncionDateTimeParts } = require('./phoneUtils');
const { localizeServiceName, canonicalServiceKey } = require('./serviceLocalization');

const FAQS = {
    address: /^(?:endereco|qual (?:e )?o endereco(?: de voces)?|onde (?:fica|voces ficam)|direccion|cual es la direccion|donde (?:estan|queda))$/,
    hours: /^(?:horario de funcionamento|qual (?:e )?o horario de funcionamento|que horas (?:voces )?(?:abrem|fecham)|horario de atencion|cual es el horario de atencion|a que hora (?:abren|cierran))$/,
    services: /^(?:(?:lista de )?(?:servicos|servicios|serivcos)|(?:qual|quais|que|cuales) (?:servicos|servicios|serivcos) (?:(?:voces|vcs|ustedes) )?(?:oferecem|ofrecen|tem|tienen|fazem|hacen)|(?:quantos|cuantos) (?:servicos|servicios|serivcos)(?: (?:voces|vcs|ustedes))?(?: (?:tem|tienen|oferecem|ofrecen))?|(?:quanto tempo|cuanto(?: tiempo)?) dura(?: cada)? (?:o |os |el |los )?(?:servico|servicos|servicio|servicios)|(?:qual|cual) (?:e |es )?(?:a |la )?(?:duracao|duracion)(?: (?:de cada|dos|de los) (?:servico|servicos|servicio|servicios))?)$/,
    prices: /^(?:(?:tabela|lista) de (?:precos|valores|precios)|precos|valores|precios|(?:qual|quais|cual|cuales) (?:(?:e|sao|es|son) )?(?:(?:o|os|el|los) )?(?:preco|precos|valor|valores|precio|precios)(?: (?:d[aoe]|dos|das|del|de la|de los|de las) .+)?|(?:quanto|cuanto) (?:custa|custam|cuesta|cuestan|sale|salen|fica|cobra|cobran|cobram)(?: .+)?)$/
};
const BOOKING_TERMS_IN_PRICE = /\b(?:agendar|marcar|reservar|amanha|manana|hoje|hoy|horario|horarios|turno|turnos|\d{1,2}[:h]\d{2})\b/;
const AVAILABILITY = /^(?:quais (?:sao )?(?:(?:os|as) )?(?:horarios|vagas)(?: disponiveis)?|(?:tem|ha) (?:horarios?|vagas?)(?: disponiveis)?|(?:que|cuales son los) (?:horarios|turnos)(?: disponibles)?|hay (?:horarios?|turnos?)(?: disponibles)?) (?:para )?(hoje|amanha|hoy|manana|\d{4}-\d{2}-\d{2}) (?:para|pra) (.+) (?:com|con) (.+)$/;

function normalize(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/ +/g, ' ');
}

function parseRequest(text) {
    if (/[\r\n]/.test(text)) return null;
    const query = normalize(text).replace(/^[¿¡]+|[?!.,]+$/g, '').trim().replace(/^(?:e|y) /, '');
    for (const [kind, pattern] of Object.entries(FAQS)) {
        if (pattern.test(query)) {
            if (kind === 'prices' && BOOKING_TERMS_IN_PRICE.test(query)) continue;
            return { kind };
        }
    }
    const match = query.match(AVAILABILITY);
    if (!match) return null;
    const [, day, service, professional] = match;
    return { kind: 'availability', day, service, professional };
}

function periodChoice(text) {
    const value = normalize(text);
    const hasMorning = /\b(?:manha|manana)\b/.test(value);
    const hasAfternoon = /\btarde\b/.test(value);
    if (hasMorning && !hasAfternoon) return 'morning';
    if (hasAfternoon && !hasMorning) return 'afternoon';
    return null;
}

function formatPeriodSummary(slots, lang, selected = null) {
    const pt = lang === 'pt';
    const safeSlots = Array.isArray(slots) ? slots : [];
    const morning = safeSlots.filter((s) => s < '12:00');
    const afternoon = safeSlots.filter((s) => s >= '12:00');
    if (!safeSlots.length) {
        return pt
            ? 'Não há mais vagas nesse dia. Quer consultar outro dia?'
            : 'Ya no hay turnos ese día. ¿Consultamos otro día?';
    }
    if (!selected && morning.length && afternoon.length) {
        return pt
            ? `Você prefere de *manhã* ou à *tarde*? Tenho estas sugestões\n\n• Manhã às *${morning[0]}*\n• Tarde às *${afternoon[0]}*\n\nSe preferir, pode indicar outro horário.`
            : `¿Prefieres por la *mañana* o por la *tarde*? Te sugiero\n\n• Mañana a las *${morning[0]}*\n• Tarde a las *${afternoon[0]}*\n\nTambién puedes indicar otra hora.`;
    }
    const am = selected ? selected === 'morning' : morning.length > 0;
    const times = am ? morning : afternoon;
    const period = pt ? (am ? 'de manhã' : 'à tarde') : (am ? 'por la mañana' : 'por la tarde');
    if (!times.length) {
        const other = (am ? afternoon : morning)[0];
        if (!other) return pt ? 'Não há mais vagas nesse dia. Quer consultar outro dia?' : 'Ya no hay turnos ese día. ¿Consultamos otro día?';
        return pt ? `Não há vagas ${period}. Pode ser às *${other}*?` : `No hay turnos ${period}. ¿Te sirve a las *${other}*?`;
    }
    if (times.length === 1) {
        return pt
            ? `Tenho horário às *${times[0]}*. Esse horário serve para você?`
            : `Tengo turno a las *${times[0]}*. ¿Te sirve ese horario?`;
    }
    const ranges = [];
    for (const time of times) {
        const last = ranges.at(-1);
        if (last && minutes(time) === minutes(last.end) + 1) last.end = time;
        else ranges.push({ start: time, end: time });
    }
    const lines = ranges.map(({ start, end }) => start === end ? `• ${start}` : `• ${start} ${pt ? 'às' : 'a'} ${end}`).join('\n');
    return pt
        ? `Horários de início ${period}\n${lines}\n\nSugiro *${times[0]}*. Qual horário você prefere?`
        : `Horarios de inicio ${period}\n${lines}\n\nTe sugiero las *${times[0]}*. ¿Qué hora prefieres?`;
}

async function replyForPeriod(query, selected, { api, lang, onAvailability }) {
    try {
        const slots = await api.getAvailableSlots(query.fecha, query.profesional_id, query.servicio_id, {
            requireVerified: true, includeAllStarts: true, servicioIds: query.servicios_ids
        });
        onAvailability(query);
        return formatPeriodSummary(slots, lang, selected);
    } catch {
        return msgs.getLocalized(lang, 'API_ERROR');
    }
}

function matchingDate(day) {
    const { dateStr: today } = getAsuncionDateTimeParts();
    if (day === 'hoje' || day === 'hoy') return today;
    if (day === 'amanha' || day === 'manana') {
        const next = new Date(`${today}T00:00:00Z`);
        next.setUTCDate(next.getUTCDate() + 1);
        return next.toISOString().slice(0, 10);
    }
    if (day < today) return null;
    const explicit = new Date(`${day}T00:00:00Z`);
    return Number.isFinite(explicit.getTime()) && explicit.toISOString().slice(0, 10) === day ? day : null;
}

function exactTime(text) {
    const match = normalize(text).match(/^(?:(?:as|a las) )?([01]?\d|2[0-3])[:h.]([0-5]\d)[.!?]?$/);
    return match ? `${match[1].padStart(2, '0')}:${match[2]}` : null;
}

// Manter os extremos de cada janela livre, mesmo quando caem fora dos múltiplos de 5.
const minutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));

function suggestions(slots, requested) {
    if (!Array.isArray(slots) || !slots.length) return [];
    if (!requested) {
        return slots.filter((time, i) => minutes(time) % 5 === 0
            || !i || i === slots.length - 1 || minutes(time) - minutes(slots[i - 1]) > 1
            || minutes(slots[i + 1]) - minutes(time) > 1);
    }
    if (slots.includes(requested)) return [requested];
    const isMorning = requested < '12:00';
    const samePeriod = slots.filter((time) => (time < '12:00') === isMorning);
    const pool = samePeriod.length ? samePeriod : slots;
    const reqMin = minutes(requested);
    let before = null;
    let after = null;
    for (const slot of pool) {
        const slotMin = minutes(slot);
        if (slotMin < reqMin && (!before || slotMin > minutes(before))) before = slot;
        if (slotMin > reqMin && (!after || slotMin < minutes(after))) after = slot;
    }
    return [before, after].filter(Boolean);
}

function crossesGap(reply, freeSlots) {
    const clean = normalize(String(reply || '').replace(/[*_]/g, ''));
    if (!clean) return false;
    const freeSet = new Set((freeSlots || []).map((slot) => minutes(slot)));
    const rangeRegex = /\b([01]?\d|2[0-3])[:h.]([0-5]\d)\s*(?:as|a|al|ate|hasta(?:\s+las)?|-|–)\s*(?:las\s+|as\s+)?([01]?\d|2[0-3])[:h.]([0-5]\d)\b/g;
    for (const match of clean.matchAll(rangeRegex)) {
        const start = Number(match[1]) * 60 + Number(match[2]);
        const end = Number(match[3]) * 60 + Number(match[4]);
        if (start < end) {
            for (let t = start; t <= end; t++) {
                if (!freeSet.has(t)) return true;
            }
        }
    }
    return false;
}

function unavailableTime(lang, fecha, time, slots) {
    const alternatives = slots.map((slot) => `• ${slot}`).join('\n');
    return lang === 'pt'
        ? `O horário das ${time} está indisponível para ${fecha}. ${alternatives ? 'Pode ser um destes horários?\n' + alternatives : 'Quer consultar outro dia?'}`
        : `El horario de las ${time} no está disponible para el ${fecha}. ${alternatives ? '¿Te sirve alguno de estos horarios?\n' + alternatives : '¿Consultamos otro día?'}`;
}

async function replyForTime(query, time, name, { api, ai, lang, phone, sessionService, onAvailability, telegramAlert }) {
    const isPt = lang === 'pt';
    try {
        const { fecha, profesional_id, servicio_id, servicios_ids } = query;
        if (!name || name.trim().length < 2) {
            const slots = await api.getAvailableSlots(fecha, profesional_id, servicio_id, {
                requireVerified: true, includeAllStarts: true, servicioIds: servicios_ids
            });
            if (!slots.includes(time)) {
                onAvailability(query);
                return unavailableTime(lang, fecha, time, suggestions(slots, time));
            }
            onAvailability({ ...query, hora_inicio: time });
            return isPt ? `${time} está disponível em ${fecha}. Qual é seu nome completo?`
                : `Las ${time} están disponibles el ${fecha}. ¿Cuál es tu nombre completo?`;
        }
        const result = await ai.executeTool('crear_reserva', { ...query, hora_inicio: time, cliente_nome: name }, {
            phone, lang, apiService: api, sessionService, telegramAlert, requireBookingConfirmation: true
        });
        if (result.alternatives) {
            onAvailability(query);
            return unavailableTime(lang, fecha, time, result.alternatives);
        }
        if (!result.pending_confirmation) return msgs.getLocalized(lang, 'API_ERROR');
        const s = result.summary;
        return isPt
            ? `Você confirma *${s.servicio_nome}* com *${s.profesional_nome}* em *${fecha} às ${time}*, para *${s.cliente_nome}*?`
            : `¿Confirmas *${s.servicio_nome}* con *${s.profesional_nome}* el *${fecha} a las ${time}*, para *${s.cliente_nome}*?`;
    } catch {
        return msgs.getLocalized(lang, 'API_ERROR');
    }
}

async function reply(request, { api, lang, loadServices, loadProfessionals, onAvailability }) {
    const isPt = lang === 'pt';
    if (request.kind === 'address') {
        const address = await api.getBranchAddress?.();
        return address ? (isPt ? `📍 Nosso endereço é *${address}*.` : `📍 Nuestra dirección es *${address}*.`) : null;
    }
    if (request.kind === 'hours') {
        const config = await api.obtenerConfiguracionSucursal?.();
        const opening = String(config?.horario_apertura || '').match(/^\d{2}:\d{2}/)?.[0];
        const closing = String(config?.horario_cierre || '').match(/^\d{2}:\d{2}/)?.[0];
        if (!opening || !closing) return null;
        return isPt
            ? `🕐 Horário padrão de atendimento: das *${opening}* às *${closing}*. Os horários disponíveis para reserva variam por dia.`
            : `🕐 Horario habitual de atención: de *${opening}* a *${closing}*. La disponibilidad para reservar varía según el día.`;
    }
    if (request.kind === 'prices') {
        return msgs.getLocalized(lang, 'PRICE_INFO_UNAVAILABLE');
    }
    if (request.kind === 'services') {
        let services;
        try {
            services = await loadServices({ forceRefresh: true, strict: true });
        } catch {
            return msgs.getLocalized(lang, 'API_ERROR');
        }
        const lines = (services || [])
            .filter((service) => service?.nombre)
            .map((service) => {
                const duration = Number(service.duracion);
                const durationSuffix = Number.isFinite(duration) && duration > 0 ? ` (${duration} min)` : '';
                return `• ${localizeServiceName(service.nombre, lang)}${durationSuffix}`;
            });
        if (!lines.length) return null;
        return `${isPt ? `*Serviços disponíveis (${lines.length})*` : `*Servicios disponibles (${lines.length})*`}\n${lines.join('\n')}`;
    }

    const date = matchingDate(request.day);
    if (!date) return null;
    const [services, professionals] = await Promise.all([loadServices(), loadProfessionals()]);
    const matchingServices = services.filter((service) => canonicalServiceKey(service.nombre) === canonicalServiceKey(request.service));
    const matchingProfessionals = professionals.filter((professional) => {
        const name = normalize(professional.name);
        return name === request.professional || name.split(' ')[0] === request.professional;
    });
    if (matchingServices.length !== 1 || matchingProfessionals.length !== 1) return null;

    const [service] = matchingServices;
    const [professional] = matchingProfessionals;
    try {
        const slots = await api.getAvailableSlots(date, professional.id, service.id, {
            requireVerified: true, includeAllStarts: true
        });
        onAvailability?.({ fecha: date, profesional_id: professional.id, servicio_id: service.id, servicios_ids: [service.id] });
        const displayService = localizeServiceName(service.nombre, lang);
        const label = `*${displayService}* ${isPt ? 'com' : 'con'} *${professional.name}* ${isPt ? 'em' : 'el'} *${date}*`;
        if (!slots.length) {
            return isPt ? `Não há horários disponíveis para ${label}. Quer consultar outro dia?`
                : `No hay horarios disponibles para ${label}. ¿Quieres consultar otro día?`;
        }
        return `📅 ${label}\n\n${formatPeriodSummary(slots, lang)}`;
    } catch {
        return msgs.getLocalized(lang, 'API_ERROR');
    }
}

module.exports = { parseRequest, reply, matchingDate, exactTime, suggestions, crossesGap, replyForTime, unavailableTime,
    periodChoice, formatPeriodSummary, replyForPeriod };
