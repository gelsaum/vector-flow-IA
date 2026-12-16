const express = require('express');
const http = require('http');
const crypto = require('crypto');
const defaultWhatsapp = require('./whatsappService');
const { InvalidWebhookMessageError } = defaultWhatsapp;
const aiMetrics = require('./aiMetrics');
const errorLogService = require('./errorLogService');

class WebService {
    constructor({ whatsapp = defaultWhatsapp, inbox = null } = {}) {
        this.app = express();
        this.app.disable('x-powered-by');
        this.whatsapp = whatsapp;
        this.inbox = inbox;

        this.server = http.createServer(this.app);
        this.port = Number(process.env.PORT || 3000);
        this.host = process.env.HOST || '127.0.0.1';

        this.setupRoutes();
    }

    verifyWebhookAuth(req) {
        const expected = process.env.WEBHOOK_SECRET;
        if (!expected) {
            return false;
        }
        const provided = String(req.get('x-webhook-secret') || req.get('apikey') || '');
        const a = Buffer.from(provided, 'utf8');
        const b = Buffer.from(String(expected), 'utf8');
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    }

    requireWebhookAuth(req, res, next) {
        if (!this.verifyWebhookAuth(req)) return res.status(401).send('Unauthorized');
        return next();
    }

    verifyAdminAuth(req) {
        const adminToken = process.env.ADMIN_LOGS_TOKEN;
        if (adminToken) {
            const provided = String(req.get('x-admin-token') || '');
            const a = Buffer.from(provided, 'utf8');
            const b = Buffer.from(String(adminToken), 'utf8');
            return a.length === b.length && crypto.timingSafeEqual(a, b);
        }
        return this.verifyWebhookAuth(req);
    }

    requireAdminAuth(req, res, next) {
        if (!this.verifyAdminAuth(req)) return res.status(401).send('Unauthorized');
        return next();
    }

    setupRoutes() {
        const requireAuth = this.requireWebhookAuth.bind(this);
        const limit = process.env.WEBHOOK_BODY_LIMIT || '10mb';

        this.app.get('/', (req, res) => {
            res.send('Bot Activo y escuchando webhooks para Evolution API.');
        });

        this.app.get('/readyz', async (req, res) => {
            if (!this.inbox?.isReady() || !process.env.WEBHOOK_SECRET) {
                return res.status(503).json({ ready: false });
            }
            try {
                await this.inbox.checkStorage();
                return res.json({ ready: true });
            } catch {
                return res.status(503).json({ ready: false });
            }
        });

        this.app.get('/webhook/metrics', requireAuth, async (req, res) => {
            if (!this.inbox?.isReady()) return res.status(503).json({ ready: false });
            try {
                return res.json(await this.inbox.getMetrics());
            } catch {
                return res.status(503).json({ ready: false });
            }
        });

        this.app.get('/ai/metrics', requireAuth, (req, res) => res.json(aiMetrics.snapshot()));

        const requireAdmin = this.requireAdminAuth.bind(this);
        this.app.get('/admin/logs', requireAdmin, async (req, res) => {
            try {
                const logs = await errorLogService.query({
                    traceId: req.query.traceId,
                    category: req.query.category,
                    phone: req.query.phone,
                    date: req.query.date,
                    limit: req.query.limit
                });
                return res.json({ success: true, count: logs.length, logs });
            } catch (error) {
                return res.status(500).json({ success: false, error: error.message });
            }
        });

        this.app.post('/webhook', requireAuth, express.json({ limit }), express.urlencoded({
            limit, extended: true
        }), async (req, res) => {
            if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
                return res.status(400).send('Invalid payload');
            }
            if (!this.inbox?.isReady()) return res.status(503).send('Webhook inbox unavailable');

            try {
                const entries = this.whatsapp.parseWebhook(req.body);
                await this.inbox.enqueue(entries);
                return res.status(200).send('OK');
            } catch (error) {
                if (error instanceof InvalidWebhookMessageError) return res.status(400).send('Invalid message identity');
                console.error('[WebService] Falha ao persistir webhook:', error.code || error.name);
                return res.status(503).send('Webhook inbox unavailable');
            }
        });
    }

    init() {
        return new Promise((resolve, reject) => {
            const listen = () => this.server.listen(this.port, this.host);
            const onError = (error) => {
                if (error.code === 'EADDRINUSE' && process.env.NODE_ENV !== 'production') {
                    console.info(`Porta ${this.port} em uso, tentando próxima...`);
                    this.port++;
                    listen();
                    return;
                }
                this.server.off('listening', onListening);
                this.server.off('error', onError);
                reject(error);
            };
            const onListening = () => {
                this.server.off('error', onError);
                this.server.on('error', (error) => console.error('[WebService] Falha no servidor:', error.code || error.name));
                this.port = this.server.address().port;
                resolve();
            };
            this.server.once('listening', onListening);
            this.server.on('error', onError);
            listen();
        }).then(() => {
            console.info(`🚀 Servidor Web iniciado em http://${this.host}:${this.port}`);
            this.getNgrokUrl().then((ngrokUrl) => {
                if (ngrokUrl) console.info(`Webhook público: ${ngrokUrl}/webhook`);
            }).catch((error) => console.error('[WebService] Falha ao consultar túnel:', error.code || error.name));
        });
    }

    async close() {
        if (!this.server.listening) return;
        await new Promise((resolve, reject) => {
            this.server.close((error) => error ? reject(error) : resolve());
        });
    }

    getNgrokUrl() {
        return new Promise((resolve) => {
            const req = http.get('http://127.0.0.1:4040/api/tunnels', (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    try {
                        const json = JSON.parse(data);
                        const tunnel = json.tunnels.find((t) => t.proto === 'https');
                        resolve(tunnel ? tunnel.public_url : null);
                    } catch {
                        resolve(null);
                    }
                });
            });
            req.on('error', () => resolve(null));
            req.setTimeout(2000, () => {
                req.destroy();
                resolve(null);
            });
        });
    }
}

module.exports = new WebService();
module.exports.WebService = WebService;
