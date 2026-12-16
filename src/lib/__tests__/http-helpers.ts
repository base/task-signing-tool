import http from 'http';

export type JsonRpcPayload = {
  id: number;
  method: string;
  params: unknown[];
};

export type TestHttpServer = {
  url: string;
  close: () => Promise<void>;
};

export async function startTestServer(handler: http.RequestListener): Promise<TestHttpServer> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local test HTTP server');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

export async function startJsonRpcServer(
  handler: (payload: JsonRpcPayload, res: http.ServerResponse) => void
): Promise<TestHttpServer> {
  return startTestServer((req, res) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body) as JsonRpcPayload;
      handler(parsed, res);
    });
  });
}
