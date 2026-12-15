import { afterEach, describe, expect, it } from '@jest/globals';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';

function extractNonce(csp: string | null): string | null {
  if (!csp) return null;
  const match = /'nonce-([^']+)'/.exec(csp);
  return match ? match[1] : null;
}

function makeRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; omitHost?: boolean } = {}
): NextRequest {
  const parsed = new URL(url);
  const headers: Record<string, string> = options.omitHost ? {} : { host: parsed.host };
  Object.assign(headers, options.headers);
  return new NextRequest(url, {
    method: options.method ?? 'GET',
    headers,
  });
}

describe('proxy CSP and loopback security', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    (process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv;
  });

  function setNodeEnv(value: string) {
    (process.env as Record<string, string | undefined>).NODE_ENV = value;
  }

  describe('Content-Security-Policy', () => {
    it('emits strict nonce CSP in production and forwards it to the renderer', () => {
      setNodeEnv('production');

      const response = proxy(makeRequest('http://127.0.0.1:3000/'));
      const csp = response.headers.get('Content-Security-Policy');
      const nonce = extractNonce(csp);

      expect(response.status).toBe(200);
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(csp).toBe(response.headers.get('x-middleware-request-content-security-policy'));
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain(`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`);
      expect(csp).toContain("style-src 'self'");
      expect(csp).toContain("connect-src 'self'");
      expect(csp).toContain("img-src 'self' data:");
      expect(csp).toContain("font-src 'self'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'self'");
      expect(csp).toContain("form-action 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toContain('unsafe-inline');
      expect(csp).not.toContain('unsafe-eval');
      expect(csp).not.toContain('upgrade-insecure-requests');
    });

    it('generates a distinct nonce per request', () => {
      setNodeEnv('production');

      const firstNonce = extractNonce(
        proxy(makeRequest('http://127.0.0.1:3000/')).headers.get('Content-Security-Policy')
      );
      const secondNonce = extractNonce(
        proxy(makeRequest('http://127.0.0.1:3000/')).headers.get('Content-Security-Policy')
      );

      expect(firstNonce).toBeTruthy();
      expect(secondNonce).toBeTruthy();
      expect(firstNonce).not.toBe(secondNonce);
    });

    it('keeps per-request script nonces in development while allowing eval and inline styles', () => {
      setNodeEnv('development');

      const response = proxy(makeRequest('http://127.0.0.1:3000/'));
      const csp = response.headers.get('Content-Security-Policy');
      const nonce = extractNonce(csp);

      expect(response.status).toBe(200);
      expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
      expect(csp).toContain(`script-src 'self' 'nonce-${nonce}' 'strict-dynamic' 'unsafe-eval'`);
      expect(csp).toContain("style-src 'self' 'unsafe-inline'");
      expect(csp).toContain("connect-src 'self' ws://127.0.0.1:* ws://localhost:* ws://[::1]:*");
      expect(csp).not.toContain('upgrade-insecure-requests');
    });
  });

  describe('Host header (DNS rebinding protection)', () => {
    it.each(['127.0.0.1:3000', '127.0.0.1', 'localhost:3000', 'LOCALHOST:3000', '[::1]:3000'])(
      'allows loopback Host %s',
      host => {
        setNodeEnv('production');
        const response = proxy(makeRequest('http://127.0.0.1:3000/', { headers: { host } }));
        expect(response.status).toBe(200);
      }
    );

    it.each([
      'evil.example:3000',
      '127.0.0.1.evil.example:3000',
      'localhost.evil.example:3000',
      'sub.localhost:3000',
      '0.0.0.0:3000',
      '127.0.0.1:0',
      '127.0.0.1:03000',
      '127.0.0.1:70000',
      '127.0.0.1:3000, evil.example',
    ])('rejects non-loopback or malformed Host %s', host => {
      setNodeEnv('production');
      const response = proxy(makeRequest('http://127.0.0.1:3000/', { headers: { host } }));
      expect(response.status).toBe(403);
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
      expect(response.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    });

    it('rejects requests missing the Host header', () => {
      setNodeEnv('production');
      const response = proxy(makeRequest('http://127.0.0.1:3000/', { omitHost: true }));
      expect(response.status).toBe(403);
    });
  });

  describe('Origin and Sec-Fetch-Site (cross-origin / CSRF protection)', () => {
    it('allows same-origin POST to API routes', () => {
      setNodeEnv('production');
      const response = proxy(
        makeRequest('http://127.0.0.1:3000/api/sign', {
          method: 'POST',
          headers: {
            origin: 'http://127.0.0.1:3000',
            'sec-fetch-site': 'same-origin',
          },
        })
      );
      expect(response.status).toBe(200);
    });

    it('normalizes Host case and default HTTP port when matching Origin', () => {
      setNodeEnv('production');
      const uppercaseHost = proxy(
        makeRequest('http://127.0.0.1:3000/api/sign', {
          method: 'POST',
          headers: {
            host: 'LOCALHOST:3000',
            origin: 'http://localhost:3000',
            'sec-fetch-site': 'same-origin',
          },
        })
      );
      expect(uppercaseHost.status).toBe(200);

      const defaultPort = proxy(
        makeRequest('http://127.0.0.1/api/sign', {
          method: 'POST',
          headers: {
            host: '127.0.0.1:80',
            origin: 'http://127.0.0.1',
            'sec-fetch-site': 'same-origin',
          },
        })
      );
      expect(defaultPort.status).toBe(200);
    });

    it.each(['GET', 'OPTIONS'])(
      'rejects cross-origin Origin header on safe %s requests',
      method => {
        setNodeEnv('production');
        const response = proxy(
          makeRequest('http://127.0.0.1:3000/api/sign', {
            method,
            headers: { origin: 'https://evil.example' },
          })
        );
        expect(response.status).toBe(403);
      }
    );

    it.each(['PUT', 'PATCH', 'DELETE'])(
      'requires matching Origin on state-changing %s requests',
      method => {
        setNodeEnv('production');
        const missingOrigin = proxy(makeRequest('http://127.0.0.1:3000/api/sign', { method }));
        expect(missingOrigin.status).toBe(403);
      }
    );

    it('rejects state-changing requests missing Origin', () => {
      setNodeEnv('production');
      const response = proxy(
        makeRequest('http://127.0.0.1:3000/api/sign', {
          method: 'POST',
          headers: { 'sec-fetch-site': 'same-origin' },
        })
      );
      expect(response.status).toBe(403);
    });

    it.each([
      'https://evil.example',
      'http://evil.example:3000',
      'http://127.0.0.1:8080',
      'http://localhost:3000',
      'https://127.0.0.1:3000',
      'http://127.0.0.1:3000/path',
      'null',
      '',
    ])('rejects mismatched or invalid Origin %s', origin => {
      setNodeEnv('production');
      const response = proxy(
        makeRequest('http://127.0.0.1:3000/api/sign', {
          method: 'POST',
          headers: { origin },
        })
      );
      expect(response.status).toBe(403);
    });

    it('rejects cross-site and same-site (other port) Sec-Fetch-Site on API routes', () => {
      setNodeEnv('production');

      for (const fetchSite of ['cross-site', 'same-site']) {
        const getResp = proxy(
          makeRequest('http://127.0.0.1:3000/api/upgrades?readyToSign=true', {
            headers: { 'sec-fetch-site': fetchSite },
          })
        );
        expect(getResp.status).toBe(403);

        const postResp = proxy(
          makeRequest('http://127.0.0.1:3000/api/sign', {
            method: 'POST',
            headers: {
              origin: 'http://127.0.0.1:3000',
              'sec-fetch-site': fetchSite,
            },
          })
        );
        expect(postResp.status).toBe(403);
      }
    });

    it('allows top-level document navigation to / but blocks cross-site subresource/iframe loads', () => {
      setNodeEnv('production');

      const navigation = proxy(
        makeRequest('http://127.0.0.1:3000/', {
          headers: {
            'sec-fetch-site': 'cross-site',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-dest': 'document',
          },
        })
      );
      expect(navigation.status).toBe(200);

      const iframe = proxy(
        makeRequest('http://127.0.0.1:3000/', {
          headers: {
            'sec-fetch-site': 'cross-site',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-dest': 'iframe',
          },
        })
      );
      expect(iframe.status).toBe(403);

      const subresource = proxy(
        makeRequest('http://127.0.0.1:3000/', {
          headers: {
            'sec-fetch-site': 'cross-site',
            'sec-fetch-mode': 'no-cors',
            'sec-fetch-dest': 'script',
          },
        })
      );
      expect(subresource.status).toBe(403);
    });
  });

  describe('static asset paths', () => {
    it.each(['/_next/static/chunks/app.js', '/favicon.png', '/favicon.ico'])(
      'enforces Host and Sec-Fetch-Site on %s while skipping CSP nonce generation',
      path => {
        setNodeEnv('production');

        const sameOrigin = proxy(
          makeRequest(`http://127.0.0.1:3000${path}`, {
            headers: { 'sec-fetch-site': 'same-origin' },
          })
        );
        expect(sameOrigin.status).toBe(200);
        expect(sameOrigin.headers.get('Content-Security-Policy')).toBeNull();

        const badHost = proxy(
          makeRequest(`http://127.0.0.1:3000${path}`, {
            headers: { host: 'evil.example:3000' },
          })
        );
        expect(badHost.status).toBe(403);

        const crossSite = proxy(
          makeRequest(`http://127.0.0.1:3000${path}`, {
            headers: {
              'sec-fetch-site': 'cross-site',
              'sec-fetch-mode': 'no-cors',
              'sec-fetch-dest': 'image',
            },
          })
        );
        expect(crossSite.status).toBe(403);
      }
    );
  });
});
