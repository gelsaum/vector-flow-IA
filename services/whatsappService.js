const axios = require('axios');
const { formatWhatsAppJid, getCanonicalPhone, normalizePhoneString } = require('./phoneUtils');

class InvalidWebhookMessageError extends Error {}

class WhatsappService {
    constructor() {
        this.client = true;
        this.handler = null;
        this.sentMessageIds = new Set();
        this.pendingOutbound = new Map();
    }

    _getConfig() {
        return {
            apiUrl: process.env.EVOLUTION_API_URL ? process.env.EVOLUTION_API_URL.replace(/\/$/, '') : '',
            apiKey: process.env.EVOLUTION_API_KEY,
            instanceName: process.env.EVOLUTION_INSTANCE_NAME
        };
    }

    _trackSentId(id) {
        if (!id) return;
        this.sentMessageIds.add(id);
        if (this.sentMessageIds.size > 500) {
            const first = this.sentMessageIds.values().next().value;
            this.sentMessageIds.delete(first);
        }
    }

    _markPendingSend(target, content) {
        const key = normalizePhoneString(target);
        if (!key) return null;
        const now = Date.now();
        const active = (this.pendingOutbound.get(key) || []).filter((item) => item.expiresAt > now);
        const pending = { key, content, expiresAt: now + 15_000 };
        active.push(pending);
        this.pendingOutbound.set(key, active);
        if (this.pendingOutbound.size > 500) {
            const oldest = this.pendingOutbound.keys().next().value;
            this.pendingOutbound.delete(oldest);
        }
        return pending;
    }

    _hasPendingSend(jid, content) {
        const key = normalizePhoneString(jid);
        const now = Date.now();
        return (this.pendingOutbound.get(key) || []).some(
            (item) => item.expiresAt > now && (item.content === undefined || item.content === content)
        );
    }

    _acknowledgeSend(pending, id) {
        if (!id) return;
        this._trackSentId(id);
        if (!pending) return;
        const active = (this.pendingOutbound.get(pending.key) || []).filter((item) => item !== pending);
        if (active.length) this.pendingOutbound.set(pending.key, active);
        else this.pendingOutbound.delete(pending.key);
    }

    _isPhoneFormatRejection(error) {
        const { status, data } = error.response || {};
        if (status !== 400 && status !== 422) return false;
        const messages = [data, data?.message, data?.response?.message].flat().filter((item) => typeof item === 'string');
        return messages.some((message) =>
            /\b(number|jid|phone|número|telefone)\b/i.test(message)
            && /\b(invalid|format|required|inválido|formato|obrigatório)\b/i.test(message)
        );
    }

    async start(messageHandler) {
        this.handler = messageHandler;
        const { instanceName } = this._getConfig();
        console.log(`[WhatsappService] Configurado para usar Evolution API en instancia: ${instanceName}`);
        console.log('Esperando webhooks en /webhook...');
    }

    async sendText(to, content) {
        const { apiUrl, apiKey, instanceName } = this._getConfig();
        if (!apiUrl || !apiKey || !instanceName) {
            console.error('[WhatsappService] ERRO: Configurações da Evolution API ausentes no .env');
            return null;
        }

        const numberToSend = formatWhatsAppJid(to);
        if (!numberToSend) return null;
        const isGroup = numberToSend.includes('@g.us');

        const pending = this._markPendingSend(numberToSend, content);
        const endpoint = `${apiUrl}/message/sendText/${encodeURIComponent(instanceName)}`;
        const options = { headers: { apikey: apiKey, 'Content-Type': 'application/json' }, timeout: 10000 };

        try {
            const res = await axios.post(endpoint, { number: numberToSend, text: content }, options);
            this._acknowledgeSend(pending, res.data?.key?.id);
            return res.data || { sent: true };
        } catch (error) {
            if (!isGroup && numberToSend.endsWith('@s.whatsapp.net') && this._isPhoneFormatRejection(error)) {
                const digitsOnly = numberToSend.replace('@s.whatsapp.net', '');
                try {
                    const retryRes = await axios.post(
                        endpoint, { number: digitsOnly, text: content }, options
                    );
                    this._acknowledgeSend(pending, retryRes.data?.key?.id);
                    return retryRes.data || { sent: true };
                } catch (retryError) {
                    console.error('[WhatsappService] Falha ao enviar após rejeição de formato:',
                        retryError.response?.status || retryError.code || retryError.name);
                    return null;
                }
            }
            console.error('[WhatsappService] Erro ao enviar mensagem via Evolution API:',
                error.response?.status || error.code || error.name);
            return null;
        }
    }

    async getContact() {
        return { pushname: 'Cliente' };
    }

    _asString(value) {
        return typeof value === 'string' ? value : '';
    }

