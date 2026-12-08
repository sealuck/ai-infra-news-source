import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AssistantUpdate } from '../app/project-agent.js';
import type { AssistantProposal, ProjectAssistantResult } from '../app/project-agent-tools.js';
import { transaction } from '../db/connection.js';

export type SavedProposal = AssistantProposal & {
  state: 'pending' | 'applied' | 'dismissed' | 'expired' | 'failed';
  href?: string;
  error?: string;
};

export type AssistantTurn = {
  id: string;
  question: string;
  result?: ProjectAssistantResult;
  error?: string;
  phase?: 'thinking' | 'writing' | 'stopping' | 'stopped';
  partial?: string;
  proposals?: SavedProposal[];
  tools?: Extract<AssistantUpdate, { type: 'tool' }>[];
};

export const assistantRequestId = (value: unknown): string | undefined => typeof value === 'string'
  && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value) ? value.toLowerCase() : undefined;

export function assistantTurnStore(db: DatabaseSync) {
  let version = randomUUID();
  const put = db.prepare('UPDATE assistant_turn SET payload = ?, running = ? WHERE id = ?');
  const add = db.prepare('INSERT INTO assistant_turn (id, payload, running) VALUES (?, ?, ?)');
  const byId = db.prepare('SELECT payload FROM assistant_turn WHERE id = ?');
  const latest = db.prepare('SELECT payload FROM assistant_turn ORDER BY rowid DESC LIMIT 40');
  const touch = () => { version = randomUUID(); };
  const load = (payload: unknown) => JSON.parse(String(payload)) as AssistantTurn;
  function save(turn: AssistantTurn, running = false) {
    put.run(JSON.stringify(turn), Number(running), turn.id);
    touch();
  }
  transaction(db, () => {
    const interrupted = db.prepare(`SELECT payload, running FROM assistant_turn WHERE running = 1
      OR EXISTS (SELECT 1 FROM json_each(payload, '$.proposals') WHERE json_extract(value, '$.state') = 'pending')`).all();
    for (const row of interrupted) {
      const turn = load(row.payload);
      if (row.running) {
        if (turn.phase === 'stopping') turn.phase = 'stopped';
        else {
          delete turn.phase;
          turn.error = '工作台已重启，上一条任务中断。';
        }
      }
      for (const proposal of turn.proposals ?? []) {
        if (proposal.state === 'pending') proposal.state = 'expired';
      }
      save(turn);
    }
  });
  return {
    get version() { return version; },
    touch,
    save,
    add(turn: AssistantTurn, running = false) {
      add.run(turn.id, JSON.stringify(turn), Number(running));
      touch();
    },
    get(id: string) {
      const row = byId.get(id);
      return row && load(row.payload);
    },
    latest: () => latest.all().reverse().map(row => load(row.payload)),
  };
}
