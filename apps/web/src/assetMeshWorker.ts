import { editAssetMesh, type AssetMeshRequest, type AssetMeshResult } from './assetMeshEdit';

export type AssetMeshWorkerResponse =
  | { ok: true; result: AssetMeshResult }
  | { ok: false; error: string };

type WorkerScope = {
  onmessage: ((event: MessageEvent<AssetMeshRequest>) => void) | null;
  postMessage: (message: AssetMeshWorkerResponse, transfer?: Transferable[]) => void;
};

const scope = self as unknown as WorkerScope;

scope.onmessage = (event: MessageEvent<AssetMeshRequest>) => {
  const request = event.data;
  Promise.resolve()
    .then(() => editAssetMesh(request))
    .then(result => {
      const transfer: ArrayBuffer[] = [];
      if (result.bytes.buffer instanceof ArrayBuffer) transfer.push(result.bytes.buffer);
      scope.postMessage({ ok: true, result }, transfer);
    })
    .catch((error: unknown) => {
      scope.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
    });
};
