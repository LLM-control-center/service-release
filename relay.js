// Sync relay entry point.  node relay.js  → http://0.0.0.0:4318
// Stores only encrypted data. Put it behind HTTPS (e.g. Tailscale, Caddy) when
// devices reach it over the internet.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRelay } from './src/sync/relay.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dir = process.env.RELAY_DATA || path.join(__dirname, 'relay-data');
const port = Number(process.env.RELAY_PORT || process.env.PORT || 4318);
const host = process.env.RELAY_HOST || '0.0.0.0';
createRelay({ dir }).server.listen(port, host, () => console.log(`LLM Control Center sync relay → http://${host}:${port}  (data: ${dir})`));
