// Purpose: gzip JSON / text replies for clients that accept it, so large lists (a 1000-person month of attendance, the
//   employee list) travel ~10x smaller and pages load faster on slow connections.
// Important: built on Node's own zlib (no extra package). Only res.send bodies are touched: files, streams and replies
//   that already carry a Content-Encoding pass through unchanged; bodies under 1 KB are not worth compressing.
import type { NextFunction, Request, Response } from 'express';
import { gzip } from 'zlib';

const MIN_BYTES = 1024;

export function gzipResponses(req: Request, res: Response, next: NextFunction) {
  if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) return next();
  const send = res.send.bind(res);
  res.send = (body?: unknown) => {
    const type = String(res.getHeader('Content-Type') ?? '');
    const compressible =
      (typeof body === 'string' || Buffer.isBuffer(body)) &&
      /json|text\//.test(type) &&
      !res.getHeader('Content-Encoding') &&
      Buffer.byteLength(body as string | Buffer) >= MIN_BYTES;
    if (!compressible || req.method === 'HEAD') return send(body);
    gzip(body as string | Buffer, { level: 6 }, (err, zipped) => {
      if (err || res.headersSent) return void send(body);
      res.setHeader('Content-Encoding', 'gzip');
      res.append('Vary', 'Accept-Encoding');
      res.removeHeader('Content-Length');
      send(zipped);
    });
    return res;
  };
  next();
}
