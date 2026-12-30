const sessionService = require('../services/sessionService');
const whatsapp = require('../services/whatsappService');
const apiService = require('../services/apiService');
const guardrailService = require('../services/guardrailService');
const mediaService = require('../services/mediaService');
const debounceService = require('../services/debounceService');
const aiService = require('../services/aiService');
const reminderService = require('../services/reminderService');
const defaultTelegramAlert = require('../services/telegramAlert');
const errorLogService = require('../services/errorLogService');
const { reportFailure } = require('../services/operationAlert');
const msgs = require('../constants/messages');
const { getCanonicalPhone } = require('../services/phoneUtils');
const { waitlistService } = require('../services/waitlistService');
const directReplyService = require('../services/directReplyService');
const { requestsMove, handleMove } = require('../services/rescheduleFlow');
const { measureTurn, recordDirectReply } = require('../services/aiMetrics');
const { localizeServiceName } = require('../services/serviceLocalization');

function normalizeText(text) {
    if (!text) return '';
    return String(text).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

function isExplicitBookingConfirmation(text) {
    const stripped = String(text || '').replace(/^\[(?:Áudio|Audio) transcrito\]:\s*/i, '');
    const norm = normalizeText(stripped).replace(/[.!?,;:]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!norm) return false;

    // Se houver qualquer palavra de negação, dúvida ou pedido de alteração, não confirma automaticamente
    if (/\b(nao|no|mas|pero|mudar|muda|trocar|troca|alterar|altera|corrigir|corrige|cambiar|cambia|corregir|corrige|outro|outra|otra|diferente|cancelar|cancela|errado|incorrecto)\b/.test(norm)) {
        return false;
    }

    return /^(1|s|si|sim|yes|ok|okay|dale|claro|confirmo|confirmar|correto|correcto|perfeito|perfecto|tudo certo|todo bien|esta bien|esta correcto|pode confirmar|pode salvar|pode agendar|pode marcar|puedes confirmar|puedes agendar|si confirmo|sim confirmo|sim pode confirmar|sim tudo certo|si todo correcto|si esta bien)$/.test(norm);
}

function formatBookingConfirmedReply(lang, booking, res) {
    const svcDisplay = localizeServiceName(booking.servicio_nome, lang);
    const range = res.hora_fin ? `${booking.hora_inicio} – ${res.hora_fin.slice(0, 5)}` : booking.hora_inicio;
    const codeLine = res?.numero_cita
        ? (lang === 'pt' ? `\n• *Código:* ${res.numero_cita}` : `\n• *Código:* ${res.numero_cita}`)
        : '';
    if (lang === 'pt') {
        return `✅ *Agendamento confirmado!*\n\n• *Nome:* ${booking.cliente_nome}\n• *Serviço:* ${svcDisplay}\n• *Profissional:* ${booking.profesional_nome}\n• *Data:* ${booking.fecha}\n• *Horário:* ${range}${codeLine}\n\nTe enviaremos um lembrete 20 minutos antes. Até lá!`;
    }
    return `✅ *¡Cita confirmada!*\n\n• *Nombre:* ${booking.cliente_nome}\n• *Servicio:* ${svcDisplay}\n• *Profesional:* ${booking.profesional_nome}\n• *Fecha:* ${booking.fecha}\n• *Horario:* ${range}${codeLine}\n\nTe enviaremos un recordatorio 20 minutos antes. ¡Te esperamos!`;
}

function formatBookingUnavailableReply(lang, booking, res) {
    if (res?.alternatives) {
        return directReplyService.unavailableTime(lang, booking.fecha, booking.hora_inicio, res.alternatives);
    }
    if (res?.reason === 'taken') {
        return lang === 'pt'
            ? `⚠️ O horário *${booking.hora_inicio}* em *${booking.fecha}* já está reservado. Qual outro horário você prefere?`
            : `⚠️ El horario *${booking.hora_inicio}* del *${booking.fecha}* ya está reservado. ¿Qué otro horario prefieres?`;
    }
    if (res?.reason === 'professional_unavailable') {
        return lang === 'pt'
            ? `⚠️ A agenda de *${booking.profesional_nome}* está indisponível para essa reserva às *${booking.hora_inicio}* em *${booking.fecha}*. Qual outro horário você prefere?`
            : `⚠️ La agenda de *${booking.profesional_nome}* no está disponible para esta cita a las *${booking.hora_inicio}* del *${booking.fecha}*. ¿Qué otro horario prefieres?`;
    }
    if (res?.reason === 'booking_conflict') {
        return lang === 'pt'
            ? `⚠️ Não foi possível reservar o horário das *${booking.hora_inicio}* em *${booking.fecha}*. Você quer consultar outro horário?`
            : `⚠️ No se pudo reservar el horario de las *${booking.hora_inicio}* del *${booking.fecha}*. ¿Quieres consultar otro horario?`;
    }
    return lang === 'pt'
        ? `⚠️ Não foi possível confirmar esse horário (${res?.message || 'dados inválidos'}). Qual ajuste você gostaria de fazer?`
        : `⚠️ No se pudo confirmar ese horario (${res?.message || 'datos inválidos'}). ¿Qué ajuste te gustaría hacer?`;
}

class FlowController {
    async notifyWaitlistForDate(dateStr, servicesOverrides = {}) {
        if (!dateStr) return 0;
        return waitlistService.check({
            date: dateStr,
            api: servicesOverrides.apiService,
            sessions: servicesOverrides.sessionService,
            whatsapp: servicesOverrides.whatsapp
        });
    }

    async _safeSend(wa, to, text) {
        try {
            return await wa.sendText(to, text);
        } catch (err) {
            console.error('[FlowController] Falha ao enviar mensagem WhatsApp:', err.message);
            return null;
        }
    }

    async handleMessage(message, overrides = {}) {
        const sess = overrides.sessionService || sessionService;
        const wa = overrides.whatsapp || whatsapp;
        const api = overrides.apiService || apiService;
        const guard = overrides.guardrailService || guardrailService;
        const media = overrides.mediaService || mediaService;
        const debounce = overrides.debounceService || debounceService;
        const ai = overrides.aiService || aiService;
        const rem = overrides.reminderService || reminderService;
        const telegram = overrides.telegramAlert || defaultTelegramAlert;
        let reported = false;
        const tg = { send: (...args) => {
            reported = true;
            return telegram.send(...args);
        } };

        if (!message || message.isGroupMsg || message.from === 'status@broadcast') return null;

        const from = message.from;
        const phone = getCanonicalPhone(message);
        if (!from || !phone) return null;

        const reliableDelivery = message.reliableDelivery === true;
        const operationId = reliableDelivery ? message.operationId : undefined;
        const sessionOptions = { strict: reliableDelivery };
        let buffered = false;
        const awaitPreviousReplies = async () => {
            if (await message.onBeforeImmediate?.() === false) {
                const error = new Error('Mensagens anteriores aguardando nova tentativa');
                error.code = 'WAIT_FOR_PREVIOUS_MESSAGES';
                throw error;
            }
        };
        const sendReply = async (text) => {
            if (!buffered) await awaitPreviousReplies();
            if (!reported) {
                const failure = ['API_ERROR', 'CANCEL_ERROR', 'FATAL_ERROR', 'APPOINTMENT_REVIEW',
                    'AUDIO_TRANSCRIPTION_FAILED', 'IMAGE_FAILED', 'CONFIRMATION_RETRY']
                    .find((key) => ['pt', 'es'].some((language) => text === msgs.getLocalized(language, key)));
                if (failure) await reportFailure('ERRO NO ATENDIMENTO', {
                    phone, action: 'resposta_ao_cliente', reason: failure,
                    detail: 'O bot preparou uma resposta de erro. Verifique o atendimento.'
                }, tg);
            }
            const sent = await this._safeSend(wa, from, text);
            if (!sent || sent.sent === false || sent.success === false) {
                if (!reliableDelivery) {
                    await reportFailure('ERRO DE ENTREGA WHATSAPP', {
                        phone, action: 'enviar_resposta', reason: 'delivery_uncertain',
                        detail: 'Entrega sem confirmação. Confira o WhatsApp antes de reenviar.'
                    }, tg);
                    return;
                }
                const error = new Error('Envio ao WhatsApp sem confirmação');
                error.code = 'WHATSAPP_DELIVERY_UNCERTAIN';
                throw error;
            }
        };
        let storedLang = 'es';

        try {
            // Handoff humano quando atendente responde direto pelo WhatsApp da loja
            if (message.isHumanAttendantReply) {
                const cmd = normalizeText(message.body);
                if (cmd === '#bot' || cmd === '/bot') {
                    await guard.releaseHumanTakeover(phone, sess);
                } else {
                    await guard.activateHumanTakeover(phone, sess);
                }
                return { status: 'human_takeover_handled' };
            }

            const customer = await sess.getCustomer(phone);
            storedLang = customer?.preferred_lang || 'es';

            // Camada 1: Guardrail determinístico (0 tokens)
            const gate = await guard.checkIncoming(
                phone,
                {
                    body: message.mediaType === 'audio' ? '' : message.body,
                    mediaType: message.mediaType,
                    mediaInfo: message.mediaInfo,
                    lang: storedLang,
                    operationId
                },
                sess
            );

            if (!gate.allowed) {
                if (!gate.silent && gate.reply) {
                    await sendReply(gate.reply);
                }
                return { status: 'blocked_or_filtered', reason: gate.reason, reply: gate.reply || null };
            }

            let detectedLang = gate.lang;
            let langConfident = gate.langConfident;
            if (langConfident) {
                await sess.upsertCustomer(phone, { preferred_lang: detectedLang });
            }

            // Atalho para resposta de lembrete (chave canônica: phone)
            let session = await sess.getSession(phone, sessionOptions);
            const bodyNorm = normalizeText(message.body);
            const confirmsReminder = ['1', 'si', 's', 'sim', 'yes', 'confirmar', 'confirmo'].includes(bodyNorm);
            const cancelsReminder = ['2', 'no', 'nao', 'n', 'cancelar'].includes(bodyNorm);
            if (message.onBeforeImmediate && session.step === 'AWAITING_REMINDER_REPLY'
                && !message.mediaType && (confirmsReminder || cancelsReminder)) {
                await awaitPreviousReplies();
                session = await sess.getSession(phone, sessionOptions);
            }
            if (session.step === 'AWAITING_REMINDER_REPLY' && !message.mediaType) {
                if (confirmsReminder) {
                    const reply = msgs.getLocalized(detectedLang, 'REMINDER_CONFIRMED');
                    session.step = 'START';
                    await sess.saveSession(phone, session, sessionOptions);
                    await sendReply(reply);
                    return { status: 'reminder_confirmed', reply };
                }
                if (cancelsReminder) {
                    const citaId = session.data?.cancelCitaId;
                    const res = citaId
                        ? await api.cancelarCitaPorIdForPhone(
                            phone, citaId, 'Cancelado pelo cliente via Lembrete do Bot', { operationId }
                        )
                        : { success: false };
                    const replyKey = res.success
                        ? 'REMINDER_CANCELLED'
                        : (res.reason === 'needs_review' ? 'APPOINTMENT_REVIEW' : 'CANCEL_ERROR');
                    const reply = msgs.getLocalized(detectedLang, replyKey);
                    if (res.success) {
                        rem.cancelTimer(citaId);
                        await sess.deleteReminder(citaId);
                        const freedDate = res.fecha || session.data?.cancelFecha;
                        if (freedDate) {
                            await this.notifyWaitlistForDate(freedDate, { sessionService: sess, whatsapp: wa, apiService: api });
                        }
                    } else {
                        const { traceId } = await errorLogService.record({
                            category: 'ERRO AO CANCELAR',
                            phone,
                            action: 'cancelar_via_lembrete',
                            message: `${res.reason || 'cancel_failed'} | citaId=${citaId || 'N/A'}`
                        });
                        await Promise.resolve(
                            tg.send(
                                'ERRO AO CANCELAR',
                                `Cliente: ${phone}\nAção: cancelar_via_lembrete\nMotivo: ${res.reason || 'cancel_failed'}\nCita ID: ${citaId || 'N/A'}`,
                                { cooldownKey: `ERRO AO CANCELAR:${phone}:${res.reason || 'reminder'}`, cooldownMs: 30 * 1000, traceId }
                            )
                        ).catch(() => { });
                    }
                    session.step = 'START';
                    await sess.saveSession(phone, session, sessionOptions);
                    await sendReply(reply);
                    return { status: res.success ? 'reminder_cancelled' : 'reminder_cancel_failed', reply };
                }
            }

            // Processamento Multimodal (áudio / foto)
            let textForAi = typeof message.body === 'string' ? message.body.trim() : '';
            let audioText = '';
            let imageAnalysis = null;

            if (message.mediaType === 'audio') {
                const fetched = await media.fetchMediaBase64(message.raw, message.mediaInfo?.mimetype, from);
                const transcribed = fetched
                    ? await media.transcribeAudio(fetched.base64, fetched.mimetype, detectedLang)
                    : null;

                if (!transcribed) {
                    const failMsg = msgs.getLocalized(detectedLang, 'AUDIO_TRANSCRIPTION_FAILED');
                    await sendReply(failMsg);
                    return { status: 'audio_failed', reply: failMsg };
                }

                audioText = transcribed;
                const audioLang = guard.detectLanguageWithConfidence(transcribed, detectedLang);
                detectedLang = audioLang.lang;
                langConfident = audioLang.confident || langConfident;
                if (audioLang.confident) {
                    await sess.upsertCustomer(phone, { preferred_lang: detectedLang });
                }

                if (!guard.isTextWithinLimit(transcribed)) {
                    const lenMsg = msgs.getLocalized(detectedLang, 'TEXT_TOO_LONG');
                    await sendReply(lenMsg);
                    return { status: 'audio_text_too_long', reply: lenMsg };
                }

                if (guard.isPromptInjectionOrAbuse(transcribed)) {
                    const reply = msgs.getLocalized(detectedLang, 'AUDIO_CLARIFICATION');
                    await sendReply(reply);
                    return { status: 'audio_clarification', reply };
                }
            }

            if (message.mediaType === 'image') {
                const fetched = await media.fetchMediaBase64(message.raw, message.mediaInfo?.mimetype, from);
                if (!fetched && !textForAi) {
                    const imgFailMsg = msgs.getLocalized(detectedLang, 'IMAGE_FAILED');
                    await sendReply(imgFailMsg);
                    return { status: 'image_failed', reply: imgFailMsg };
                }

                if (fetched) {
                    const availableServices = await api.listarServicios();
                    imageAnalysis = await media.analyzeImage(
                        fetched.base64,
                        fetched.mimetype,
                        message.mediaInfo?.caption || textForAi,
                        availableServices,
                        detectedLang
                    );

                    if (!imageAnalysis && !textForAi) {
                        const imgFailMsg = msgs.getLocalized(detectedLang, 'IMAGE_FAILED');
                        await sendReply(imgFailMsg);
                        return { status: 'image_failed', reply: imgFailMsg };
                    }

                    if (imageAnalysis?.category === 'off_topic_or_inappropriate') {
                        const strike = await guard.registerStrike(
                            phone,
                            'OFF_TOPIC_IMAGE',
                            message.mediaInfo?.caption || imageAnalysis.summary || 'off-topic image',
                            detectedLang,
                            sess
                        );
                        await sendReply(strike.reply);
                        return { status: 'strike_image', reply: strike.reply };
                    }
                }
            }

            // Debounce + Fila serializada por telefone + IA + Tools Urutau
            const completion = debounce.enqueue(
                phone,
                {
                    text: message.mediaType === 'audio' ? '' : textForAi,
                    audioText: audioText ? `${detectedLang === 'es' ? '[Audio transcrito]' : '[Áudio transcrito]'}: ${audioText}` : '',
                    image: imageAnalysis,
                    meta: {
                        from,
                        operationId,
                        lang: detectedLang,
                        langConfident,
                        mediaType: message.mediaType || 'text'
                    }
                },
                (batch) => measureTurn(async () => {
                    const finalLang = batch.meta.lang || detectedLang;
                    try {
                        const combined = batch.combinedText || '';

                        // Re-valida pós-debounce contra ataques divididos em múltiplas mensagens curtas
                        if (combined && !guard.isTextWithinLimit(combined)) {
                            const lenMsg = msgs.getLocalized(finalLang, 'TEXT_TOO_LONG');
                            await sendReply(lenMsg);
                            return { status: 'blocked_or_filtered', reason: 'TEXT_TOO_LONG_MERGED', reply: lenMsg };
                        }
                        const typedText = batch.hasAudio ? batch.typedText : combined;
                        if (typedText && guard.isPromptInjectionOrAbuse(typedText)) {
                            const strike = await guard.registerStrike(phone, 'SPLIT_INJECTION_OR_ABUSE', typedText, finalLang, sess);
                            await sendReply(strike.reply);
                            return { status: 'strike_merged', reply: strike.reply };
                        }
                        if (batch.hasAudio && combined && guard.isPromptInjectionOrAbuse(combined)) {
                            const reply = msgs.getLocalized(finalLang, 'AUDIO_CLARIFICATION');
                            await sendReply(reply);
                            return { status: 'audio_clarification', reply };
                        }

                        const imageNotes = (batch.images || [])
                            .map((i) => {
                                if (!i?.summary) return '';
                                const svc = i.matched_service_name ? ` (serviço: ${i.matched_service_name})` : '';
                                return `[Foto analisada: ${i.summary}${svc}]`;
                            })
                            .filter(Boolean)
                            .join(' | ');

                        const userTurnText = combined || (batch.images || []).map((i) => i?.summary).filter(Boolean).join(' | ');
                        if (!userTurnText) {
                            return { status: 'empty_ignored' };
                        }

                        const historyUserText = combined && imageNotes
                            ? `${combined}\n${imageNotes}`
                            : (imageNotes || userTurnText);

                        const recordUserHistory = () => sess.addHistory(phone, 'user', historyUserText, batch.meta.mediaType);
                        if (!reliableDelivery) await recordUserHistory();

                        const currentSession = await sess.getSession(phone, sessionOptions);
                        if (currentSession.step === 'RESCHEDULE' || requestsMove(userTurnText)) {
                            const reply = await handleMove(userTurnText, currentSession, {
                                ai, phone, lang: finalLang, apiService: api, sessionService: sess,
                                reminderService: rem, telegramAlert: tg, operationId: batch.meta.operationId,
                                onSlotFreed: (fecha) => this.notifyWaitlistForDate(fecha, { sessionService: sess, whatsapp: wa, apiService: api })
                            }, isExplicitBookingConfirmation(combined));
                            if (reliableDelivery) await recordUserHistory();
                            await sess.addHistory(phone, 'assistant', reply, 'text');
                            await sendReply(reply);
                            return { status: 'replied', provider: 'direct', reply };
                        }
                        const time = !batch.hasAudio && !batch.images?.length && directReplyService.exactTime(userTurnText);
                        const classifyConfirmation = async (action) => {
                            if (isExplicitBookingConfirmation(combined)) return 'approve';
                            return ai.classifyConfirmationIntent?.(combined, action, finalLang, { reportUnavailable: reliableDelivery });
                        };
                        const confirmationUnavailable = async () => {
                            const error = 'Provedores de IA indisponíveis para interpretar a confirmação';
                            if (!message.finalAttempt) return { status: 'retryable', error };
                            const reply = msgs.getLocalized(finalLang, 'CONFIRMATION_RETRY');
                            await sendReply(reply);
                            return { status: 'permanent_error', error, reply };
                        };
                        if (currentSession.step === 'AWAITING_BOOKING_CONFIRMATION' && currentSession.data?.pendingBooking) {
                            const pending = currentSession.data.pendingBooking;
                            const decision = time ? 'change' : await classifyConfirmation('booking');
                            if (decision === 'unavailable') return await confirmationUnavailable();
                            if (decision === 'approve') {
                                if (reliableDelivery) await recordUserHistory();
                                let saveRes;
                                try {
                                    saveRes = await ai.executeTool('crear_reserva', pending, {
                                        phone,
                                        operationId: batch.meta.operationId,
                                        lang: finalLang,
                                        apiService: api,
                                        sessionService: sess,
                                        guardrailService: guard,
                                        reminderService: rem,
                                        telegramAlert: tg,
                                        requireBookingConfirmation: false
                                    });
                                } catch (err) {
                                    const isTransient = err?.message === 'Agenda indisponível' || err?.message === 'API_ERROR';
                                    if (!isTransient) throw err;
                                    if (reliableDelivery && !message.finalAttempt) {
                                        return { status: 'retryable', error: err.message };
                                    }
                                    const retryReply = finalLang === 'pt'
                                        ? '⚠️ O sistema da agenda sofreu uma instabilidade momentânea. Seus dados continuam salvos — por favor, responda *Sim* novamente em alguns segundos para finalizar.'
                                        : '⚠️ El sistema de agenda tuvo una inestabilidad momentánea. Tus datos siguen guardados — por favor, responde *Sí* nuevamente en unos segundos para finalizar.';
                                    await sess.addHistory(phone, 'assistant', retryReply, 'text');
                                    await sendReply(retryReply);
                                    return { status: 'booking_confirm_retry_needed', reply: retryReply };
                                }
                                const keepPendingForRetry = Boolean(saveRes?.error) || saveRes?.reason === 'unconfigured';
                                if (saveRes?.alternatives?.length || ['taken', 'booking_conflict'].includes(saveRes?.reason)) {
                                    const { hora_inicio, ...availability } = pending;
                                    await sess.saveSession(phone, { step: 'START', data: { availability } }, sessionOptions);
                                } else if (!keepPendingForRetry) {
                                    await sess.resetSession(phone, sessionOptions);
                                }

                                const replyText = saveRes?.success
                                    ? formatBookingConfirmedReply(finalLang, pending, saveRes)
                                    : (['taken', 'validation_error', 'professional_unavailable', 'booking_conflict'].includes(saveRes?.reason)
                                        ? formatBookingUnavailableReply(finalLang, pending, saveRes)
                                        : msgs.getLocalized(finalLang, saveRes?.reason === 'needs_review' ? 'APPOINTMENT_REVIEW' : 'API_ERROR'));

                                await sess.addHistory(phone, 'assistant', replyText, 'text');
                                await sendReply(replyText);
                                return {
                                    status: saveRes?.success ? 'booking_confirmed' : 'booking_confirm_failed',
                                    reply: replyText
                                };
                            }

                            // Cliente pediu alteração ou respondeu algo diferente: limpa estado pendente e deixa IA corrigir
                            await sess.resetSession(phone, sessionOptions);
                        }

                        if (currentSession.step === 'AWAITING_CANCEL_CONFIRMATION' && currentSession.data?.pendingCancel) {
                            const pendingCancel = currentSession.data.pendingCancel;
                            const decision = await classifyConfirmation('cancel');
                            if (decision === 'unavailable') return await confirmationUnavailable();
                            if (decision === 'approve') {
                                if (reliableDelivery) await recordUserHistory();
                                const cancelRes = await ai.executeTool('cancelar_cita', pendingCancel, {
                                    phone,
                                    operationId: batch.meta.operationId,
                                    lang: finalLang,
                                    apiService: api,
                                    sessionService: sess,
                                    guardrailService: guard,
                                    reminderService: rem,
                                    telegramAlert: tg,
                                    requireCancelConfirmation: false,
                                    onSlotFreed: (fecha) => this.notifyWaitlistForDate(fecha, { sessionService: sess, whatsapp: wa, apiService: api })
                                });
                                await sess.resetSession(phone, sessionOptions);

                                const replyText = cancelRes?.success
                                    ? (finalLang === 'pt'
                                        ? `✅ Agendamento do dia *${pendingCancel.fecha}* às *${pendingCancel.horario}* cancelado com sucesso.`
                                        : `✅ Cita del *${pendingCancel.fecha}* a las *${pendingCancel.horario}* cancelada con éxito.`)
                                    : msgs.getLocalized(finalLang, cancelRes?.reason === 'needs_review' ? 'APPOINTMENT_REVIEW' : 'CANCEL_ERROR');

                                await sess.addHistory(phone, 'assistant', replyText, 'text');
                                await sendReply(replyText);
                                return {
                                    status: cancelRes?.success ? 'cancel_confirmed' : 'cancel_confirm_failed',
                                    reply: replyText
                                };
                            }

                            await sess.resetSession(phone, sessionOptions);
                        }

                        let services;
                        let professionals;
                        const loadServices = ({ forceRefresh = false, strict = false } = {}) => {
                            if (forceRefresh || strict) {
                                return api.listarServicios ? api.listarServicios(1, true, { strict }) : Promise.resolve([]);
                            }
                            return services ??= api.listarServicios?.().catch(() => []) || [];
                        };
                        const loadProfessionals = () => professionals ??= api.listarProfissionaisDisponiveis?.().catch(() => []) || [];
                        const directRequest = currentSession.step === 'START' && !batch.hasAudio && !batch.images?.length
                            ? directReplyService.parseRequest(userTurnText) : null;
                        const queries = new Map();
                        const onAvailability = (query) => queries.set(JSON.stringify(query), query);
                        const lastQuery = currentSession.step === 'START' ? currentSession.data?.availability
                            : currentSession.step === 'AWAITING_BOOKING_CONFIRMATION' ? currentSession.data?.pendingBooking : null;
                        const period = lastQuery && currentSession.step === 'START' && !batch.hasAudio && !batch.images?.length
                            && directReplyService.periodChoice(userTurnText);
                        const directReply = period
                            ? await directReplyService.replyForPeriod(lastQuery, period, { api, lang: finalLang, onAvailability })
                            : time && lastQuery
                            ? await directReplyService.replyForTime(lastQuery, time, lastQuery.cliente_nome || customer?.full_name, {
                                api, ai, lang: finalLang, phone, sessionService: sess, onAvailability, telegramAlert: tg
                            })
                            : directRequest && await directReplyService.reply(directRequest, {
                                api, lang: finalLang, loadServices, loadProfessionals, onAvailability
                            });
                        const needsFreshServices = /(servi[cç]os?|servicios?|dura[cç][aã]o|duraci[oó]n|quanto\s+tempo|cu[aá]nto\s+(?:tiempo|dura)|quantos|cu[aá]ntos|cat[aá]logo|pre[cç]os?|precios?|valor(?:es)?|quanto\s+custa|cu[aá]nto\s+(?:custa|cuesta|sale))/i.test(userTurnText);
                        let catalogServices;
                        let catalogProfessionals;
                        if (!directReply) {
                            try {
                                [catalogServices, catalogProfessionals] = await Promise.all([
                                    needsFreshServices ? loadServices({ forceRefresh: true, strict: true }) : loadServices(),
                                    loadProfessionals()
                                ]);
                            } catch {
                                const apiErrText = msgs.getLocalized(finalLang, 'API_ERROR');
                                await sess.addHistory(phone, 'assistant', apiErrText, 'text');
                                await sendReply(apiErrText);
                                return { status: 'api_error', reply: apiErrText };
                            }
                        }

                        const aiResult = directReply ? { reply: directReply, provider: 'direct' } : await ai.processTurn({
                            phone,
                            text: userTurnText,
                            storedHistoryText: historyUserText,
                            lang: finalLang,
                            hasAudio: batch.hasAudio,
                            imageContext: batch.images,
                            catalog: {
                                services: catalogServices,
                                professionals: catalogProfessionals
                            },
                            context: {
                                operationId: batch.meta.operationId,
                                deferTransientFallback: reliableDelivery,
                                onAvailability,
                                previousAvailability: lastQuery,
                                apiService: api,
                                sessionService: sess,
                                guardrailService: guard,
                                reminderService: rem,
                                telegramAlert: tg,
                                onSlotFreed: (fecha) => this.notifyWaitlistForDate(fecha, { sessionService: sess, whatsapp: wa, apiService: api })
                            }
                        });

                        if (aiResult?.isTransientError) {
                            if (reliableDelivery && !message.finalAttempt) {
                                return { status: 'retryable', error: 'Provedores de IA temporariamente indisponíveis' };
                            }
                            const { traceId } = await errorLogService.record({
                                category: 'ERRO PROVEDOR IA',
                                phone,
                                action: 'processTurn',
                                message: 'Todos os provedores de IA falharam para a mensagem do cliente.'
                            });
                            await Promise.resolve(
                                tg.send(
                                    'ERRO PROVEDOR IA',
                                    `Cliente: ${phone}\nAção: processTurn\nMotivo: Todos os provedores de IA falharam para a mensagem do cliente.`,
                                    { cooldownKey: `ERRO PROVEDOR IA:${phone}`, cooldownMs: 60 * 1000, traceId }
                                )
                            ).catch(() => { });
                        }

                        const replyText = aiResult?.reply || msgs.getLocalized(finalLang, 'FATAL_ERROR');
                        // Uma resposta só com a hora deve se referir a uma única consulta recente.
                        if (!aiResult?.isTransientError && (queries.size || currentSession.data?.availability)) {
                            const latest = await sess.getSession(phone, sessionOptions);
                            if (latest.step === 'START') {
                                if (queries.size === 1) latest.data.availability = queries.values().next().value;
                                else delete latest.data.availability;
                                await sess.saveSession(phone, latest, sessionOptions);
                            }
                        }
                        if (reliableDelivery) await recordUserHistory();
                        if (!aiResult?.isTransientError) {
                            await sess.addHistory(phone, 'assistant', replyText, 'text');
                        }
                        await sendReply(replyText);
                        if (directReply) recordDirectReply();

                        if (reliableDelivery && aiResult?.isTransientError) {
                            return { status: 'permanent_error', error: 'Tentativas dos provedores de IA esgotadas', reply: replyText };
                        }
                        return { status: 'replied', provider: aiResult?.provider, reply: replyText };
                    } catch (error) {
                        console.error('[FlowController] Erro ao processar turno IA:', error);
                        const { traceId } = await errorLogService.record({
                            category: 'ERRO NO ATENDIMENTO',
                            phone,
                            action: 'handleMessage',
                            message: error?.message || String(error)
                        });
                        await Promise.resolve(
                            tg.send(
                                'ERRO NO ATENDIMENTO',
                                `Cliente: ${phone}\nAção: handleMessage\nErro: ${error?.message || String(error)}`,
                                { cooldownKey: `ERRO NO ATENDIMENTO:${phone}`, cooldownMs: 30 * 1000, traceId }
                            )
                        ).catch(() => { });
                        if (error.code !== 'WHATSAPP_DELIVERY_UNCERTAIN') {
                            await this._safeSend(wa, from, msgs.getLocalized(finalLang, 'FATAL_ERROR'));
                        }
                        return { status: reliableDelivery ? 'permanent_error' : 'error', error: error.message };
                    }
                }),
                { manualFlush: reliableDelivery && typeof message.onBuffered === 'function' }
            );
            buffered = true;
            message.onBuffered?.(() => debounce.flush(phone));
            return await completion;
        } catch (outerErr) {
            if (outerErr.code === 'WAIT_FOR_PREVIOUS_MESSAGES') return { status: 'deferred' };
            console.error('[FlowController] Erro inesperado em handleMessage:', outerErr);
            const { traceId } = await errorLogService.record({
                category: 'ERRO NO ATENDIMENTO',
                phone,
                action: 'handleMessage',
                message: outerErr?.message || String(outerErr)
            });
            await Promise.resolve(
                tg.send(
                    'ERRO NO ATENDIMENTO',
                    `Cliente: ${phone}\nAção: handleMessage\nErro: ${outerErr?.message || String(outerErr)}`,
                    { cooldownKey: `ERRO NO ATENDIMENTO:${phone}`, cooldownMs: 30 * 1000, traceId }
                )
            ).catch(() => { });
            if (outerErr.code !== 'WHATSAPP_DELIVERY_UNCERTAIN') {
                await this._safeSend(wa, from, msgs.getLocalized(storedLang, 'FATAL_ERROR'));
            }
            return { status: reliableDelivery ? 'permanent_error' : 'error', error: outerErr.message };
        }
    }
}

module.exports = new FlowController();
