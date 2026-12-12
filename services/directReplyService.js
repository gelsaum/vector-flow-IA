const msgs = require('../constants/messages');
const { getAsuncionDateTimeParts } = require('./phoneUtils');
const { localizeServiceName, canonicalServiceKey } = require('./serviceLocalization');

const FAQS = {
    address: /^(?:endereco|qual (?:e )?o endereco(?: de voces)?|onde (?:fica|voces ficam)|direccion|cual es la direccion|donde (?:estan|queda))$/,
    hours: /^(?:horario de funcionamento|qual (?:e )?o horario de funcionamento|que horas (?:voces )?(?:abrem|fecham)|horario de atencion|cual es el horario de atencion|a que hora (?:abren|cierran))$/,
    services: /^(?:(?:lista de )?(?:servicos|servicios|serivcos)|(?:qual|quais|que|cuales) (?:servicos|servicios|serivcos) (?:(?:voces|vcs|ustedes) )?(?:oferecem|ofrecen|tem|tienen|fazem|hacen))$/
};
const AVAILABILITY = /^(?:quais (?:sao )?(?:(?:os|as) )?(?:horarios|vagas)(?: disponiveis)?|(?:tem|ha) (?:horarios?|vagas?)(?: disponiveis)?|(?:que|cuales son los) (?:horarios|turnos)(?: disponibles)?|hay (?:horarios?|turnos?)(?: disponibles)?) (?:para )?(hoje|amanha|hoy|manana|\d{4}-\d{2}-\d{2}) (?:para|pra) (.+) (?:com|con) (.+)$/;

function normalize(value) {
    return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim().replace(/ +/g, ' ');
}

function parseRequest(text) {
    if (/[\r\n]/.test(text)) return null;
    const query = normalize(text).replace(/^[¿¡]+|[?!.,]+$/g, '').trim().replace(/^(?:e|y) /, '');
    for (const [kind, pattern] of Object.entries(FAQS)) {
        if (pattern.test(query)) return { kind };
    }
    const match = query.match(AVAILABILITY);
    if (!match) return null;
    const [, day, service, professional] = match;
    return { kind: 'availability', day, service, professional };
}

function formatPeriodSummary(slots, lang) {
    const morning = slots.filter((s) => s < '12:00');
    const afternoon = slots.filter((s) => s >= '12:00');
    const isPt = lang === 'pt';
    const lines = [];
    if (morning.length > 0) {
        lines.push(isPt
            ? `• *Manhã:* ${morning[0]} às ${morning[morning.length - 1]} (${morning.length} opções)`
            : `• *Mañana:* ${morning[0]} a ${morning[morning.length - 1]} (${morning.length} opciones)`);
    }
    if (afternoon.length > 0) {
        lines.push(isPt
            ? `• *Tarde:* ${afternoon[0]} às ${afternoon[afternoon.length - 1]} (${afternoon.length} opções)`
            : `• *Tarde:* ${afternoon[0]} a ${afternoon[afternoon.length - 1]} (${afternoon.length} opciones)`);
    }
    return lines.join('\n');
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

async function reply(request, { api, lang, loadServices, loadProfessionals }) {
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
    if (request.kind === 'services') {
        const services = await loadServices();
        const lines = services.filter((service) => service.nombre).map((service) => `• ${localizeServiceName(service.nombre, lang)}`);
        if (!lines.length) return null;
        return `${isPt ? '*Serviços disponíveis*' : '*Servicios disponibles*'}\n${lines.join('\n')}`;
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
        const slots = await api.getAvailableSlots(date, professional.id, service.id, { requireVerified: true });
        const displayService = localizeServiceName(service.nombre, lang);
        const label = `*${displayService}* ${isPt ? 'com' : 'con'} *${professional.name}* ${isPt ? 'em' : 'el'} *${date}*`;
        if (!slots.length) {
            return isPt ? `Não há horários disponíveis para ${label}. Quer consultar outro dia?`
                : `No hay horarios disponibles para ${label}. ¿Quieres consultar otro día?`;
        }
        if (slots.length > 12) {
            const summary = formatPeriodSummary(slots, lang);
            return isPt
                ? `📅 Temos horários disponíveis para ${label}:\n${summary}\n\nVocê prefere de *manhã*, à *tarde* ou algum horário específico?`
                : `📅 Tenemos horarios disponibles para ${label}:\n${summary}\n\n¿Prefieres por la *mañana*, por la *tarde* o algún horario específico?`;
        }
        const lines = slots.map((slot) => `• ${slot}`).join('\n');
        return isPt ? `📅 Horários disponíveis para ${label}:\n${lines}\n\nQual horário você prefere?`
            : `📅 Horarios disponibles para ${label}:\n${lines}\n\n¿Qué horario prefieres?`;
    } catch {
        return msgs.getLocalized(lang, 'API_ERROR');
    }
}

module.exports = { parseRequest, reply, matchingDate };
