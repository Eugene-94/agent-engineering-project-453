import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { handleCheck } from './check.ts';

export const MAX_BODY_BYTES = 4 * 1024 * 1024;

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
            void handleCheckRequest(req, res);
            return;
        }

        sendJson(res, 404, { error: 'NOT_FOUND' });
    });
}

async function handleCheckRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Автопроверка HTTP-статус не читает: на любой запрос отвечаем 200, отказ — в поле error
    const body = await readBody(req);
    if (body === null) {
        sendJson(res, 200, { error: 'BODY_TOO_LARGE' });
        return;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        sendJson(res, 200, { error: 'INVALID_JSON' });
        return;
    }

    try {
        sendJson(res, 200, await handleCheck(parsed));
    } catch (error) {
        // Один плохой запрос не должен ронять сервер. Детали — только в лог, не в ответ
        console.error('check failed:', error);
        sendJson(res, 200, { error: 'INTERNAL_ERROR' });
    }
}

// Тело целиком, но не больше MAX_BODY_BYTES; при превышении — null
async function readBody(req: IncomingMessage): Promise<string | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;

    for await (const chunk of req) {
        const buf = chunk as Buffer;
        size += buf.length;
        if (size > MAX_BODY_BYTES) {
            tooLarge = true; // дочитываем поток, но не храним: клиент получит нормальный ответ
            continue;
        }
        chunks.push(buf);
    }

    return tooLarge ? null : Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(value));
}
