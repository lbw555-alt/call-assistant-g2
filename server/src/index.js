'use strict';

const { createApp, SERVICE_NAME, SERVICE_VERSION } = require('./app');

const port = Number.parseInt(process.env.PORT ?? '8787', 10) || 8787;
const accessKey = (process.env.ACCESS_KEY ?? '').trim();
const geminiApiKey = (process.env.GEMINI_API_KEY ?? '').trim();
const dbPath = (process.env.DB_PATH ?? '/tmp/calls-db.json').trim() || '/tmp/calls-db.json';
const model = (process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite').trim() || 'gemini-3.5-flash-lite';

if (!accessKey) {
  console.warn('[call-assistant-g2] ACCESS_KEY is not set — /calls, /ask and /ask-audio are OPEN (local development only).');
}
if (!geminiApiKey) {
  console.warn('[call-assistant-g2] GEMINI_API_KEY is not set — /ask uses keyword search and /ask-audio returns a guidance message.');
}

const { server } = createApp({ accessKey, geminiApiKey, dbPath, model });

server.listen(port, '0.0.0.0', () => {
  console.log(
    `[call-assistant-g2] ${SERVICE_NAME} v${SERVICE_VERSION} listening on :${port} ` +
      `(db=${dbPath}, model=${model}, gemini=${geminiApiKey ? 'on' : 'off'})`,
  );
});

function shutdown(signal) {
  console.log(`[call-assistant-g2] ${signal} received, closing…`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
