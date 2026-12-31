import { common } from '@kit.AbilityKit';

const origin = 'https://harbackup.invalid/decoder/';

// Only the application's local, bundled page installs this interceptor.
// No path supplied by the requester is passed to the resource manager.
export function decoderResource(request: WebResourceRequest, context: common.Context): WebResourceResponse | null {
  const url = request.getRequestUrl();
  if (request.isMainFrame() || request.getRequestMethod() !== 'GET') return null;
  if (url !== origin + 'core.wasm' && url !== origin + 'media.wasm') return null;
  for (const header of request.getRequestHeader()) {
    const key = header.headerKey.toLowerCase();
    if ((key === 'origin' || key === 'referer') && header.headerValue !== 'null' &&
      !/^(resource|file):\/\//i.test(header.headerValue)) return null;
  }
  const output = new WebResourceResponse();
  output.setResponseIsReady(false);
  const file = url === origin + 'core.wasm' ? 'decoder/core.wasm' : 'decoder/media.wasm';
  context.resourceManager.getRawFileContent(file).then((data: Uint8Array) => {
    const headers: Header[] = [
      { headerKey: 'Access-Control-Allow-Origin', headerValue: '*' },
      { headerKey: 'Content-Length', headerValue: String(data.byteLength) },
      { headerKey: 'Cache-Control', headerValue: 'no-store' }
    ];
    output.setResponseHeader(headers);
    output.setResponseCode(200);
    output.setReasonMessage('OK');
    output.setResponseMimeType('application/wasm');
    output.setResponseData(data.buffer as ArrayBuffer);
  }).catch(() => {
    output.setResponseCode(404);
    output.setReasonMessage('Not Found');
    output.setResponseData(new ArrayBuffer(0));
  }).finally(() => output.setResponseIsReady(true));
  return output;
}
