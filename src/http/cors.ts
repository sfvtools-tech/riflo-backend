import type { RequestListener } from 'node:http';

export const baseSecurityHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
} as const;

// Exact origins only. Firebase bearer tokens remain required by the application.
export function withCors(handler: RequestListener, configuration?: string): RequestListener {
  const origins = new Set(configuration?.split(',').map(value => value.trim()).filter(Boolean));
  if (configuration?.trim() && origins.size === 0) throw new Error('CORS_ALLOWED_ORIGINS must contain exact HTTPS origins.');
  for (const origin of origins) {
    let url: URL;
    try { url = new URL(origin); }
    catch { throw new Error('CORS_ALLOWED_ORIGINS must contain exact HTTPS origins.'); }
    if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) throw new Error('CORS_ALLOWED_ORIGINS must contain exact HTTPS origins.');
  }
  const methods = ['GET', 'POST', 'PUT', 'DELETE'];
  const headers = ['authorization', 'content-type', 'idempotency-key', 'accept'];
  return (request, response) => {
    if (origins.size) response.setHeader('Vary', 'Origin');
    const origin = request.headers.origin;
    if (origins.size && origin) {
      if (!origins.has(origin)) {
        response.writeHead(403, { ...baseSecurityHeaders, 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error: { code: 'origin_not_allowed', message: 'This origin is not allowed.' } }));
        return;
      }
      if (request.method === 'OPTIONS') {
        const requestedHeaders = String(request.headers['access-control-request-headers'] ?? '').toLowerCase().split(',').map(value => value.trim()).filter(Boolean);
        if (!methods.includes(String(request.headers['access-control-request-method'])) || requestedHeaders.some(header => !headers.includes(header))) {
          response.writeHead(403, { ...baseSecurityHeaders, 'Content-Type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ error: { code: 'cors_preflight_denied', message: 'This preflight request is not allowed.' } }));
          return;
        }
        response.writeHead(204, {
          ...baseSecurityHeaders,
          'Access-Control-Allow-Origin': origin,
          'Access-Control-Expose-Headers': 'Retry-After, Content-Disposition, WWW-Authenticate',
          'Access-Control-Allow-Methods': methods.join(', '),
          'Access-Control-Allow-Headers': headers.join(', '),
          'Access-Control-Max-Age': '600',
        });
        response.end();
        return;
      }
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Access-Control-Expose-Headers', 'Retry-After, Content-Disposition, WWW-Authenticate');
    }
    return handler(request, response);
  };
}
