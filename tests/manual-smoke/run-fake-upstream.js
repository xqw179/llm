import { startFakeUpstream } from '../fake-upstream.js';

const port = Number(process.argv[2] || 18801);
await startFakeUpstream(port);
console.log(`fake upstream listening on http://127.0.0.1:${port}`);
