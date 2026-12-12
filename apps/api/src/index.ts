import { env } from './env.js';
import { createApp } from './app.js';

const app = createApp();

app.listen(env.API_PORT, () => {
  process.stdout.write(`API listening on port ${env.API_PORT}.\n`);
});
