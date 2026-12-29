import { Injectable } from '@nestjs/common';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import type { SessionRequest } from './auth.service';

const encodeBrotli = promisify(brotliCompress);
const encodeGzip = promisify(gzip);

export type FeedRequest = SessionRequest & {
  method: string;
  acceptsEncodings: (...encodings: string[]) => string | false;
};

export type FeedResponse = {
  vary: (field: string) => void;
  setHeader: (name: string, value: string) => void;
  json: (body: unknown) => void;
  send: (body: Buffer) => void;
};

@Injectable()
export class PublicCompression {
  private compressing = 0;

  async send(body: unknown, request: FeedRequest, response: FeedResponse) {
    response.vary('Accept-Encoding');
    const encoding = request.acceptsEncodings('br', 'gzip', 'identity');
    if (
      request.method !== 'GET' ||
      request.authUser ||
      request.headers.authorization ||
      (encoding !== 'br' && encoding !== 'gzip') ||
      this.compressing >= 4
    ) {
      response.json(body);
      return;
    }

    const json = Buffer.from(JSON.stringify(body));
    if (json.length < 1024 || json.length > 2 * 1024 * 1024) {
      response.json(body);
      return;
    }

    ++this.compressing;
    let compressed: Buffer;
    try {
      compressed =
        encoding === 'br'
          ? await encodeBrotli(json, {
              params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
            })
          : await encodeGzip(json, { level: 4 });
    } catch {
      response.json(body);
      return;
    } finally {
      --this.compressing;
    }
    if (compressed.length < json.length) {
      response.setHeader('Content-Encoding', encoding);
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.send(compressed);
    } else {
      response.json(body);
    }
  }
}
