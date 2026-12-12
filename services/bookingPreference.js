const { matchingDate } = require('./directReplyService');
const { getAsuncionDateTimeParts } = require('./phoneUtils');

const WEEKDAYS = new Map([
    ['domingo', 0], ['segunda', 1], ['lunes', 1], ['terca', 2], ['martes', 2],
    ['quarta', 3], ['miercoles', 3], ['quinta', 4], ['jueves', 4], ['sexta', 5],
    ['viernes', 5], ['sabado', 6]
]);

const DAY = `hoje|hoy|amanha|manana|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}/\\d{1,2}(?:/\\d{4})?|(?:${[...WEEKDAYS.keys()].join('|')})(?:[- ]feira)?`;
const HOUR = '(?:[01]?\\d|2[0-3])';
const REQUEST = new RegExp(
    `^(?<request>.+?)(?: (?:para |pra |el |na |no )?(?:dia )?(?<day>${DAY}))?`
    + `(?: (?:(?:as |a las |a )?(?<time>${HOUR}(?::[0-5]\\d|h[0-5]?\\d|h))|(?:as |a las |a )(?<hour>${HOUR})))?`
    + '(?: (?:a |de |pela |por la )?(?<period>manha|manana|tarde|noite|noche))?$'
);

function parseBookingRequest(text) {
    const clean = String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
        .replace(/(\d)\.(?=\d{2}\b)/g, '$1:').replace(/[!?¿¡.,]+/g, ' ').trim().replace(/\s+/g, ' ')
        .replace(/^(?:oi|ola|hola|bom dia|boa tarde|boa noite|buen dia|buenos dias|buenas tardes|buenas noches) /, '')
        .replace(/ (?:por favor|porfa)$/, '');
    const result = REQUEST.exec(clean)?.groups;
    if (!result) return null;
    const { request, day, time, period } = result;
    const verb = request.replace(/^(?:(?:eu )?(?:quero|gostaria de|posso|queria|preciso)|(?:yo )?(?:quiero|quisiera|puedo|necesito)) /, '');
    const usual = /^(?:o de sempre|lo de siempre)$/.test(verb);
    const generic = /^(?:agendar|marcar|reservar|sacar|pedir)(?: (?:um horario|um agendamento|uma reserva|un turno|una cita|una reserva))?$/.test(verb)
        || /^(?:quero|quiero|gostaria de|quisiera|tem|hay) (?:um horario|horario|horarios|un turno|turnos|una cita|citas)$/.test(request);
    if (!usual && !generic) return null;

    const [hour, minute] = (time || result.hour)?.split(/[:h]/) || [];
    return {
        day,
        time: hour ? `${hour.padStart(2, '0')}:${(minute || '00').padStart(2, '0')}` : null,
        period: period === 'manana' ? 'manha' : period === 'noche' ? 'noite' : period
    };
}

function periodOf(time) {
    if (time < '12:00') return 'manha';
    return time < '18:00' ? 'tarde' : 'noite';
}

function weekdayOf(day) {
    return new Date(`${day}T00:00:00Z`).getUTCDay();
}

function addDays(day, count) {
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + count);
    return date.toISOString().slice(0, 10);
}

function mostFrequent(values) {
    const counts = new Map();
    for (const value of values) counts.set(value, (counts.get(value) || 0) + 1);
    const [first, second] = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    return first?.[1] >= 2 && first[1] !== second?.[1] ? first[0] : null;
}

function bookingSchedule(request, appointmentTimes) {
    const times = appointmentTimes.map((value) => value.slice(11));
    const preferredTime = mostFrequent(times);
    const period = request.period || (request.time ? periodOf(request.time) : mostFrequent(times.map(periodOf)));
    if (request.time && request.period && periodOf(request.time) !== request.period) return null;

    const today = getAsuncionDateTimeParts().dateStr;
    const currentWeekday = weekdayOf(today);
    let weekday = mostFrequent(appointmentTimes.map((value) => weekdayOf(value.slice(0, 10))));
    let dates;
    if (request.day) {
        weekday = WEEKDAYS.get(request.day.replace(/[- ]feira$/, ''));
        let explicitDay = request.day;
        if (explicitDay.includes('/')) {
            const [day, month, year = today.slice(0, 4)] = explicitDay.split('/');
            explicitDay = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
        }
        const date = weekday === undefined
            ? matchingDate(explicitDay)
            : addDays(today, (weekday - currentWeekday + 7) % 7);
        if (!date) return null;
        dates = [date];
    } else if (weekday !== null) {
        const date = addDays(today, (weekday - currentWeekday + 7) % 7);
        dates = [date, addDays(date, 7)];
    } else {
        if (!period) return null;
        dates = [today, addDays(today, 1)];
    }

    return {
        dates,
        period,
        exactTime: request.time,
        preferredTime: preferredTime && periodOf(preferredTime) === period ? preferredTime : null
    };
}

function selectBookingTime(slots, { exactTime, period, preferredTime }) {
    if (exactTime) return slots.includes(exactTime) ? exactTime : null;
    const choices = slots.filter((slot) => !period || periodOf(slot) === period);
    if (!preferredTime || !choices.length) return choices[0] || null;
    const asMinutes = (time) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
    const target = asMinutes(preferredTime);
    return choices.reduce((best, slot) =>
        Math.abs(asMinutes(slot) - target) < Math.abs(asMinutes(best) - target) ? slot : best
    );
}

module.exports = { parseBookingRequest, bookingSchedule, selectBookingTime };
