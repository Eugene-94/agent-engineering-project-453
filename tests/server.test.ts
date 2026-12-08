// server.test.js
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createApp } from '../src/app.ts';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createApp();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('HTTP server', () => {
  it('GET /health → 200 OK', async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('OK');
  });

  it('POST /check → 200 UNKNOWN_OPERATION', async () => {
    const res = await fetch(`${baseUrl}/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operation: 'whatever' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(await res.json()).toEqual({ error: 'UNKNOWN_OPERATION' });
  });

  const check = async (body: string) => {
    const res = await fetch(`${baseUrl}/check`, { method: 'POST', body });
    expect(res.status).toBe(200);
    return res.json();
  };

  it('POST /check: не-JSON → INVALID_JSON', async () => {
    expect(await check('{oops')).toEqual({ error: 'INVALID_JSON' });
  });

  it('POST /check: не объект → INVALID_REQUEST', async () => {
    expect(await check('[1,2]')).toEqual({ error: 'INVALID_REQUEST' });
  });

  it('POST /check: тело больше 4 МБ → BODY_TOO_LARGE', async () => {
    const big = JSON.stringify({ operation: 'ingest', events: 'x'.repeat(4 * 1024 * 1024) });
    expect(await check(big)).toEqual({ error: 'BODY_TOO_LARGE' });
  });

  it('POST /check ingest: поля плоско, ответ без обёртки', async () => {
    const event = {
      event_id: 'e1',
      tags: { route: '/api/search' },
      exception: { values: [{ type: 'Error', value: 'boom',
        stacktrace: { frames: [{ filename: '/app/src/search.ts', function: 'searchProducts', in_app: true }] } }] },
    };
    const result = await check(JSON.stringify({ operation: 'ingest', events: JSON.stringify(event) }));

    expect(result.rejected).toEqual([]);
    expect(result.incidents).toHaveLength(1);
    expect(result.incidents[0].route).toBe('/api/search');
  });

  it('POST /check ingest без events → INVALID_INPUT', async () => {
    expect(await check(JSON.stringify({ operation: 'ingest' }))).toEqual({ error: 'INVALID_INPUT' });
  });

  it('POST /check tools без calls → INVALID_INPUT', async () => {
    const body = JSON.stringify({ operation: 'tools', repository: { files: {} }, event: { event_id: 'e1' } });
    expect(await check(body)).toEqual({ error: 'INVALID_INPUT' });
  });

  describe('POST /check investigate', () => {
    const event = {
      event_id: 'e1',
      tags: { route: '/api/search' },
      exception: { values: [{ type: 'Error', stacktrace: { frames: [{ filename: '/app/src/search.ts', function: 'search', in_app: true }] } }] },
    };
    const loop = { calls: [{ id: 'c1', name: 'read_event', arguments: {} }] };
    const body = (extra: Record<string, unknown> = {}) =>
      JSON.stringify({
        operation: 'investigate',
        repository: { files: { 'src/search.ts': 'export const search = () => [];\n' } },
        event,
        model: { provider: 'scripted', replies: [loop] },
        ...extra,
      });

    it('поля плоско, ответ — результат этапа с mode', async () => {
      const result = await check(body({ config: { maxToolCalls: 2 } }));
      expect(result).toMatchObject({ mode: 'mock', stop: 'TOOL_BUDGET', calls: 2 });
    });

    it('без model → INVALID_INPUT', async () => {
      expect(await check(body({ model: undefined }))).toEqual({ error: 'INVALID_INPUT' });
    });

    it('неизвестный provider → INVALID_INPUT', async () => {
      expect(await check(body({ model: { provider: 'foo' } }))).toEqual({ error: 'INVALID_INPUT' });
    });

    it('scripted без replies → INVALID_INPUT', async () => {
      expect(await check(body({ model: { provider: 'scripted' } }))).toEqual({ error: 'INVALID_INPUT' });
    });
  });

  it('POST /check publish_issue: без github → INVALID_INPUT', async () => {
    const body = JSON.stringify({ operation: 'publish_issue', report: {}, evidence: [], incidentKey: 'k1' });
    expect(await check(body)).toEqual({ error: 'INVALID_INPUT' });
  });

  it('POST /check publish_issue: шаблон курса → GITHUB_TARGET_DENIED', async () => {
    const body = JSON.stringify({
      operation: 'publish_issue',
      report: {},
      evidence: [],
      incidentKey: 'k1',
      github: { repository: 'hexlet-components/incident-lab' },
    });
    expect(await check(body)).toEqual({ error: 'GITHUB_TARGET_DENIED' });
  });

  describe('POST /check run', () => {
    const input = (extra: Record<string, unknown> = {}) => ({
      repository: { files: { 'src/search.ts': 'export const search = () => [];\n' } },
      event: {
        event_id: 'e1',
        tags: { route: '/api/search' },
        exception: { values: [{ type: 'Error', stacktrace: { frames: [{ filename: '/app/src/search.ts', function: 'search', in_app: true }] } }] },
      },
      model: { provider: 'scripted', replies: [{ calls: [{ id: 'c1', name: 'read_event', arguments: {} }] }] },
      config: { maxToolCalls: 2 },
      phase: 'investigate',
      ...extra,
    });

    it('поля во вложенном input, ответ — Run', async () => {
      const result = await check(JSON.stringify({ operation: 'run', input: input() }));
      expect(result).toMatchObject({ mode: 'mock', stop: 'TOOL_BUDGET', investigation: { calls: 2 } });
    });

    it('поля плоско (без input) → INVALID_INPUT', async () => {
      expect(await check(JSON.stringify({ operation: 'run', ...input() }))).toEqual({ error: 'INVALID_INPUT' });
    });

    it.each(['src/app.json', '../state.json', '/etc/state.json', 'var/state.txt'])(
      'statePath %s вне var/ и tmp → INVALID_INPUT',
      async (statePath) => {
        expect(await check(JSON.stringify({ operation: 'run', input: input({ statePath }) }))).toEqual({
          error: 'INVALID_INPUT',
        });
      },
    );

    it('неизвестная phase → INVALID_INPUT', async () => {
      expect(await check(JSON.stringify({ operation: 'run', input: input({ phase: 'deploy' }) }))).toEqual({
        error: 'INVALID_INPUT',
      });
    });
  });

  it('неизвестный путь → 404', async () => {
    const res = await fetch(`${baseUrl}/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'NOT_FOUND' });
  });
});