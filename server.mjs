
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import handler from './api/index.mjs';

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '127.0.0.1';

const page = new URL('./index.html', import.meta.url);

const server = createServer(async (req, res) => {
  const url = new URL(
    req.url,
    `http://${req.headers.host || 'localhost'}`
  );

  // Serve frontend
  if (req.method === 'GET' && url.pathname === '/') {
    try {
      const html = readFileSync(page);

      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store'
      });

      return res.end(html);
    } catch (error) {
      console.error('Frontend error:', error);

      res.writeHead(500);
      return res.end('Unable to load frontend.');
    }
  }

  // Forward API requests to the same handler used by Vercel.
  if (
    ['/tickets', '/claim', '/resolve'].includes(url.pathname)
  ) {
    return handler(req, res);
  }

  res.writeHead(404, {
    'Content-Type': 'application/json'
  });

  res.end(JSON.stringify({
    error: 'Route not found.'
  }));
});

server.listen(PORT, HOST, () => {
  console.log(
    `Campus Help Desk running at http://${HOST}:${PORT}`
  );
});

process.on('SIGINT', () => {
  server.close(() => process.exit(0));
});

process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
});
