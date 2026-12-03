import { parentPort, workerData } from 'node:worker_threads';
import { compare, snapshot } from './snapshot.mjs';
import { unpack } from './store.mjs';

const { workspace, directory, baseline } = workerData;
try {
  const result = compare(unpack(baseline), snapshot(workspace, directory, 4300));
  parentPort.postMessage({ result, liveError: null });
} catch (error) {
  parentPort.postMessage({ result: null, liveError: error.message });
}
