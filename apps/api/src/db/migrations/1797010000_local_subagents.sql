CREATE TABLE local_subagents (
  terminal_id uuid NOT NULL REFERENCES local_terminals(id) ON DELETE CASCADE,
  agent_id text NOT NULL,
  summary jsonb NOT NULL,
  PRIMARY KEY (terminal_id, agent_id)
);
CREATE TABLE local_subagent_entries (
  terminal_id uuid NOT NULL,
  agent_id text NOT NULL,
  seq integer NOT NULL,
  entry jsonb NOT NULL,
  PRIMARY KEY (terminal_id, agent_id, seq),
  FOREIGN KEY (terminal_id, agent_id) REFERENCES local_subagents(terminal_id, agent_id) ON DELETE CASCADE
);
