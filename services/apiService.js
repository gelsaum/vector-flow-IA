const { format, parse, isValid } = require('date-fns');
if (process.env.NODE_ENV !== 'test') require('dotenv').config();
const telegramAlert = require('./telegramAlert');
const { getAsuncionDateTimeParts, formatUrutauPhone, isFutureStart } = require('./phoneUtils');
const { formatProfessionalName } = require('./professionalName');
const mutationStore = require('./erpMutationStore');
const sessionService = require('./sessionService');
const errorLogService = require('./errorLogService');
const { canonicalServiceKey } = require('./serviceLocalization');
const { PREFIX, groupPrefix, groupAppointments } = require('./appointmentGroup');

const CACHE_TTL_MS = 30 * 60 * 1000;
const MUTATION_REVIEW = { success: false, reason: 'needs_review' };
const BOOKED_SLOT_REASON = 'Ya existe una cita en este horario';
const BOOKING_HISTORY_LOOKBACK_DAYS = 90;
const BOOKING_HISTORY_CACHE_MS = 24 * 60 * 60 * 1000;
const BOOKING_HISTORY_CACHE_SIZE = 1024;

class ApiService {
    constructor() {
        this.tenantId = null;
        this.branchId = null;
        this.branchAddress = null;
        this.headers = { 'Content-Type': 'application/json' };
        this.TIMEOUT_MS = 10000;
        this._servicesCache = { data: null, expiresAt: 0 };
        this._configCache = { data: null, expiresAt: 0 };
        this._employeesCache = { data: null, expiresAt: 0 };
        this._bookingHistoryCache = new Map();
        this._bookingQueues = new Map();
    }

    _getBaseUrl() {
        return (process.env.URUTAU_API_URL || 'https://studioferreira.codeart.com.py/api/v1').replace(/\/$/, '');
    }

    _getApiKey() {
        return process.env.URUTAU_API_KEY || null;
    }

    _parsePositiveInt(value) {
        const n = Number(value);
        return Number.isInteger(n) && n > 0 ? n : null;
    }

    _getHeaders(extra = {}) {
        const headers = { 'Content-Type': 'application/json' };
        const key = this._getApiKey();
        if (key) headers['X-Tenant-Key'] = key;
        const tenantId = this.tenantId || this.headers['X-Tenant-ID'];
        const branchId = this.branchId || this.headers['X-Branch-ID'];
        if (tenantId) headers['X-Tenant-ID'] = String(tenantId);
        if (branchId) headers['X-Branch-ID'] = String(branchId);
        return { ...headers, ...extra };
    }

