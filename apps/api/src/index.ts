import { env } from './env.js';
import { createApp } from './app.js';
import { appPool } from './db.js';
import { startIngestionWorker } from './documents/worker.js';
import { createProviders } from './providers/index.js';

const providers = createProviders();
const app = await createApp({ providers });
const stopWorker = startIngestionWorker(providers);

const server = app.listen(env.API_PORT, () => {
  process.stdout.write(`API listening on port ${env.API_PORT}.\n`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    stopWorker();
    server.close(() => void appPool.end());
  });
}
