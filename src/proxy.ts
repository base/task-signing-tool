import { NextRequest, NextResponse } from 'next/server';

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?$/i;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const STATIC_ASSET_RE = /^\/(?:_next\/static(?:\/|$)|favicon\.(?:png|ico)$)/;

function generateNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString('base64');
}

function parseLoopbackOrigin(hostHeader: string | null): string | null {
  if (!hostHeader) return null;
  const host = hostHeader.trim();
  const match = LOOPBACK_HOST_RE.exec(host);
  if (!match) return null;

  if (match[1] !== undefined) {
    const port = Number(match[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return null;
    }
  }

  return new URL(`http://${host}`).origin;
}

function isExactOriginMatch(originHeader: string, expectedOrigin: string): boolean {
  try {
    const parsed = new URL(originHeader);
    return originHeader === parsed.origin && parsed.origin === expectedOrigin;
  } catch {
    return false;
  }
}

function forbiddenResponse(error: string): NextResponse {
  return NextResponse.json(
    { error },
    {
      status: 403,
      headers: {
        'X-Frame-Options': 'DENY',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Cross-Origin-Opener-Policy': 'same-origin',
      },
    }
  );
}

function validateLoopbackRequest(request: NextRequest): NextResponse | null {
  const expectedOrigin = parseLoopbackOrigin(request.headers.get('host'));
  if (!expectedOrigin) {
    return forbiddenResponse('Forbidden: non-loopback Host header');
  }

  const method = request.method.toUpperCase();
  const isSafeMethod = SAFE_METHODS.has(method);
  const pathname = request.nextUrl.pathname;
  const isApiRoute = pathname === '/api' || pathname.startsWith('/api/');

  const originHeader = request.headers.get('origin');
  if (originHeader !== null) {
    if (!isExactOriginMatch(originHeader, expectedOrigin)) {
      return forbiddenResponse('Forbidden: cross-origin request');
    }
  } else if (!isSafeMethod) {
    return forbiddenResponse('Forbidden: missing Origin header');
  }

  const fetchSite = request.headers.get('sec-fetch-site')?.toLowerCase();
  if (fetchSite) {
    if (!isSafeMethod) {
      if (fetchSite !== 'same-origin') {
        return forbiddenResponse('Forbidden: cross-site request');
      }
    } else if (isApiRoute) {
      if (fetchSite !== 'same-origin' && fetchSite !== 'none') {
        return forbiddenResponse('Forbidden: cross-site API request');
      }
    } else if (fetchSite !== 'same-origin' && fetchSite !== 'none') {
      const fetchMode = request.headers.get('sec-fetch-mode')?.toLowerCase();
      const fetchDest = request.headers.get('sec-fetch-dest')?.toLowerCase();
      const isTopLevelNavigation = fetchMode === 'navigate' && fetchDest === 'document';
      if (!isTopLevelNavigation) {
        return forbiddenResponse('Forbidden: cross-site resource request');
      }
    }
  }

  return null;
}

function buildContentSecurityPolicy(nonce: string, isDev: boolean): string {
  const scriptSrc = `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ''}`;
  const styleSrc = isDev ? "style-src 'self' 'unsafe-inline'" : "style-src 'self'";
  const connectSrc = isDev
    ? "connect-src 'self' ws://127.0.0.1:* ws://localhost:* ws://[::1]:*"
    : "connect-src 'self'";

  return [
    "default-src 'self'",
    scriptSrc,
    styleSrc,
    connectSrc,
    "img-src 'self' data:",
    "font-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export function proxy(request: NextRequest) {
  const rejection = validateLoopbackRequest(request);
  if (rejection) {
    return rejection;
  }

  if (STATIC_ASSET_RE.test(request.nextUrl.pathname)) {
    return NextResponse.next();
  }

  const isDev = process.env.NODE_ENV === 'development';
  const nonce = generateNonce();
  const csp = buildContentSecurityPolicy(nonce, isDev);

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });

  response.headers.set('Content-Security-Policy', csp);
  return response;
}
