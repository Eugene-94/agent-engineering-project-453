import { createServer, Server } from 'node:http';

export function createApp(): Server {
    return createServer((req, res) => {
        const { method, url } = req;

        // GET /health
        if (method === 'GET' && url === '/health') {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('OK');
            return;
        }

        // POST /check
        if (method === 'POST' && url === '/check') {
            let body = '';
            req.on('data', chunk => { body += chunk; });
            req.on('end', () => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'UNKNOWN_OPERATION' }));
            });
            return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'NOT_FOUND' }));
    });
}
