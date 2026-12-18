const { randomUUID } = require('node:crypto');

// Só o bot escreve este prefixo. Texto livre do cliente vem depois de Tel.
const PREFIX = 'Agendado via Bot IA WhatsApp';
const GROUP = /^Agendado via Bot IA WhatsApp \| Grupo ([a-f0-9-]{36}) (\d+)\/(\d+) \| Tel: /;

function groupPrefix(count) {
    const id = randomUUID();
    return (index) => `${PREFIX} | Grupo ${id} ${index + 1}/${count}`;
}

function groupPart(cita) {
    const match = GROUP.exec(cita.observaciones);
    return match && { id: match[1], index: Number(match[2]), count: Number(match[3]) };
}

// O relatório de ocupação continua usando cada intervalo individualmente.
// Consultas do cliente, histórico e lembretes precisam de um atendimento único.
function groupAppointments(citas) {
    const groups = new Map();
    const result = [];
    for (const cita of citas) {
        const part = groupPart(cita);
        if (!part) {
            result.push(cita);
            continue;
        }
        if (!groups.has(part.id)) groups.set(part.id, []);
        groups.get(part.id).push({ part, cita });
    }
    for (const group of groups.values()) {
        group.sort((a, b) => a.part.index - b.part.index);
        const { cita: first, part: { count } } = group[0];
        const ids = group.map(({ cita }) => Number(cita.cita_id));
        const complete = count > 1 && group.length === count && new Set(ids).size === count
            && group.every(({ part, cita }, i) => part.index === i + 1 && part.count === count
                && Number.isSafeInteger(ids[i]) && ids[i] > 0
                && cita.estado !== 'cancelada' && cita.cliente?.telefono === first.cliente?.telefono
                && cita.fecha === first.fecha && cita.profesional?.id === first.profesional?.id
                && cita.hora_fin > cita.hora_inicio && (!i || cita.hora_inicio === group[i - 1].cita.hora_fin));
        result.push({
            ...first,
            hora_fin: group.at(-1).cita.hora_fin,
            servicio: { ...first.servicio, nombre: group.map(({ cita }) => cita.servicio?.nombre).join(' + ') },
            servicios_ids: group.map(({ cita }) => Number(cita.servicio?.id)),
            cita_ids: ids,
            incomplete: !complete,
            cancelable: complete && group.every(({ cita }) => cita.cancelable !== false)
        });
    }
    return result;
}

module.exports = { PREFIX, groupPrefix, groupAppointments };
