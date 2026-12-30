require('dotenv').config();
const telegramAlert = require('./services/telegramAlert');
const whatsapp = require('./services/whatsappService');
const apiService = require('./services/apiService');
const { WebService } = require('./services/webService');
const { WebhookInbox } = require('./services/webhookInbox');
const sessionService = require('./services/sessionService');
const flowController = require('./controllers/flowController');
const reminderService = require('./services/reminderService');
const { waitlistService } = require('./services/waitlistService');

const inbox = new WebhookInbox();
const webService = new WebService({ whatsapp, inbox });

process.on('unhandledRejection', (reason) => {
    console.error('🚫 Alerta: Promessa não tratada caindo na aplicação:', reason);
    telegramAlert.send('ERRO FATAL', `Promessa não tratada: ${reason}`);
});

process.on('uncaughtException', async (err) => {
    console.error('🚫 Erro fatal no sistema central:', err);
    try {
        await telegramAlert.send('ERRO FATAL', `Exceção não capturada: ${err.message}`);
    } finally {
        process.exit(1);
    }
});

const startup = (async () => {
    console.info('Iniciando sistema VectorFlow (Multimodal AI Architecture)...');

    try {
        await sessionService.init();
        await inbox.init();
        await apiService.init();
        await reminderService.init();
        await whatsapp.start(flowController.handleMessage.bind(flowController));
        inbox.start(whatsapp.dispatchQueuedMessage.bind(whatsapp));
        await webService.init();
        waitlistService.start();
        console.info('✅ Webhook, fila SQLite e lembretes iniciados.');
    } catch (e) {
        console.error('Fallo crítico al inicializar módulos:', e);
        process.exit(1);
    }
})();

let shuttingDown = false;
async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    const deadline = setTimeout(() => process.exit(1), 30_000);
    try {
        console.info(`[VectorFlow] Encerrando após ${signal}.`);
        await startup;
        await webService.close();
        reminderService.stop();
        await waitlistService.stop();
        await inbox.close();
        await sessionService.close();
    } catch (error) {
        console.error('[VectorFlow] Falha ao encerrar:', error.code || error.name);
        process.exitCode = 1;
    } finally {
        clearTimeout(deadline);
    }
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
