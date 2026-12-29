import type { IncomingMessage, Server, ServerResponse } from 'node:http';

const minute = 60_000;
export const jsonBodyLimit = 32 * 1024;
export const photoFileLimit = 5 * 1024 * 1024;
const multipartBodyLimit = photoFileLimit + 16 * 1024;
type Request = IncomingMessage & { ip?: string };

export function rejectRequest(
  response: ServerResponse,
  status: number,
  message: string,
) {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify({ statusCode: status, message }));
}

export const uploadPath =
  /^\/api\/(?:photos|verification-requests|profiles\/[0-9a-f-]{36}\/verify-photo)\/?$/i;
export const requestPath = (url: string | undefined) =>
  (url ?? '/').split('?', 1)[0]!;

export function requestLimits(server: Server) {
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.setTimeout(30_000);
  server.maxHeadersCount = 64;
  server.maxConnections = 512;
  server.maxRequestsPerSocket = 500;

  let windowStart = performance.now();
  let total = 0;
  const clients = new Map<string, number>();
  return (request: Request, response: ServerResponse, next: () => void) => {
    const now = performance.now();
    if (now - windowStart >= minute) {
      windowStart = now;
      total = 0;
      clients.clear();
    }
    const client = request.ip ?? request.socket.remoteAddress ?? 'unknown';
    const requests = clients.get(client) ?? 0;
    if (total >= 6000 || requests >= 360) {
      response.setHeader(
        'Retry-After',
        String(Math.max(1, Math.ceil((windowStart + minute - now) / 1000))),
      );
      rejectRequest(response, 429, 'Too many requests. Try again shortly.');
      return;
    }
    ++total;
    clients.set(client, requests + 1);

    const url = request.url ?? '/';
    if (url.length > 4096) {
      rejectRequest(response, 414, 'The request URL is too long.');
      return;
    }
    const encoding = request.headers['content-encoding'];
    if (encoding !== undefined && encoding.toLowerCase() !== 'identity') {
      response.setHeader('Connection', 'close');
      rejectRequest(
        response,
        415,
        'Compressed request bodies are unsupported.',
      );
      return;
    }
    const path = requestPath(url);
    if (!path.startsWith('/')) {
      response.setHeader('Connection', 'close');
      rejectRequest(response, 400, 'Invalid request path.');
      return;
    }
    const upload = request.method === 'POST' && uploadPath.test(path);
    const nativeAuthWrite =
      request.method === 'POST' &&
      /^\/api\/auth\/(?:sign-in\/social|callback\/apple)\/?$/i.test(path);
    if ((upload || nativeAuthWrite) && request.headers['transfer-encoding']) {
      response.setHeader('Connection', 'close');
      rejectRequest(
        response,
        411,
        'This endpoint requires a Content-Length header.',
      );
      return;
    }
    const contentLength = Number(request.headers['content-length'] ?? 0);
    if (contentLength > (upload ? multipartBodyLimit : jsonBodyLimit)) {
      response.setHeader('Connection', 'close');
      rejectRequest(response, 413, 'The request body is too large.');
      return;
    }
    next();
  };
}
