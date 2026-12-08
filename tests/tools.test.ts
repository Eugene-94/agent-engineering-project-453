import { describe, it, expect, beforeAll } from 'vitest';
import type { SdkEvent } from '../src/types.ts';
import { readFileSync } from 'node:fs';
import { buildIncidentKey } from '../src/incident.ts';
import { readEvent } from '../src/tools/event-reader.ts';

const events: SdkEvent[] = [];

beforeAll(() => {
  const eventsContent = readFileSync('tests/fixtures/events.jsonl', 'utf8')
    .split('\n')
    .filter(Boolean);

  eventsContent.forEach(event => {
    events.push(JSON.parse(event));
  });
});

describe('incident keys cases', () => {
    it('должен объединять одинаковые проблемы по ключам', () => {
        const keys = new Set<string>();

        events.forEach(event => {
            keys.add(buildIncidentKey(event));
        })

        expect(keys.size).toBe(3);
    });

    it('все события поиска дают один ключ', () => {
        const keys = new Set<string>();

        events.forEach(event => {
            if (event.tags?.route === '/api/search') {
                keys.add(buildIncidentKey(event));
            }
        });

        expect(keys.size).toBe(1);
    })
});

describe('event reader cases', () => {
    it('id событий должны формироваться без пробелов', () => {
        const evt = events[0]!;

        const result = readEvent(evt);
        expect(result).toEqual({
            ok: true,
            data: evt,
            evidence: [{ id: `event:${evt.event_id}`, kind: 'event', value: evt }],
        });
    })
})
