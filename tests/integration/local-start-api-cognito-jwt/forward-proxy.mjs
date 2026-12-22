// Must really forward: with JWKS unreachable the verifier passes every token, making the test
// vacuous.
import http from 'node:http';
import fs from 'node:fs';

const logFile = process.argv[2];
if (!logFile) {
  console.error('usage: node forward-proxy.mjs <log-file> [<host>=<host:port> ...]');
  process.exit(1);
}

const hostMap = new Map();
for (const spec of process.argv.slice(3)) {
  const eq = spec.indexOf('=');
  if (eq < 0) {
    console.error(`bad mapping '${spec}': expected <host>=<host:port>`);
    process.exit(1);
  }
  const from = spec.slice(0, eq);
  const [hostname, port] = spec.slice(eq + 1).split(':');
  if (!from || !hostname || !port) {
    console.error(`bad mapping '${spec}': expected <host>=<host:port>`);
    process.exit(1);
  }
  hostMap.set(from, { hostname, port });
}

const server = http.createServer((req, res) => {
  fs.appendFileSync(logFile, `${req.method} ${req.url}\n`);
  let target;
  try {
    target = new URL(req.url);
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('not an absolute-form proxy request');
    return;
  }
  const mapped = hostMap.get(target.host) ?? hostMap.get(target.hostname);
  const upstream = http.request(
    {
      hostname: mapped ? mapped.hostname : target.hostname,
      port: mapped ? mapped.port : target.port || 80,
      path: `${target.pathname}${target.search}`,
      method: req.method,
      headers: { ...req.headers, host: target.host },
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      // `pipe` does not forward source errors, and an unhandled `error` on `up` kills the proxy.
      up.on('error', () => res.destroy());
      up.pipe(res);
    }
  );
  upstream.on('error', (err) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(502, { 'content-type': 'text/plain' });
    res.end(`upstream error: ${err.message}`);
  });
  req.on('error', () => upstream.destroy());
  res.on('error', () => upstream.destroy());
  req.pipe(upstream);
});

server.on('connect', (req, socket) => {
  fs.appendFileSync(logFile, `CONNECT ${req.url}\n`);
  socket.end('HTTP/1.1 501 Not Implemented\r\n\r\n');
});

server.on('clientError', (_err, socket) => socket.destroy());

server.listen(0, '127.0.0.1', () => {
  console.log(String(server.address().port));
});