    _extractTextAndMedia(data) {
        const msg = (data && typeof data.message === 'object' && data.message) ? data.message : {};
        let body = '';
        let mediaType = null;
        let mediaInfo = null;

        if (typeof msg.conversation === 'string') {
            body = msg.conversation;
        } else if (typeof msg.extendedTextMessage?.text === 'string') {
            body = msg.extendedTextMessage.text;
        } else if (data.messageType === 'conversation' || data.messageType === 'extendedTextMessage') {
            body = this._asString(msg.text) || this._asString(data.body);
        } else if (typeof msg.buttonsResponseMessage?.selectedButtonId === 'string') {
            body = msg.buttonsResponseMessage.selectedButtonId;
        } else if (typeof msg.listResponseMessage?.singleSelectReply?.selectedRowId === 'string') {
            body = msg.listResponseMessage.singleSelectReply.selectedRowId;
        } else if (typeof msg.templateButtonReplyMessage?.selectedId === 'string') {
            body = msg.templateButtonReplyMessage.selectedId;
        } else if (typeof data.body === 'string') {
            body = data.body;
        }

        if (msg.audioMessage) {
            mediaType = 'audio';
            mediaInfo = {
                seconds: Number(msg.audioMessage.seconds || 0),
                ptt: Boolean(msg.audioMessage.ptt),
                mimetype: this._asString(msg.audioMessage.mimetype) || 'audio/ogg; codecs=opus'
            };
        } else if (msg.imageMessage) {
            mediaType = 'image';
            const caption = this._asString(msg.imageMessage.caption);
            if (!body && caption) body = caption;
            mediaInfo = {
                caption,
                mimetype: this._asString(msg.imageMessage.mimetype) || 'image/jpeg'
            };
        } else if (msg.stickerMessage) {
            mediaType = 'sticker';
        } else if (!body && (msg.videoMessage || msg.documentMessage || msg.locationMessage || msg.contactMessage)) {
            mediaType = 'unsupported';
        }

        return { body, mediaType, mediaInfo };
    }

    _normalizeItem(data) {
        if (!data?.key) return null;

        const from = this._asString(data.key.remoteJid);
        if (!from || from.endsWith('@broadcast') || from.endsWith('@newsletter') || from.endsWith('@g.us')) {
            return null;
        }

        const { body, mediaType, mediaInfo } = this._extractTextAndMedia(data);
        if (!body && !mediaType) return null;
        const isHumanAttendantReply = Boolean(data.key.fromMe);
        if (isHumanAttendantReply && (this.sentMessageIds.has(data.key.id) || this._hasPendingSend(from, body))) {
            return null;
        }

        return {
            from,
            body,
            mediaType,
            mediaInfo,
            isGroupMsg: false,
            isHumanAttendantReply,
            sender: { id: from },
            raw: data
        };
    }

    _readWebhookItems(payload) {
        if (!payload || typeof payload !== 'object') return [];

        const { instanceName } = this._getConfig();
        if (instanceName && payload.instance && payload.instance !== instanceName) {
            return [];
        }

        const rawEvent = this._asString(payload.event || payload.type);
        const eventName = rawEvent.toLowerCase().replace(/[-_]/g, '.');
        if (eventName !== 'messages.upsert') return [];

        if (Array.isArray(payload.data)) return payload.data;
        if (Array.isArray(payload.data?.messages)) return payload.data.messages;
        if (payload.data && typeof payload.data === 'object') return [payload.data];
        return [];
    }

    parseWebhook(payload) {
        const instance = this._getConfig().instanceName || this._asString(payload?.instance);
        const entries = [];
        for (const item of this._readWebhookItems(payload)) {
            const message = this._normalizeItem(item);
            if (!message) continue;
            const conversation = getCanonicalPhone(message);
            const id = this._asString(item.key.id).trim();
            if (!instance || !id || !conversation) {
                throw new InvalidWebhookMessageError('A message requires instance, key.id and a valid conversation');
            }

            const base64 = item.message?.base64;
            message.raw = {
                key: {
                    id,
                    remoteJid: item.key.remoteJid,
                    remoteJidAlt: item.key.remoteJidAlt,
                    fromMe: message.isHumanAttendantReply
                },
                senderPn: item.senderPn
            };
            if ((message.mediaType === 'image' || message.mediaType === 'audio') && typeof base64 === 'string') {
                message.raw.message = { base64 };
            }
            entries.push({ instance, id, conversation, message });
        }
        return entries;
    }

    async dispatchQueuedMessage(message) {
        if (!this.handler) throw new Error('WhatsApp message handler unavailable');
        return this.handler(message);
    }

    handleEvolutionWebhook(payload) {
        if (!this.handler) return;
        for (const item of this._readWebhookItems(payload)) {
            const message = this._normalizeItem(item);
            if (!message) continue;
            this.dispatchQueuedMessage(message)
                .catch((error) => console.error('[WhatsappService] Erro no handler:', error.name));
        }
    }
}

module.exports = new WhatsappService();
module.exports.InvalidWebhookMessageError = InvalidWebhookMessageError;
