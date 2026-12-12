import { collectDiffTransferables, computeGeometricDiff } from '../lib/diff-engine';
import type { DiffWorkerRequest, DiffWorkerResponse } from '../lib/diff-types';

interface DedicatedDiffWorkerScope {
  onmessage: ((event: MessageEvent<DiffWorkerRequest>) => void) | null;
  postMessage: (message: DiffWorkerResponse, transfer?: Transferable[]) => void;
}

const workerScope = self as unknown as DedicatedDiffWorkerScope;

workerScope.onmessage = (event: MessageEvent<DiffWorkerRequest>) => {
  const payload = event.data;
  if (!payload || payload.type !== 'compute-diff') {
    return;
  }

  const {
    requestId,
    baselineBuffer,
    baselineFilename,
    targetBuffer,
    targetFilename,
    toleranceMm,
    maxHeatmapDistanceMm,
  } = payload;

  try {
    const result = computeGeometricDiff({
      baselineBuffer,
      baselineFilename,
      targetBuffer,
      targetFilename,
      toleranceMm,
      maxHeatmapDistanceMm,
      onStage: (stage) => {
        workerScope.postMessage({
          type: 'progress',
          requestId,
          stage,
        });
      },
    });

    const transferables = collectDiffTransferables(result);
    workerScope.postMessage(
      {
        type: 'result',
        requestId,
        result,
      },
      transferables,
    );
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    workerScope.postMessage({
      type: 'error',
      requestId,
      error: message,
    });
  }
};