    _normalizeDateToApi(dateStr) {
        if (!dateStr) return null;
        const clean = String(dateStr).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
            const parsedIso = parse(clean, 'yyyy-MM-dd', new Date());
            return isValid(parsedIso) ? { apiDate: clean, parsedDate: parsedIso } : null;
        }
        const parsedBr = parse(clean, 'dd/MM/yyyy', new Date());
        if (isValid(parsedBr)) {
            return { apiDate: format(parsedBr, 'yyyy-MM-dd'), parsedDate: parsedBr };
        }
        return null;
    }

    async _fetchWithTimeout(url, options = {}) {
        const { allowNotFound = false, noRetry = false, ...fetchOptions } = options || {};
        const method = String(fetchOptions.method || 'GET').toUpperCase();
        const maxAttempts = (!noRetry && method === 'GET') ? 3 : 1;

        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const startedAt = Date.now();
            const controller = new AbortController();
            const id = setTimeout(() => controller.abort(), this.TIMEOUT_MS);
            try {
                const response = await fetch(url, {
                    ...fetchOptions,
                    headers: this._getHeaders(fetchOptions.headers || {}),
                    signal: controller.signal
                });
                if (!response.ok) {
                    const text = await response.text();
                    const err = new Error(`Erro HTTP ${response.status}: ${text}`);
                    err.status = response.status;
                    err.body = text;
                    throw err;
                }
                return await response.json();
            } catch (error) {
                const durationMs = Date.now() - startedAt;
                const isTransient = error.name === 'AbortError'
                    || [502, 503, 504].includes(error.status)
                    || !Number.isInteger(error.status);
                if (attempt < maxAttempts && isTransient) {
                    const delayMs = process.env.NODE_ENV === 'test' ? 10 : attempt * 1500;
                    await new Promise((resolve) => setTimeout(resolve, delayMs));
                    continue;
                }

                if (allowNotFound && error.status === 404) {
                    throw error;
                }
                if (error.name === 'AbortError') {
                    const timeoutErr = new Error(`Timeout da API após ${this.TIMEOUT_MS}ms`);
                    const { traceId } = await errorLogService.record({
                        category: 'URUTAU_API',
                        action: url,
                        durationMs,
                        message: timeoutErr.message
                    });
                    telegramAlert.send('ERRO API URUTAU', `Timeout ao consultar ${url}`, { traceId });
                    throw timeoutErr;
                }
                const { traceId } = await errorLogService.record({
                    category: 'URUTAU_API',
                    action: url,
                    httpStatus: Number.isInteger(error.status) ? error.status : null,
                    durationMs,
                    message: error.status ? `HTTP ${error.status}: ${String(error.body || '').slice(0, 280)}` : error.message
                });
                if (error.status >= 500) {
                    telegramAlert.send('ERRO API URUTAU', `HTTP ${error.status} em ${url}: ${String(error.body || '').slice(0, 250)}`, { traceId });
                }
                throw error;
            } finally {
                clearTimeout(id);
            }
        }
    }

    async init() {
        const apiKey = this._getApiKey();
        if (!apiKey) {
            console.error('[ApiService] ERRO: URUTAU_API_KEY não definida no arquivo .env');
            return;
        }
        try {
            console.info('[ApiService] Inicializando conexão com Urutau API...');
            const data = await this._fetchWithTimeout(`${this._getBaseUrl()}/info`);

            if (data.success) {
                this.tenantId = data.data.tenant_id;
                this.headers['X-Tenant-ID'] = this.tenantId;
                const sucursales = data.data.sucursales;
                console.info(`[ApiService] Tenant ID conectado: ${this.tenantId}`);

                if (sucursales && sucursales.length > 0) {
                    const mainBranch = sucursales.find((s) => s.is_principal) || sucursales[0];
                    this.branchId = mainBranch.id;
                    this.branchAddress = typeof mainBranch.direccion === 'string' ? mainBranch.direccion.trim() : null;
                    this.headers['X-Branch-ID'] = String(this.branchId);
                    console.info(`[ApiService] Branch ID configurado: ${this.branchId} (${mainBranch.nombre})`);
                } else {
                    console.warn('[ApiService] AVISO: Nenhuma sucursal disponível para esta API Key.');
                }
            } else {
                console.error('[ApiService] ERRO na inicialização:', data.error);
                throw new Error('Init API Error: ' + data.error);
            }
        } catch (error) {
            console.error('[ApiService] Erro crítico de rede ao iniciar conexão com a API:', error.message);
        }
    }

    async getBranchAddress() {
        if (!this.branchId) await this.init();
        return this.branchAddress;
    }

    async obtenerConfiguracionSucursal(forceRefresh = false) {
        if (!forceRefresh && this._configCache.data && Date.now() < this._configCache.expiresAt) {
            return this._configCache.data;
        }
        if (!this.branchId) await this.init();
        if (!this.branchId) return null;
        try {
            const jsonData = await this._fetchWithTimeout(`${this._getBaseUrl()}/sucursal/configuracion`);
            if (jsonData.success && jsonData.data) {
                this._configCache = { data: jsonData.data, expiresAt: Date.now() + CACHE_TTL_MS };
                return jsonData.data;
            }
            return null;
        } catch (error) {
            console.error('[ApiService] Erro ao obter configuração da sucursal:', error.message);
            return null;
        }
    }

    async listarProfissionaisDisponiveis(dateStr, forceRefresh = false) {
        if (!forceRefresh && this._employeesCache.data && Date.now() < this._employeesCache.expiresAt) {
            return this._employeesCache.data;
        }
        if (!this.branchId) await this.init();
        const safeBranchId = this._parsePositiveInt(this.branchId);
        if (!safeBranchId) return [];
        try {
            const jsonData = await this._fetchWithTimeout(
                `${this._getBaseUrl()}/sucursales/${safeBranchId}/empleados`
            );
            if (jsonData.success && jsonData.data && jsonData.data.empleados) {
                const list = jsonData.data.empleados.map((e) => ({
                    id: e.id,
                    name: formatProfessionalName(e) || `Profissional #${e.id}`
                }));
                this._employeesCache = { data: list, expiresAt: Date.now() + CACHE_TTL_MS };
                return list;
            }
            return [];
        } catch (error) {
            if (Array.isArray(this._employeesCache.data) && this._employeesCache.data.length > 0) {
                console.warn('[ApiService] Usando cache anterior de profissionais após falha:', error.message);
                return this._employeesCache.data;
            }
            console.error('[ApiService] Erro ao buscar profissionais:', error.message);
            throw new Error('API_ERROR');
        }
    }

    async listarServicios(empresaId = 1, forceRefresh = false, { strict = false } = {}) {
        const bypassCache = Boolean(forceRefresh || strict);
        if (!bypassCache && this._servicesCache.data && Date.now() < this._servicesCache.expiresAt) {
            return this._servicesCache.data;
        }
        if (!this.branchId) await this.init();
        const safeEmpresaId = this._parsePositiveInt(empresaId) || 1;
        try {
            const jsonData = await this._fetchWithTimeout(
                `${this._getBaseUrl()}/servicios?empresa_id=${safeEmpresaId}`
            );
            if (jsonData?.success && Array.isArray(jsonData.data?.servicios)) {
                const list = jsonData.data.servicios
                    .filter((s) => s && s.activo !== false)
                    .map((s) => ({
                        id: s.id,
                        nombre: s.nombre,
                        duracion: s.duracion_minutos
                    }));
                this._servicesCache = { data: list, expiresAt: Date.now() + CACHE_TTL_MS };
                return list;
            }
            if (strict) throw new Error('API_ERROR');
            return [];
        } catch (error) {
            if (strict) {
                console.error('[ApiService] Erro ao buscar serviços em tempo real:', error.message);
                throw new Error('API_ERROR');
            }
            if (Array.isArray(this._servicesCache.data) && this._servicesCache.data.length > 0) {
                console.warn('[ApiService] Usando cache anterior de serviços após falha:', error.message);
                return this._servicesCache.data;
            }
            console.error('[ApiService] Erro ao buscar serviços:', error.message);
            return [];
        }
    }

    _parseTimeToMinutes(timeStr) {
        const match = String(timeStr || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
        if (!match) return null;
        const h = Number(match[1]);
        const m = Number(match[2]);
        const s = Number(match[3] || 0);
        if (h > 23 || m > 59 || s > 59) return null;
        return (h * 60) + m + (s / 60);
    }

    _formatMinutesToHHMM(totalMinutes) {
        const h = Math.floor(totalMinutes / 60);
        const m = totalMinutes % 60;
        return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }

    _serviceIds(primary, others) {
        if (others != null && !Array.isArray(others)) return null;
        const ids = [primary, ...(others || [])].map((id) => this._parsePositiveInt(id));
        return ids.includes(null) ? null : [...new Set(ids)];
    }

    _servicePlan(ids, catalog) {
        if (!ids?.length) throw new Error('Serviços inválidos');
        const parts = ids.map((id) => {
            const duration = this._parsePositiveInt(catalog.find((s) => Number(s.id) === id)?.duracion);
            if (!duration) throw new Error(`Duração desconhecida para o serviço ${id}`);
            return { id, duration };
        });
        return {
            parts,
            primaryServiceId: parts.reduce((a, b) => a.duration >= b.duration ? a : b).id,
            totalDurationMinutes: parts.reduce((sum, part) => sum + part.duration, 0)
        };
    }

    _filterDaySlotsByDuration(daySlots, {
        isToday, currentAsuncionMinutes, totalDurationMinutes, includeAllStarts, occupiedIntervals
    }) {
        const dayMinutes = 24 * 60;
        const lunchLastStart = 11 * 60 + 30;
        const afternoonStart = 13 * 60 + 15;
        const slots = daySlots.map((slot) => ({
            start: this._parseTimeToMinutes(slot?.hora_inicio),
            end: this._parseTimeToMinutes(slot?.hora_fin),
            available: slot?.disponible === true,
            reason: slot?.motivo_no_disponible
        })).filter(({ start }) => start !== null);
        const lastStart = Math.max(...slots.map(({ start }) => start));
        const gridStep = slots.find(({ start, end }) => end !== null && end > start && end - start <= 120);
        const slotStepMinutes = gridStep ? gridStep.end - gridStep.start : 15;
        const openMinutes = new Uint8Array(dayMinutes);
        const blockedMinutes = new Uint8Array(dayMinutes);

        for (const slot of slots) {
            // Serviços curtos podem vir como pontos da grade, com um ponto final sem duração.
            if (slot.start === lastStart && slot.end === slot.start && slot.available) continue;
            const end = slot.end > slot.start ? slot.end : Math.min(dayMinutes, slot.start + slotStepMinutes);
            // O relatório exato só substitui um bloqueio da grade explicado por uma cita sobreposta.
            const bookedInReport = slot.reason === BOOKED_SLOT_REASON && occupiedIntervals.some(
                ([busyStart, busyEnd]) => slot.start < busyEnd && end > busyStart
            );
            if (slot.start > lunchLastStart && slot.start < afternoonStart) continue;
            const blockEnd = slot.start <= lunchLastStart ? Math.min(end, lunchLastStart + slotStepMinutes) : end;
            if (slot.available || bookedInReport) {
                openMinutes.fill(1, Math.ceil(slot.start), Math.floor(blockEnd));
            } else {
                blockedMinutes.fill(1, Math.floor(slot.start), Math.ceil(blockEnd));
            }
        }
        for (const [start, end] of occupiedIntervals) {
            blockedMinutes.fill(1, Math.floor(start), Math.ceil(end));
        }

        const consecutiveFreeMinutes = new Uint16Array(dayMinutes + 1);
        for (let minute = dayMinutes - 1; minute >= 0; minute--) {
            if (openMinutes[minute] && !blockedMinutes[minute]) {
                consecutiveFreeMinutes[minute] = 1 + consecutiveFreeMinutes[minute + 1];
            }
        }

        const availableTimes = [];
        const earliestStart = isToday ? currentAsuncionMinutes + 1 : 0;
        for (let start = earliestStart; start < dayMinutes;) {
            const fits = consecutiveFreeMinutes[start] >= totalDurationMinutes
                && (start <= lunchLastStart || start >= afternoonStart);
            if (fits) availableTimes.push(this._formatMinutesToHHMM(start));
            start += fits && !includeAllStarts ? totalDurationMinutes : 1;
        }
        return availableTimes;
    }

    async getAvailableSlots(dateStr, employeeId, servicioId = null, options = {}) {
        const { requireVerified = false, servicioIds = null, includeAllStarts = false } = options || {};
        if (!this.branchId) await this.init();
        if (!this.branchId) {
            if (requireVerified) throw new Error('Agenda indisponível');
            return [];
        }

        const normalized = this._normalizeDateToApi(dateStr);
        const safeEmpId = this._parsePositiveInt(employeeId);
        const resolvedServiceId = this._parsePositiveInt(servicioId || process.env.DEFAULT_SERVICIO_ID || 1);
        if (!normalized || !safeEmpId || !resolvedServiceId) return [];

        const { apiDate } = normalized;
        if (apiDate < getAsuncionDateTimeParts().dateStr) return [];
        try {
            const catalog = await this.listarServicios();
            const { primaryServiceId, totalDurationMinutes } =
                this._servicePlan(this._serviceIds(resolvedServiceId, servicioIds), catalog);
            const params = new URLSearchParams({
                profesional_id: String(safeEmpId),
                servicio_id: String(primaryServiceId),
                fecha_desde: apiDate,
                fecha_hasta: apiDate
            });

            const jsonData = await this._fetchWithTimeout(
                `${this._getBaseUrl()}/agenda/disponibilidad?${params}`
            );

            const days = jsonData?.data?.disponibilidad;
            const requestedDay = Array.isArray(days) && days.find((day) => day?.fecha === apiDate);
            if (requireVerified && (!jsonData?.success || !Array.isArray(days)
                || (days.length > 0 && !Array.isArray(requestedDay?.slots)))) {
                throw new Error('Resposta de disponibilidade inconclusiva');
            }
            if (jsonData.success && days?.length > 0) {
                const daySlots = requestedDay?.slots || [];
                if (!daySlots.some((slot) => slot?.disponible || slot?.motivo_no_disponible === BOOKED_SLOT_REASON)) return [];
                const report = await this.getReporteDiario(apiDate, {
                    professionalId: safeEmpId,
                    requireVerified: true
                });
                const occupiedIntervals = [];
                for (const cita of report) {
                    if (cita.estado === 'cancelada') continue;
                    const professionalId = cita.profesional?.id ?? cita.profesional_id;
                    if (professionalId != null && Number(professionalId) !== safeEmpId) continue;
                    const start = this._parseTimeToMinutes(cita.hora_inicio);
                    const end = this._parseTimeToMinutes(cita.hora_fin);
                    if (start === null || end === null || end <= start) {
                        throw new Error('Horário de atendimento inconclusivo no relatório diário');
                    }
                    // Reservas antigas gravavam apenas o primeiro serviço no ERP.
                    const id = this._parsePositiveInt(cita.servicio?.id);
                    const ids = id && this._historicalServiceIds(id, cita.observaciones, catalog);
                    const legacyEnd = ids?.length > 1 ? start + this._servicePlan(ids, catalog).totalDurationMinutes : end;
                    occupiedIntervals.push([start, Math.max(end, legacyEnd)]);
                }
                // A consulta e a paginação podem atravessar um minuto ou a meia-noite.
                const asuncionNow = getAsuncionDateTimeParts();
                if (apiDate < asuncionNow.dateStr) return [];
                const isToday = apiDate === asuncionNow.dateStr;
                const currentAsuncionMinutes = (asuncionNow.hour * 60) + asuncionNow.minute;

                return this._filterDaySlotsByDuration(daySlots, {
                    isToday,
                    currentAsuncionMinutes,
                    totalDurationMinutes,
                    includeAllStarts,
                    occupiedIntervals
                });
            }
            return [];
        } catch (error) {
            console.error('[ApiService] Erro ao buscar slots:', error.message);
            throw new Error('API_ERROR');
        }
    }

    _mutationScope() {
        return [this._getBaseUrl(), String(this.tenantId || this.headers['X-Tenant-ID'] || ''), String(this.branchId)];
    }

    getBookingHistoryScope() {
        return this.branchId ? JSON.stringify(this._mutationScope()) : null;
    }

    _scopedOperation(kind, operationId) {
        return operationId ? mutationStore.fingerprint([...this._mutationScope(), kind, String(operationId)]) : null;
    }

    _bookingMutationKey({ phone, apiDate, horaInicio, employeeId, serviceIds }) {
        return mutationStore.fingerprint([...this._mutationScope(), 'create', phone, apiDate, horaInicio.slice(0, 5), employeeId, ...serviceIds]);
    }

    _cancellationMutationKey(phone, citaId) {
        return mutationStore.fingerprint([...this._mutationScope(), 'cancel', phone, citaId]);
    }

    async _resolveBlockedMutation(key, row, reconcile) {
        if (row?.status === 'done') return { ...row.result, replayed: true };
        if (!row || (row.status === 'pending' && Date.now() - row.updated_at <= this.TIMEOUT_MS * 2)) {
            return MUTATION_REVIEW;
        }
        try {
            const result = await reconcile(row.details);
            if (!result) return MUTATION_REVIEW;
            await mutationStore.finish(key, row.claim_token, 'done', result);
            return { ...result, recovered: true };
        } catch (error) {
            console.error('[ApiService] Falha ao reconciliar mutação Urutau:', error.message);
            return MUTATION_REVIEW;
        }
    }

    async _executeMutation({ key, kind, operationId, details, send, reconcile }) {
        const scopedOperation = this._scopedOperation(kind, operationId);
        let token;
        try {
            token = await mutationStore.claim({ key, kind, operationId: scopedOperation, details });
        } catch (error) {
            console.error('[ApiService] Falha ao registrar mutação Urutau:', error.message);
            return MUTATION_REVIEW;
        }
        if (!token) {
            const existingKey = await mutationStore.getOperationKey(kind, scopedOperation);
            if (existingKey && existingKey !== key) return MUTATION_REVIEW;
            return this._resolveBlockedMutation(key, await mutationStore.find(key), reconcile);
        }

        try {
            const result = await send();
            if (result.success) {
                const { data, ...receipt } = result;
                await mutationStore.finish(key, token, 'done', receipt);
            } else if (result.reason === 'needs_review') {
                await mutationStore.finish(key, token, 'review');
            } else {
                // A API recusou a operação sem aplicá-la.
                await mutationStore.clear(key, token);
            }
            return result;
        } catch (error) {
            console.error('[ApiService] Resultado da mutação Urutau incerto:', error.message);
            await mutationStore.finish(key, token, 'review').catch(() => { });
            return MUTATION_REVIEW;
        }
    }

    _normalizeBookingMutation(appointmentData) {
        const normalized = this._normalizeDateToApi(appointmentData.Data);
        const employeeId = this._parsePositiveInt(appointmentData.EmployeeId);
        const serviceId = this._parsePositiveInt(appointmentData.ServicioId || process.env.DEFAULT_SERVICIO_ID || 1);
        const serviceIds = this._serviceIds(serviceId, appointmentData.ServicioIds);
        const rawTime = String(appointmentData.Horario || '').trim();
        const phone = formatUrutauPhone(appointmentData.Cliente_Telefone || '');
        if (!normalized) return { success: false, reason: 'invalid_date', message: 'Data inválida' };
        if (!employeeId || !serviceIds || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::00)?$/.test(rawTime) || !phone) {
            return { success: false, reason: 'invalid_params', message: 'Parâmetros de agendamento inválidos' };
        }
        return {
            phone,
            apiDate: normalized.apiDate,
            horaInicio: rawTime.length === 5 ? `${rawTime}:00` : rawTime,
            employeeId,
            serviceIds,
            serviceId
        };
    }

    async hasTrackedAppointment(appointmentData) {
        if (!this.branchId) return false;
        const details = this._normalizeBookingMutation(appointmentData);
        return !details.reason && Boolean(await mutationStore.find(this._bookingMutationKey(details)));
    }

    async _reconcileBooking({ phone, apiDate, horaInicio, employeeId, serviceId, serviceIds }) {
        const appointments = await this.listarMinhasCitas(phone, { strict: true });
        const matching = appointments.filter((cita) =>
            cita.data === apiDate && cita.horario === horaInicio.slice(0, 5)
            && Number(cita.profesional_id) === employeeId && Number(cita.servicio_id) === serviceId
            && !cita.incomplete && JSON.stringify(cita.servicios_ids || [serviceId]) === JSON.stringify(serviceIds)
            && this._parsePositiveInt(cita.id_agendamento)
        );
        if (matching.length !== 1) return null;
        const cita = matching[0];
        if (serviceIds.length > 1) {
            if (!cita.cita_ids) return null;
            const plan = this._servicePlan(serviceIds, await this.listarServicios());
            if (this._parseTimeToMinutes(cita.hora_fin) !== this._parseTimeToMinutes(horaInicio) + plan.totalDurationMinutes) {
                return null;
            }
        }
        return {
            success: true, id_agendamento: cita.id_agendamento, numero_cita: cita.numero_cita, hora_fin: cita.hora_fin,
            ...(cita.cita_ids ? { cita_ids: cita.cita_ids } : {})
        };
    }

    async addAppointment(appointmentData, options = {}) {
        if (!this.branchId) await this.init();
        if (!this.branchId) return { success: false, reason: 'unconfigured' };

        const details = this._normalizeBookingMutation(appointmentData);
        if (details.reason) return details;
        // Duas conversas podem confirmar o mesmo profissional durante a gravação de um combo.
        const queueKey = JSON.stringify([...this._mutationScope(), details.apiDate, details.employeeId]);
        const previous = this._bookingQueues.get(queueKey);
        const pending = Promise.resolve(previous).then(() =>
            this._addAppointment(appointmentData, details, options, Boolean(previous)));
        this._bookingQueues.set(queueKey, pending);
        try {
            return await pending;
        } finally {
            if (this._bookingQueues.get(queueKey) === pending) this._bookingQueues.delete(queueKey);
        }
    }

    async _addAppointment(appointmentData, details, { operationId, allowRebook = true }, waited) {
        const key = this._bookingMutationKey(details);
        try {
            const scopedOperation = this._scopedOperation('create', operationId);
            const existingKey = await mutationStore.getOperationKey('create', scopedOperation);
            if (existingKey && existingKey !== key) return MUTATION_REVIEW;
            const prior = await mutationStore.find(key);
            if (prior?.status === 'done' && (!scopedOperation || prior.operation_id !== scopedOperation)) {
                const activeBooking = await this._reconcileBooking(details);
                if (activeBooking && Number(activeBooking.id_agendamento) === Number(prior.result.id_agendamento)) {
                    return { ...prior.result, replayed: true };
                }
                if (!allowRebook || activeBooking) return MUTATION_REVIEW;
                for (const id of prior.result.cita_ids || [prior.result.id_agendamento]) {
                    if (!await this._isAppointmentCancelled(details.phone, id, details.apiDate)) return MUTATION_REVIEW;
                }
                const slots = await this.getAvailableSlots(details.apiDate, details.employeeId, details.serviceId, {
                    requireVerified: true, includeAllStarts: true, servicioIds: appointmentData.ServicioIds
                });
                if (!slots.includes(details.horaInicio.slice(0, 5))) return { success: false, reason: 'booking_conflict' };
                await mutationStore.clear(key, prior.claim_token);
            }
            const result = await this._executeMutation({
                key,
                kind: 'create',
                operationId,
                details: {},
                send: async () => {
                    if (waited && details.serviceIds.length === 1) {
                        const slots = await this.getAvailableSlots(details.apiDate, details.employeeId, details.serviceId, {
                            requireVerified: true, includeAllStarts: true, servicioIds: details.serviceIds
                        });
                        if (!slots.includes(details.horaInicio.slice(0, 5))) return { success: false, reason: 'booking_conflict' };
                    }
                    return this._createAppointment(appointmentData, details);
                },
                reconcile: () => this._reconcileBooking(details)
            });
            const appointmentId = this._parsePositiveInt(result.id_agendamento);
            if (result.success && !result.replayed && appointmentId) {
                await sessionService.recordBookingChoice({
                    scope: this.getBookingHistoryScope(),
                    appointmentId,
                    phone: details.phone,
                    professionalId: details.employeeId,
                    serviceIds: [...details.serviceIds].sort((a, b) => a - b),
                    appointmentAt: `${details.apiDate}T${details.horaInicio.slice(0, 5)}`
                });
            }
            return result;
        } catch (error) {
            console.error('[ApiService] Falha ao verificar agendamento:', error.message);
            return MUTATION_REVIEW;
        }
    }

    async _createAppointment(appointmentData, details) {
        const { apiDate, employeeId, serviceId, serviceIds, horaInicio } = details;
        if (serviceIds.length === 1) return this._postAppointment(appointmentData, details);

        // A API v1 calcula o fim por servicio_id. Reserve uma parte por serviço,
        // sem arredondar o início da próxima para a grade de sugestões.
        let plan;
        try {
            plan = this._servicePlan(serviceIds, await this.listarServicios(1, true));
            const slots = await this.getAvailableSlots(apiDate, employeeId, serviceId, {
                requireVerified: true, includeAllStarts: true, servicioIds: serviceIds
            });
            if (!slots.includes(horaInicio.slice(0, 5))) return { success: false, reason: 'booking_conflict' };
        } catch {
            return { success: false, reason: 'error', message: 'Não foi possível verificar a duração e a agenda.' };
        }
        const prefix = groupPrefix(plan.parts.length);
        let start = this._parseTimeToMinutes(horaInicio);
        const created = [];
        for (const [index, part] of plan.parts.entries()) {
            const end = start + part.duration;
            const result = await this._postAppointment(appointmentData, {
                ...details, serviceId: part.id, horaInicio: `${this._formatMinutesToHHMM(start)}:00`
            }, prefix(index));
            // Se a resposta se perdeu, a próxima tentativa só pode reconciliar o grupo completo.
            if (result.reason === 'needs_review') return result;
            const data = result.data;
            if (result.success && (created.some((saved) => Number(saved.id_agendamento) === Number(result.id_agendamento))
                || (data.fecha && data.fecha !== apiDate)
                || (data.profesional?.id && Number(data.profesional.id) !== employeeId)
                || (data.servicio?.id && Number(data.servicio.id) !== part.id))) return MUTATION_REVIEW;
            if (result.success) created.push(result);
            if (!result.success || this._parseTimeToMinutes(data.hora_inicio) !== start
                || this._parseTimeToMinutes(data.hora_fin) !== end) {
                // Compensar apenas IDs confirmados pelos POSTs desta tentativa.
                for (const saved of created.reverse()) {
                    const rollback = await this._cancelAppointment(Number(saved.id_agendamento), 'Reserva de serviços incompleta');
                    if (!rollback.success) return MUTATION_REVIEW;
                }
                return result.success ? { success: false, reason: 'booking_conflict' } : result;
            }
            start = end;
        }
        return {
            success: true,
            id_agendamento: created[0].id_agendamento,
            numero_cita: created[0].numero_cita,
            cita_ids: created.map((part) => part.id_agendamento),
            hora_fin: created.at(-1).data.hora_fin
        };
    }

    async _postAppointment(appointmentData, { apiDate, phone, horaInicio, employeeId, serviceId }, prefix = PREFIX) {
        if (!isFutureStart(apiDate, horaInicio)) return { success: false, reason: 'booking_conflict' };
        const startedAt = Date.now();
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.TIMEOUT_MS);
        try {
            const cleanName = String(appointmentData.Cliente_Nome || '').replace(/[\r\n\t]+/g, ' ').trim();
            const nameParts = cleanName.split(/\s+/).filter(Boolean);
            const nombres = nameParts[0] || 'Cliente';
            const apellidos = nameParts.slice(1).join(' ') || 'Cliente';

            const nowStr = format(new Date(), 'dd/MM/yyyy HH:mm');
            const obsClean = String(appointmentData.Observaciones || '').replace(/[\r\n\t]+/g, ' ').slice(0, 250).trim();
            const obsExtra = obsClean ? ` | ${obsClean}` : '';

            // IMPORTANTE: Nunca enviar campos opcionais com null (causa HTTP 500 no Django do Urutau)
            const payloadData = {
                cliente: {
                    nombres,
                    apellidos,
                    telefono: phone
                },
                profesional_id: employeeId,
                servicio_id: serviceId,
                fecha: apiDate,
                hora_inicio: horaInicio,
                observaciones: `${prefix} | Tel: ${phone} | Em: ${nowStr}${obsExtra}`
            };

            const response = await fetch(`${this._getBaseUrl()}/agenda/reserva`, {
                method: 'POST',
                headers: this._getHeaders(),
                body: JSON.stringify(payloadData),
                signal: controller.signal
            });

            const responseText = await response.text();
            let jsonData = {};
            try {
                jsonData = responseText ? JSON.parse(responseText) : {};
            } catch {
                jsonData = {};
            }

            const error = jsonData?.error;
            const errorCode = typeof error === 'string' ? error : error?.code;
            if ([400, 409, 422].includes(response.status) && errorCode === 'SLOT_ALREADY_BOOKED') {
                return {
                    success: false,
                    reason: 'taken',
                    message: jsonData.error?.message || jsonData.message || 'Horario ya ocupado'
                };
            }

            if (response.status === 409) {
                const professionalUnavailable = errorCode === 'PROFESIONAL_NOT_AVAILABLE';
                return {
                    success: false,
                    reason: professionalUnavailable ? 'professional_unavailable' : 'booking_conflict',
                    message: /^[A-Z][A-Z0-9_]{0,79}$/.test(errorCode || '') ? errorCode : 'HTTP 409'
                };
            }

            if (!response.ok) {
                console.error(`❌ ERRO HTTP ${response.status} ao salvar agendamento:`, responseText.slice(0, 300));
                const { traceId } = await errorLogService.record({
                    category: 'BOOKING',
                    phone,
                    action: 'POST /agenda/reserva',
                    httpStatus: response.status,
                    durationMs: Date.now() - startedAt,
                    message: responseText.slice(0, 300),
                    details: { apiDate, horaInicio, employeeId, serviceId }
                });
                if (response.status >= 500) {
                    telegramAlert.send('ERRO AGENDAMENTO', `HTTP ${response.status}: ${responseText.slice(0, 200)}`, { traceId });
                }
                return {
                    success: false,
                    reason: [400, 401, 403, 404, 422, 429].includes(response.status) ? 'error' : 'needs_review',
                    message: jsonData.error?.message || `Erro HTTP ${response.status}`
                };
            }

            if (jsonData.success && this._parsePositiveInt(jsonData.data?.cita_id)) {
                return {
                    success: true,
                    id_agendamento: jsonData.data?.cita_id || jsonData.data?.numero_cita,
                    numero_cita: jsonData.data?.numero_cita,
                    hora_fin: jsonData.data.hora_fin,
                    data: jsonData.data
                };
            }

            return { ...MUTATION_REVIEW, message: jsonData.error?.message || 'Resposta de agendamento inconclusiva' };
        } catch (error) {
            console.error('[ApiService] Erro em addAppointment:', error.message);
            telegramAlert.send('ERRO AGENDAMENTO', `Falha ao salvar: ${error.message}`);
            return { ...MUTATION_REVIEW, message: error.message };
        } finally {
            clearTimeout(timeoutId);
        }
    }

    async listarMinhasCitas(phone, { strict = false } = {}) {
        if (!this.branchId) await this.init();
        if (!this.branchId) {
            if (strict) throw new Error('API_UNCONFIGURED');
            return [];
        }
        try {
            const normPhone = formatUrutauPhone(phone);
            const params = new URLSearchParams({
                telefono: normPhone,
                estado: 'activas'
            });

            const jsonData = await this._fetchWithTimeout(
                `${this._getBaseUrl()}/agenda/reservas?${params}`,
                { allowNotFound: true }
            );

            if (jsonData.success === true && Array.isArray(jsonData.data?.citas)) {
                const allAppointments = [];
                const active = jsonData.data.citas.filter((cita) => cita.estado !== 'cancelada');
                let catalog;
                for (const cita of groupAppointments(active)) {
                    let legacy;
                    if (!cita.cita_ids && cita.observaciones?.startsWith(`${PREFIX} | Tel: `) && cita.observaciones.includes(' + ')) {
                        catalog ??= await this.listarServicios();
                        const ids = this._historicalServiceIds(Number(cita.servicio?.id), cita.observaciones, catalog);
                        if (ids.length > 1) legacy = ids;
                    }
                    allAppointments.push({
                        data: cita.fecha,
                        horario: cita.hora_inicio.substring(0, 5),
                        hora_fin: cita.hora_fin,
                        ...(cita.cita_ids ? {
                            cita_ids: cita.cita_ids, servicios_ids: cita.servicios_ids, incomplete: cita.incomplete
                        } : {}),
                        ...(legacy ? { servicios_ids: legacy } : {}),
                        cliente_nome: `${jsonData.data.cliente?.nombres || ''} ${jsonData.data.cliente?.apellidos || ''}`.trim(),
                        funcionario_nome: formatProfessionalName(cita.profesional) || 'N/A',
                        profesional_id: cita.profesional?.id || null,
                        servicio_nome: legacy ? legacy.map((id) => catalog.find((s) => Number(s.id) === id).nombre).join(' + ')
                            : cita.servicio?.nombre || null,
                        servicio_id: cita.servicio?.id || null,
                        status: cita.estado,
                        id_agendamento: cita.cita_id,
                        numero_cita: cita.numero_cita,
                        cancelable: cita.cancelable
                    });
                }
                return allAppointments;
            }
            if (strict) throw new Error('Resposta de reservas inconclusiva');
            return [];
        } catch (error) {
            if (error.status === 404) {
                return [];
            }
            console.error('[ApiService] Erro ao listar citas:', error.message);
            throw new Error('API_ERROR');
        }
    }

    async getCustomerBookingHistory(phone, services) {
        const scope = this.getBookingHistoryScope();
        const normalizedPhone = formatUrutauPhone(phone);
        if (!scope || !/^\+\d+$/.test(normalizedPhone || '') || !services?.length) return null;
        const key = JSON.stringify([scope, normalizedPhone]);
        const cached = this._bookingHistoryCache.get(key);
        if (cached && Date.now() < cached.expiresAt) return cached.request;
        this._bookingHistoryCache.delete(key);

        const request = this._fetchCustomerBookingHistory(scope, normalizedPhone, services).catch((error) => {
            if (error.status === 404) return null;
            this._bookingHistoryCache.delete(key);
            console.warn('[ApiService] Falha ao consultar histórico de reservas:', error.status || error.name);
            return null;
        });
        this._bookingHistoryCache.set(key, { request, expiresAt: Date.now() + BOOKING_HISTORY_CACHE_MS });
        if (this._bookingHistoryCache.size > BOOKING_HISTORY_CACHE_SIZE) {
            this._bookingHistoryCache.delete(this._bookingHistoryCache.keys().next().value);
        }
        return request;
    }

    async _fetchCustomerBookingHistory(scope, phone, services) {
        const today = getAsuncionDateTimeParts().dateStr;
        const end = new Date(`${today}T00:00:00Z`);
        end.setUTCDate(end.getUTCDate() - 1);
        const start = new Date(end);
        start.setUTCDate(start.getUTCDate() - BOOKING_HISTORY_LOOKBACK_DAYS + 1);
        const fecha_desde = start.toISOString().slice(0, 10);
        const fecha_hasta = end.toISOString().slice(0, 10);
        const params = new URLSearchParams({ telefono: phone, fecha_desde, fecha_hasta });
        const response = await this._fetchWithTimeout(`${this._getBaseUrl()}/agenda/reservas?${params}`);
        if (!response?.success || !Array.isArray(response.data?.citas)) throw new Error('Resposta de histórico inconclusiva');
        const customer = response.data.cliente;
        if (customer?.telefono && formatUrutauPhone(customer.telefono) !== phone) return null;

        const knownServiceIds = new Set(services.map((service) => Number(service.id)));
        const bookings = [];
        for (const appointment of groupAppointments(response.data.citas)) {
            if (appointment.incomplete) continue;
            const { fecha, hora_inicio, estado, observaciones } = appointment;
            if (!['realizada', 'confirmada', 'pendiente'].includes(estado) || fecha < fecha_desde || fecha > fecha_hasta) continue;
            const date = this._normalizeDateToApi(fecha);
            const time = String(hora_inicio || '').slice(0, 5);
            const appointmentId = this._parsePositiveInt(appointment.cita_id);
            const professionalId = this._parsePositiveInt(appointment.profesional?.id);
            const primaryServiceId = this._parsePositiveInt(appointment.servicio?.id);
            if (!date || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)
                || !appointmentId || !professionalId || !knownServiceIds.has(primaryServiceId)) continue;

            const appointmentAt = `${date.apiDate}T${time}`;
            bookings.push({
                scope, phone, appointmentId, professionalId, appointmentAt,
                serviceIds: appointment.servicios_ids?.slice().sort((a, b) => a - b)
                    || this._historicalServiceIds(primaryServiceId, observaciones, services),
                bookedAt: Date.parse(`${appointmentAt}:00Z`)
            });
        }
        bookings.sort((a, b) => b.bookedAt - a.bookedAt || b.appointmentId - a.appointmentId);
        return {
            name: [customer?.nombres, customer?.apellidos].filter((value) => typeof value === 'string').join(' ').trim(),
            bookings: bookings.slice(0, 5)
        };
    }

    _historicalServiceIds(primaryServiceId, observations, services) {
        if (typeof observations !== 'string' || !observations.startsWith('Agendado via Bot IA WhatsApp | Tel: ')) {
            return [primaryServiceId];
        }
        const match = observations.match(/ \| Servi(?:ços|cios): ([^|]+)$/i);
        if (!match) return [primaryServiceId];
        const ids = match[1].split(' + ').map((name) => {
            const key = canonicalServiceKey(name);
            const matching = services.filter((service) => canonicalServiceKey(service.nombre) === key);
            return matching.length === 1 ? Number(matching[0].id) : null;
        });
        if (!ids.includes(primaryServiceId) || ids.some((id) => !this._parsePositiveInt(id))) return [primaryServiceId];
        return [...new Set(ids)].sort((a, b) => a - b);
    }

    async getReporteDiario(fecha, { professionalId, requireVerified = false } = {}) {
        if (!this.branchId) await this.init();
        if (!this.branchId) {
            if (requireVerified) throw new Error('Agenda indisponível');
            return [];
        }
        const allCitas = [];
        let page = 1;
        const maxPages = 10;

        try {
            while (page <= maxPages) {
                const params = new URLSearchParams({
                    fecha,
                    page: String(page),
                    page_size: '50'
                });
                if (professionalId) params.set('profesional_id', String(professionalId));
                const jsonData = await this._fetchWithTimeout(
                    `${this._getBaseUrl()}/agenda/reporte-diario?${params}`
                );
                if (!jsonData?.success || !Array.isArray(jsonData.data?.citas)
                    || (requireVerified && jsonData.data.fecha && jsonData.data.fecha !== fecha)) {
                    if (requireVerified) throw new Error('Resposta do relatório diário inconclusiva');
                    break;
                }
                const reportDate = jsonData.data.fecha || fecha;
                for (const cita of jsonData.data.citas) {
                    allCitas.push({ ...cita, fecha: cita.fecha || reportDate });
                }
                if (!jsonData.pagination?.has_next) {
                    break;
                }
                page++;
            }
            if (requireVerified && page > maxPages) throw new Error('Relatório diário incompleto');
            return allCitas;
        } catch (error) {
            if (requireVerified) throw error;
            console.error('[ApiService] Erro ao buscar reporte diario:', error.message);
            return allCitas;
        }
    }

    async cancelarCitaPorId(citaId, motivo = 'Cancelado pelo cliente via WhatsApp Bot') {
        const safeId = this._parsePositiveInt(citaId);
        if (!safeId) return false;
        if (!this.branchId) await this.init();
        if (!this.branchId) return false;
        const result = await this._cancelAppointment(safeId, motivo);
        return result.success;
    }

    async _cancelAppointment(safeId, motivo) {
        try {
            const response = await this._fetchWithTimeout(
                `${this._getBaseUrl()}/agenda/reserva/${safeId}`,
                {
                    method: 'DELETE',
                    body: JSON.stringify({ motivo: String(motivo || '').slice(0, 200) })
                }
            );
            if (response?.success === true) {
                await sessionService.forgetBookingChoice(this.getBookingHistoryScope(), safeId);
                return { success: true };
            }
            if (['APPOINTMENT_NOT_FOUND', 'APPOINTMENT_NOT_CANCELABLE', 'CITA_NO_CANCELABLE'].includes(response?.error?.code)) {
                return { success: false, reason: 'cancel_failed' };
            }
            return MUTATION_REVIEW;
        } catch (error) {
            console.error('[ApiService] Erro ao cancelar cita por ID:', error.message);
            await errorLogService.record({
                category: 'CANCEL',
                action: `DELETE /agenda/reserva/${safeId}`,
                httpStatus: Number.isInteger(error.status) ? error.status : null,
                message: error.message
            });
            if ([400, 401, 403, 404, 409, 422, 429].includes(error.status)) {
                return { success: false, reason: 'cancel_failed' };
            }
            return MUTATION_REVIEW;
        }
    }

    async _isAppointmentCancelled(phone, citaId, fecha) {
        const safeId = this._parsePositiveInt(citaId);
        if (!safeId || !this._normalizeDateToApi(fecha)) return false;
        for (let page = 1; page <= 10; page++) {
            const params = new URLSearchParams({ fecha, estado: 'cancelada', page: String(page), page_size: '50' });
            const response = await this._fetchWithTimeout(`${this._getBaseUrl()}/agenda/reporte-diario?${params}`);
            if (!response?.success || !Array.isArray(response.data?.citas)) return false;
            const match = response.data.citas.find((cita) =>
                Number(cita.cita_id) === safeId && cita.estado === 'cancelada'
                && formatUrutauPhone(cita.cliente?.telefono) === phone
            );
            if (match) {
                await sessionService.forgetBookingChoice(this.getBookingHistoryScope(), safeId);
                return true;
            }
            if (!response.pagination?.has_next) return false;
        }
        return false;
    }

    _findAppointmentByIdentifier(citas, rawId) {
        const rawStr = String(rawId ?? '').trim();
        if (!rawStr) return null;
        const numId = this._parsePositiveInt(rawId);
        const rawDigits = rawStr.replace(/\D/g, '');
        return (citas || []).find((c) => {
            if (numId && Number(c.id_agendamento) === numId) return true;
            if (!c.numero_cita) return false;
            if (String(c.numero_cita).trim().toUpperCase() === rawStr.toUpperCase()) return true;
            const codeDigits = String(c.numero_cita).replace(/\D/g, '');
            return Boolean(rawDigits && codeDigits && codeDigits === rawDigits);
        }) || null;
    }

    async cancelarCitaPorIdForPhone(phone, citaId, motivo = 'Cancelado pelo cliente via WhatsApp Bot', { operationId } = {}) {
        const rawStr = String(citaId ?? '').trim();
        const rawDigits = rawStr.replace(/\D/g, '');
        if (!/^(?:CITA-\d{4}-)?\d+$/i.test(rawStr) || !rawDigits || Number(rawDigits) <= 0) {
            return { success: false, reason: 'invalid_id' };
        }
        if (!this.branchId) await this.init();
        if (!this.branchId) return { success: false, reason: 'unconfigured' };
        const normalizedPhone = formatUrutauPhone(phone);
        if (!normalizedPhone) return { success: false, reason: 'invalid_phone' };

        const directId = this._parsePositiveInt(citaId);
        const buildReconcile = (targetId) => async ({ fecha, ids = [targetId] }) => {
            for (const id of ids) {
                if (!await this._isAppointmentCancelled(normalizedPhone, id, fecha)) return null;
            }
            return { success: true, fecha, cita_id: targetId };
        };
        if (directId) {
            const directKey = this._cancellationMutationKey(normalizedPhone, directId);
            const existingDirectKey = await mutationStore.getOperationKey('cancel', this._scopedOperation('cancel', operationId));
            if (existingDirectKey && existingDirectKey !== directKey) return MUTATION_REVIEW;
            const directPrior = await mutationStore.find(directKey);
            if (directPrior) return this._resolveBlockedMutation(directKey, directPrior, buildReconcile(directId));
        }

        const minhasCitas = await this.listarMinhasCitas(normalizedPhone);
        const owned = this._findAppointmentByIdentifier(minhasCitas, citaId);
        if (!owned) {
            return { success: false, reason: 'forbidden_or_not_found' };
        }
        if (owned.cancelable === false) {
            return { success: false, reason: 'not_cancelable' };
        }

        const safeId = Number(owned.id_agendamento);
        const key = this._cancellationMutationKey(normalizedPhone, safeId);
        const existingKey = await mutationStore.getOperationKey('cancel', this._scopedOperation('cancel', operationId));
        if (existingKey && existingKey !== key) return MUTATION_REVIEW;
        const reconcile = buildReconcile(safeId);
        const prior = await mutationStore.find(key);
        if (prior) return this._resolveBlockedMutation(key, prior, reconcile);

        const ids = owned.cita_ids || [safeId];
        return this._executeMutation({
            key,
            kind: 'cancel',
            operationId,
            details: { fecha: owned.data, ids },
            send: async () => {
                // O ID principal só é liberado depois de todas as demais partes.
                for (const id of [...ids].reverse()) {
                    const result = await this._cancelAppointment(id, motivo);
                    if (!result.success) return id === ids.at(-1) ? result : MUTATION_REVIEW;
                }
                // Um DELETE aceito não basta se ainda houver partes ativas no Urutau.
                const active = await this.listarMinhasCitas(normalizedPhone, { strict: true });
                const cancelledIds = new Set(ids.map(Number));
                if (active.some((c) => (c.cita_ids || [c.id_agendamento]).some((id) => cancelledIds.has(Number(id))))) {
                    return { ...MUTATION_REVIEW, message: 'Urutau aceitou o cancelamento, mas a reserva ainda consta ativa.' };
                }
                return { success: true, fecha: owned.data, cita_id: safeId };
            },
            reconcile
        });
    }

    async cancelarCita(phone, dateStr, timeStr) {
        try {
            const minhasCitas = await this.listarMinhasCitas(phone);
            const citaParaCancelar = minhasCitas.find(
                (c) => c.data === dateStr && c.horario === timeStr
            );

            if (!citaParaCancelar || !citaParaCancelar.id_agendamento) {
                console.error('[ApiService] Cita não encontrada para cancelar:', dateStr, timeStr);
                return false;
            }

            if (citaParaCancelar.cancelable === false) {
                console.warn('[ApiService] Cita não é cancelável:', citaParaCancelar.id_agendamento);
                return false;
            }

            const result = await this.cancelarCitaPorIdForPhone(
                phone,
                citaParaCancelar.id_agendamento,
                'Cancelado pelo cliente via WhatsApp Bot'
            );
            return result.success;
        } catch (error) {
            console.error('[ApiService] Erro ao cancelar cita:', error.message);
            return false;
        }
    }

    async reagendarCita({
        phone,
        citaIdAntiga,
        nuevaFecha,
        nuevoHorario,
        employeeId,
        servicioId,
        servicioIds,
        clienteNome,
        observaciones
    }, { operationId } = {}) {
        const safeOldId = this._parsePositiveInt(citaIdAntiga);
        if (!safeOldId) {
            return { success: false, stage: 'ownership', reason: 'invalid_id' };
        }

        if (!this.branchId) await this.init();
        if (!this.branchId) return { success: false, reason: 'unconfigured' };
        const normalizedPhone = formatUrutauPhone(phone);
        if (!normalizedPhone) return { success: false, reason: 'invalid_phone' };

        const newAppointment = {
            Data: nuevaFecha,
            Horario: nuevoHorario,
            Cliente_Telefone: normalizedPhone,
            Cliente_Nome: clienteNome || 'Cliente',
            EmployeeId: employeeId,
            ServicioId: servicioId,
            ServicioIds: servicioIds,
            Observaciones: observaciones || `Reagendamento da cita #${safeOldId}`
        };
        const bookingDetails = this._normalizeBookingMutation(newAppointment);
        if (bookingDetails.reason) return bookingDetails;
        const key = mutationStore.fingerprint([...this._mutationScope(), 'reschedule', normalizedPhone, safeOldId]);
        const scopedOperation = this._scopedOperation('reschedule', operationId);
        let token;
        let knownPartial;
        try {
            const existingKey = await mutationStore.getOperationKey('reschedule', scopedOperation);
            if (existingKey && existingKey !== key) return MUTATION_REVIEW;
            const prior = await mutationStore.find(key);
            if (prior) {
                if (!servicioIds && prior.details.serviceIds) {
                    newAppointment.ServicioIds = prior.details.serviceIds;
                    bookingDetails.serviceIds = this._serviceIds(bookingDetails.serviceId, newAppointment.ServicioIds);
                }
                if (prior.details.destination !== this._bookingMutationKey(bookingDetails)) return MUTATION_REVIEW;
                if (prior.status === 'done') {
                    if (scopedOperation && prior.operation_id === scopedOperation) {
                        return { ...prior.result, replayed: true };
                    }
                    const current = await this._reconcileBooking(bookingDetails);
                    if (current && Number(current.id_agendamento) === Number(prior.result.id_agendamento)) {
                        return { ...prior.result, replayed: true };
                    }
                    return MUTATION_REVIEW;
                }
                if (prior.status === 'review') {
                    // Reclaim the orchestration only. Each request to the ERP has its own ledger.
                    token = await mutationStore.reclaim(key, prior.claim_token, 'review');
                } else if (Date.now() - prior.updated_at > this.TIMEOUT_MS * 8) {
                    token = await mutationStore.reclaim(key, prior.claim_token, 'pending');
                }
                if (!token) return MUTATION_REVIEW;
                knownPartial = prior.result?.partial ? prior.result : null;
                if (knownPartial) {
                    const current = await this._reconcileBooking(bookingDetails);
                    if (!current || Number(current.id_agendamento) !== Number(knownPartial.id_agendamento)) {
                        await mutationStore.finish(key, token, 'review', knownPartial);
                        return MUTATION_REVIEW;
                    }
                }
                return await this._completeReschedule({
                    normalizedPhone, safeOldId, newAppointment, operationId, key, token,
                    oldDate: prior.details.oldDate, knownPartial
                });
            }

            const minhasCitas = await this.listarMinhasCitas(normalizedPhone);
            const ownedOld = minhasCitas.find((c) => Number(c.id_agendamento) === safeOldId);
            if (!ownedOld) return { success: false, stage: 'ownership', reason: 'forbidden_or_not_found' };
            if (ownedOld.cancelable === false) return { success: false, stage: 'ownership', reason: 'not_cancelable' };
            if (ownedOld.data === bookingDetails.apiDate && ownedOld.horario === bookingDetails.horaInicio.slice(0, 5)
                && (!ownedOld.profesional_id || Number(ownedOld.profesional_id) === bookingDetails.employeeId)) {
                return { success: false, stage: 'ownership', reason: 'same_appointment' };
            }
            newAppointment.Cliente_Nome = clienteNome || ownedOld.cliente_nome || 'Cliente';
            if (!servicioIds && ownedOld.servicios_ids?.length > 1) {
                newAppointment.ServicioIds = ownedOld.servicios_ids;
                bookingDetails.serviceIds = this._serviceIds(bookingDetails.serviceId, newAppointment.ServicioIds);
                if (!bookingDetails.serviceIds) return MUTATION_REVIEW;
            }

            token = await mutationStore.claim({
                key,
                kind: 'reschedule',
                operationId: scopedOperation,
                details: {
                    destination: this._bookingMutationKey(bookingDetails),
                    serviceIds: bookingDetails.serviceIds, oldDate: ownedOld.data
                }
            });
            if (!token) return MUTATION_REVIEW;
            return await this._completeReschedule({
                normalizedPhone, safeOldId, newAppointment, operationId, key, token, oldDate: ownedOld.data
            });
        } catch (error) {
            console.error('[ApiService] Resultado do reagendamento Urutau incerto:', error.message);
            if (token) await mutationStore.finish(key, token, 'review', knownPartial).catch(() => { });
            return MUTATION_REVIEW;
        }
    }

    async _completeReschedule({ normalizedPhone, safeOldId, newAppointment, operationId, key, token, oldDate, knownPartial }) {
        const created = knownPartial
            ? { success: true, id_agendamento: knownPartial.id_agendamento }
            : await this.addAppointment(newAppointment, { operationId, allowRebook: false });
        if (!created.success) {
            if (created.reason === 'needs_review') {
                await mutationStore.finish(key, token, 'review');
            } else {
                await mutationStore.clear(key, token);
            }
            return { success: false, stage: 'create_new', ...created };
        }

        if (Number(created.id_agendamento) === safeOldId) {
            await mutationStore.clear(key, token);
            return { success: false, reason: 'same_appointment', stage: 'create_new' };
        }
        let cancelled;
        try {
            cancelled = await this.cancelarCitaPorIdForPhone(
                normalizedPhone,
                safeOldId,
                `Reagendado para ${newAppointment.Data} ${newAppointment.Horario} (nova cita #${created.id_agendamento})`,
                { operationId }
            );
            if (cancelled.reason === 'forbidden_or_not_found'
                && await this._isAppointmentCancelled(normalizedPhone, safeOldId, oldDate)) {
                cancelled = { success: true };
            }
        } catch (error) {
            console.error('[ApiService] Falha ao cancelar cita antiga no reagendamento:', error.message);
            cancelled = MUTATION_REVIEW;
        }
        if (!cancelled.success) {
            const result = {
                success: false,
                partial: true,
                stage: 'cancel_old',
                reason: 'old_not_cancelled',
                cancellation_reason: cancelled.reason,
                id_agendamento: created.id_agendamento,
                old_cancelled: false,
                old_fecha: oldDate
            };
            await mutationStore.finish(key, token, 'review', result);
            return result;
        }
        const result = {
            success: true,
            id_agendamento: created.id_agendamento,
            old_cancelled: true,
            old_fecha: oldDate
        };
        await mutationStore.finish(key, token, 'done', result);
        return result;
    }
}

module.exports = new ApiService();
