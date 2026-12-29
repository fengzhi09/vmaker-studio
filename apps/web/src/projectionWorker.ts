import { measureGlbProjection, type ProjectionWorkerRequest, type ProjectionWorkerResponse } from './projectionMetrics';

type WorkerScope = {
  onmessage: ((event: MessageEvent<ProjectionWorkerRequest>) => void) | null;
  postMessage: (message: ProjectionWorkerResponse, transfer?: Transferable[]) => void;
};

const scope = self as unknown as WorkerScope;

scope.onmessage = (event: MessageEvent<ProjectionWorkerRequest>) => {
  const request = event.data;
  if (!request || request.type !== 'measure') return;
  try {
    const result = measureGlbProjection(request.bytes, request.options ?? {});
    const transfer: ArrayBuffer[] = [];
    for (const view of result.views) {
      transfer.push(
        view.preview.idRgba.buffer as ArrayBuffer,
        view.preview.depthRgba.buffer as ArrayBuffer,
        view.preview.partIds.buffer as ArrayBuffer,
      );
    }
    const response: ProjectionWorkerResponse = { type: 'result', result };
    scope.postMessage(response, transfer);
  } catch (error) {
    const response: ProjectionWorkerResponse = {
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    };
    scope.postMessage(response);
  }
};
