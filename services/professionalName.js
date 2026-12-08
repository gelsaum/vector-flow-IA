function formatProfessionalName(professional = {}) {
    const { nombres, apellidos, nombre_completo, nombre, name } = professional || {};
    const firstName = typeof nombres === 'string' ? nombres.trim() : '';
    const lastName = typeof apellidos === 'string' ? apellidos.trim() : '';
    if (firstName && lastName) return `${firstName} ${lastName}`;

    const fullName = [nombre_completo, nombre, name].find((value) => typeof value === 'string' && value.trim());
    if (!fullName) return firstName || lastName;

    const parts = fullName.split(',').map((part) => part.trim());
    if (parts.length === 2 && parts.every(Boolean)) return `${parts[1]} ${parts[0]}`;
    return fullName.trim();
}

module.exports = { formatProfessionalName };
