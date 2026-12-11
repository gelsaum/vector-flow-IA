const PT_MAP = {
    'corte de pelo': 'Corte de Cabelo',
    'corte de cabello': 'Corte de Cabelo',
    cejas: 'Sobrancelhas',
    'diseno de cejas': 'Design de Sobrancelhas',
    depilacion: 'Depilação',
    barba: 'Barba',
    'corte y barba': 'Corte de Cabelo e Barba',
    'corte de pelo y barba': 'Corte de Cabelo e Barba',
    afeitado: 'Barbear',
    'limpieza facial': 'Limpeza Facial',
    peinado: 'Penteado',
    alisado: 'Alisamento',
    manicura: 'Manicure',
    pedicura: 'Pedicure'
};

const ES_MAP = {
    'corte de cabelo': 'Corte de Pelo',
    sobrancelha: 'Cejas',
    sobrancelhas: 'Cejas',
    sombrancelha: 'Cejas',
    sombrancelhas: 'Cejas',
    'design de sobrancelhas': 'Diseño de Cejas',
    depilacao: 'Depilación',
    depilacion: 'Depilación',
    'limpeza facial': 'Limpieza Facial',
    penteado: 'Peinado',
    alisamento: 'Alisado'
};

const CANONICAL_MAP = {
    'corte de cabelo': 'corte de pelo',
    'corte de cabello': 'corte de pelo',
    sobrancelha: 'cejas',
    sobrancelhas: 'cejas',
    sombrancelha: 'cejas',
    sombrancelhas: 'cejas',
    depilacao: 'depilacion',
    'limpeza facial': 'limpieza facial',
    penteado: 'peinado',
    alisamento: 'alisado'
};

function normalizeKey(value) {
    return String(value || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .trim()
        .replace(/\s+/g, ' ');
}

function canonicalServiceKey(value) {
    const key = normalizeKey(value);
    return CANONICAL_MAP[key] || key;
}

function localizeSingle(name, lang = 'es') {
    const trimmed = String(name || '').trim();
    if (!trimmed) return '';
    const key = normalizeKey(trimmed);
    const table = lang === 'pt' ? PT_MAP : ES_MAP;
    return table[key] || trimmed;
}

function localizeServiceName(name, lang = 'es') {
    const raw = String(name || '').trim();
    if (!raw) return '';
    if (raw.includes(' + ')) {
        return raw.split(' + ').map((part) => localizeSingle(part, lang)).join(' + ');
    }
    return localizeSingle(raw, lang);
}

module.exports = {
    localizeServiceName,
    canonicalServiceKey
};
