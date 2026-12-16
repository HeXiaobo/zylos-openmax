import { parentPort, workerData } from 'node:worker_threads';

// Stands in for setup-worker.js: blocks this thread for env.BLOCK_MS (as the setup's spawnSync calls do), then answers
// with a log line of each level and the result 'incomplete'.
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(workerData.env.BLOCK_MS));
parentPort.postMessage({ log: ['info', `step ${workerData.dataDir}`] });
parentPort.postMessage({ log: ['warn', 'deferred setup not finished (incomplete)'] });
parentPort.postMessage({ result: 'incomplete' });
