import net from 'node:net';
import fs from 'node:fs';

const logFile = process.argv[2];
if (!logFile) {
  console.error('usage: node proxy-recorder.mjs <log-file>');
  process.exit(1);
}

const server = net.createServer((sock) => {
  sock.once('data', (buf) => {
    const line = buf.toString('utf8').split('\r\n')[0];
    fs.appendFileSync(logFile, line + '\n');
    sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
  });
  sock.on('error', () => {});
});

server.listen(0, '127.0.0.1', () => {
  console.log(String(server.address().port));
});
