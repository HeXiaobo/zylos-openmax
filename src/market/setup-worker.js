import { parentPort, workerData } from 'node:worker_threads';
import { runPendingSetup } from '../../hooks/lib/market-setup.js';

// Runs the deferred setup off the module's event loop (see setup.js).
const send = (level) => (line) => parentPort.postMessage({ log: [level, String(line)] });
const result = await runPendingSetup({ env: workerData.env, dataDir: workerData.dataDir, log: send('info'), error: send('warn') });
parentPort.postMessage({ result });
