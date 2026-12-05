function getBusinessConfig() {
    return {
        name: (process.env.BUSINESS_NAME || 'VectorFlow').trim(),
        niche: (process.env.BUSINESS_NICHE || 'serviços e agendamentos').trim(),
        emoji: (process.env.BUSINESS_EMOJI || '📅').trim()
    };
}

module.exports = { getBusinessConfig };
