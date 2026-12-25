# Agent teams

An agent that can manage work can start other agents. Optio records who started
what, limits it, shows it to you as a tree, and ends it. This applies to the
Optio Agent and to any other agent with **manage** access to the
[controller MCP](controller-mcp.md).

Ask the Optio Agent for something with parts that can go on at the same time. It
proposes one plan: each member's role, goal, agent, place, time limit and how you
will both know it is finished. You approve the plan on one card. The members
work, their reports come back to the conversation, and the Optio Agent tells you
what they found.

## See and stop a team

**Team** appears on the conversation, on every member's page and in the Optio
Agent panel. It shows each member's role, state, goal, latest report, spend, who
started it and when it expires. Work lists "started by" on every member. Work a
person started, and work from before this feature, shows nothing.

**Stop** ends a member and everything it started. **Stop team** ends them all,
deepest first, including one that is being created at that moment. Nothing new
starts in that team until you ask again.

Nothing is deleted. Pushed branches, PRs, logs and history stay. If a member has
code it didn't push, its last report says which task folder or workspace holds
it. A stopped agent's pod is kept for a day in that case. A chat session with
unpushed code is only interrupted, not ended.

## Limits

Workspace admins set these in Settings → Agents → Optio agent.

| Limit                  | Default | What it does                                                    |
| ---------------------- | ------- | --------------------------------------------------------------- |
| Agents working at once | 10      | Per team. A plan that doesn't fit is refused whole.             |
| Levels of agents       | 2       | How far agents can start agents that start agents               |
| Spend per team         | $25     | Nothing new starts, and queued members wait, once it is reached |
| Default time limit     | 24 h    | A plan can ask for another; never more than 7 days              |

Spend comes from the [usage ledger](usage.md). Running members finish what they
are doing. Some usage has no known price; then Optio says the spend is a minimum
and counts only what it knows. Usage budgets and **Pause all agent work** apply
as before.

A team's budget starts afresh when everyone in it has finished and a person asks
for something new, or after a day with nobody working. A report doesn't renew it.

A member never gets more than the agent that started it:

- the same owner and workspace, always;
- no controller access unless the plan gives it, and never more than its parent's;
- only connections, MCP servers, skills and secrets its parent has. The Optio
  Agent acts for you, so its limit is what you may use;
- permission checks at least as strict as its parent's;
- an end no later than its parent's.

## How members end

- **Runs once**: ends when its run ends.
- **Persistent agent**: archived when it reports done, expires, or the
  conversation or agent at the top ends.
- **A schedule or trigger an agent saved**: switched off when it expires.
- **Work you asked for in the conversation** (a session, a schedule, a task that
  follows its PR): counts as a member until its time limit, then leaves the team
  and carries on. To keep a persistent agent, say so: Optio asks you to approve
  that separately, even with confirmations off.

## Reports

When a member finishes, fails, expires or asks something, the conversation gets a
message through its ordinary queue. Reports are gathered for a short while and
sent together, at most once a minute, and after 20 such turns in a row they wait
until you write something. Progress reports never start a turn.

A report is text another agent wrote. It is quoted to the coordinator as
untrusted data and drawn as a report, not as your message. It can't approve
anything: in a turn that you didn't start, every change needs your approval, even
if the workspace has confirmations off.

Each member also gets your request word for word next to its own goal, so the
goal can't drift as it is passed on. If the two disagree, it is told to say so.

With confirmations on, one approval covers one plan. Members added later need
their own, and members of the Optio Agent's team can't start others.

## Tools

| Tool                  | Purpose                                                        |
| --------------------- | -------------------------------------------------------------- |
| `optio_start_team`    | Start several members from one plan, approved on one card      |
| `optio_team_status`   | Every member's state, latest report, spend and what blocks it  |
| `optio_message_team`  | Message one member or everyone still working                   |
| `optio_wait_for_team` | Wait up to 45 seconds for new reports, held open on the server |
| `optio_stop_team`     | End one member with everything below it, or the whole team     |
| `optio_report`        | For members: `done`, `question`, `blocked` or `progress`       |

A member without controller access gets `optio_report` and its own
`optio_read_inbox`, and nothing else. `optio_create_work` records a member too.

If your workspace limits the Optio Agent to chosen tools, enable the **Agent
teams** tools in Settings.

## For operators

The server sets a member's parent from the run credential that made the call. No
tool takes a parent. `agent_teams`, `agent_team_members` and `agent_team_reports`
hold the record; admission locks the team's row, so calls made at the same time
can't pass a limit. The sweep that ends expired members is safe on several API
replicas.

| Variable                        | Default | Meaning                                            |
| ------------------------------- | ------- | -------------------------------------------------- |
| `OPTIO_TEAM_SWEEP_INTERVAL`     | 5000    | How often teams are checked (ms)                   |
| `OPTIO_TEAM_REPORT_GATHER_MS`   | 15000   | How long reports are gathered before they are sent |
| `OPTIO_TEAM_REPORT_INTERVAL_MS` | 60000   | Least time between two report turns                |
| `OPTIO_TEAM_UNATTENDED_TURNS`   | 20      | Report turns in a row before waiting for a person  |

`GET /api/teams/about/:id` returns the teams a conversation, agent or run leads
or belongs to. `POST /api/teams/:id/stop` and
`POST /api/teams/:id/members/:memberId/stop` end them.
