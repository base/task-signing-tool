import { afterEach, describe, expect, it } from '@jest/globals';
import { NextRequest } from 'next/server';
import { proxy } from '@/proxy';

describe('proxy security headers and CSP', () => {
  const originalNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    (process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv;
  });

  function setNodeEnv(value: string) {
    (process.env as Record<string, string | undefined>).NODE_ENV = value;
  }

  it('emits strict nonce CSP and security headers in production', () => {
    setNodeEnv('production');

    const response = proxy(new NextRequest('http://127.0.0.1:3000/'));
    const csp = response.headers.get('Content-Security-Policy');
    const forwardedNonce = response.headers.get('x-middleware-request-x-nonce');
    const forwardedCsp = response.headers.get('x-middleware-request-content-security-policy');

    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');

    expect(forwardedNonce).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(csp).toBe(forwardedCsp);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain(`script-src 'self' 'nonce-${forwardedNonce}' 'strict-dynamic'`);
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

  it('generates a distinct nonce per production request', () => {
    setNodeEnv('production');

    const first = proxy(new NextRequest('http://127.0.0.1:3000/'));
    const second = proxy(new NextRequest('http://127.0.0.1:3000/'));

    const firstNonce = first.headers.get('x-middleware-request-x-nonce');
    const secondNonce = second.headers.get('x-middleware-request-x-nonce');

    expect(firstNonce).toBeTruthy();
    expect(secondNonce).toBeTruthy();
    expect(firstNonce).not.toBe(secondNonce);
  });

  it('emits dev-compatible CSP and strips incoming x-nonce in development', () => {
    setNodeEnv('development');

    const response = proxy(
      new NextRequest('http://127.0.0.1:3000/', {
        headers: { 'x-nonce': 'spoofed-nonce' },
      })
    );
    const csp = response.headers.get('Content-Security-Policy');

    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('x-middleware-request-x-nonce')).toBeNull();

    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("script-src 'self' 'unsafe-eval' 'unsafe-inline'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("img-src 'self' data:");
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('nonce-');
    expect(csp).not.toContain('strict-dynamic');
    expect(csp).not.toContain('upgrade-insecure-requests');
  });
});
