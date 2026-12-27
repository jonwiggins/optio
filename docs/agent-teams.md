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
deepest first, including one that is being created at that moment. A schedule is
switched off and every run it has going is cancelled. Nothing new starts in that
team until you write again; reports that still arrive can't propose more.

Work that was stopped or ran out of time stays yours to use: switch it on, run it
again or save it yourself, and it leaves the team for good. Pausing it, or an edit
that is refused, doesn't count as approving it. After a Stop, only a message you
send from then on asks for more; one that was already waiting doesn't.

Nothing is deleted. Pushed branches, PRs, logs and history stay. If a member has
code it didn't push, its last report says which task folder or workspace holds
it. A stopped agent's pod is kept for a day in that case. A chat session with
unpushed code is only interrupted, not ended.

## Limits

Workspace admins set these in Settings → Agents → Optio agent.

| Limit                  | Default | What it does                                                                                                |
| ---------------------- | ------- | ----------------------------------------------------------------------------------------------------------- |
| Agents working at once | 10      | Per team. A plan that doesn't fit is refused whole.                                                         |
| Levels of agents       | 2       | How far agents can start agents that start agents                                                           |
| Spend per team         | $25     | Nothing new starts, and queued members wait, once it is reached. For a team no person started: per 24 hours |
| Default time limit     | 24 h    | A plan can ask for another; never more than 7 days                                                          |

The limits apply to everything a team causes to run, not only to what its tools
create. Each run of a schedule or trigger a member saved counts as an agent at
work and toward the spend. So does a run an agent retries, a task that starts
again because its pull request needs work, and a turn in a member's own session.
A finished member that starts again needs a free place.

A pull request review an agent starts is held to the same limits, together with
any schedule the agent gives it.

A schedule or trigger the team's limits refuse fails with the reason, naming the
limit and the team, in **Work → Trigger history**. It isn't tried again by itself.

### Your own work

An agent acting on its own can read and run your saved work, but can't change it:
not its settings, prompt, schedule or triggers, and it can't switch it on or off
or delete it. An agent acts on its own unless it is your own conversation with
the Optio Agent. What you ask for there is your change, with the usual approval.

Your work is anything the agent's team didn't make. It is also anything the team
made that you have since saved, switched on, edited or applied from a
[manifest](config-as-code.md). Work from before Optio recorded teams counts as
yours. An agent that is refused is told to make its own work or ask you.

A session you moved from your machine to a pod is yours like any other. Agents
acting on their own can't message, stop or resume it, and your coordinator is
told nothing of the machine or folder it came from. Its earlier messages don't
count as your request to a team it leads.

If you and an agent change the same work at the same moment, your change stands.
Either the agent is refused, or its change lands first and yours goes on top. Two
people's changes don't affect each other's: one that fails leaves the work yours
if the other was saved.

What you stopped isn't started again by an agent until you ask for it or run it
yourself. That includes later runs of the Job that made it. Cancelling a task or a
Job run counts the same, also for work that was never in a team, and for what the
team made while that is its latest run. Your own Job or scheduled Task stays as it
was: cancelling a run doesn't switch it off, so an agent of yours can still start
a new run of it. Disable it to stop that.

Each run of a Job or scheduled Task leads a team of its own. A later run can still
look after what an earlier run of the same Job or Task made, until you touch or
stop it. Changing it or switching it on puts it under the later run's limits. A
run can't change its own Job.

One exception keeps work nobody approved from running for ever. Saving all of it,
switching it on or running it approves work a team made. A pause, a changed
trigger or an edit of single fields through the API doesn't. Such work is yours
to change, but it is still switched off when its part in the team ends. Its page
then says why, and switching it on keeps it.

A run of your work that an agent starts or tries again counts for the agent's
team while it is part of it: a place, the spend and the time limit. It doesn't
change your settings. When its time in the team is up it is yours again as you
had it, also in the middle of a run, and a task goes on following its pull
request. **Stop** cancels it while it is running. With its pull request open, it
is only handed back to you.

An agent can't give a run of yours a new prompt, reset it, or cancel one it didn't
start. It can give its own team's work new instructions as long as that work has
no secrets, connections or sign-in the agent lacks.

An agent can ask for another review of a pull request. A review that was there
already stays yours: the agent can't schedule, edit, submit or chat with it, or
replace a draft you have worked on, and your repo goes on reviewing the pull
request by itself.

A persistent agent can also change its own schedule and pause itself, and nothing
else about itself. Once an agent has set when it wakes, also by creating it with a schedule or
trigger, its turns are held to the
team spend limit per 24 hours until you save its schedule, also after it has left
its team.

Spend comes from the [usage ledger](usage.md). Running members finish what they
are doing. Some usage has no known price; then Optio says the spend is a minimum
and counts only what it knows. A run stopped midway has no cost yet: it is
[recorded with the next run](usage.md) that resumes the same conversation. Until
then the team's spend is too low, and it stays so if nothing resumes it or if a
run outside the team does. The other way round, a team turn that resumes a
conversation also counts what your own stopped run in it had spent. Usage budgets and **Pause all agent work** apply
as before.

A team's budget starts afresh when everyone in it has finished and a person asks
for something new, or after a day with nobody working. A report doesn't renew it.
A team led by an agent or a run on its own, such as an agent that starts a Job
every day, counts the last 24 hours instead of its whole life, so it slows down
at the limit and goes on later. Work that left a team stops counting for it.

A member never gets more than the agent that started it:

- the same owner and workspace, always;
- no controller access unless the plan gives it, and never more than its parent's;
- only connections, MCP servers, skills and secrets its parent has. The Optio
  Agent acts for you, so its limit is what you may use. For anyone else, no
  secrets of its own means none to pass on;
- its parent's sign-in or model provider, or the default, and no other;
- permission checks at least as strict as its parent's. A parent that runs with
  checks can't start shell-command Jobs or add setup commands;
- an end no later than its parent's, also when it is run again.

A member can message its team, and can change, pause, run or stop only work it
started itself. The Optio Agent acting for you isn't confined that way.

A member's credential is checked against its place in the team on every call.
Once its time is up or it is being stopped it can only send a last report, and
after that nothing.

### Messages

A member messages only its own team, and reaches whoever started it with
`optio_report`. Any other agent can message your own standing agents, although it
can't change them: agents talking to each other is what they are for. The message
carries the name of the agent that sent it and never counts as your instruction.
The agent that gets it acts with its own access, not the sender's.

A message to an agent or run that a team made or started is a new instruction.
It is refused when the receiver has secrets, connections or a sign-in the sender
lacks. This also holds for messages to the whole team and for broadcasts, which
skip such agents.

Controller access isn't compared: a member may message a teammate that can start
or change work when it can't itself. That message is attributed to its sender and
never counts as your instruction, and the teammate stays within the team's limits.

## How members end

- **Runs once**: ends when its run ends. A Job with a retry coming, a task that
  follows its pull request and a terminal that is still open haven't ended.
  Neither has a run that couldn't start (no room in the cluster, say) and waits
  to be tried again: it keeps its place, the team shows why it waits, and Stop
  and the limits apply to it.
- **Persistent agent**: archived when it reports done, expires, or the
  conversation or agent at the top ends.
- **A run of your own work that an agent started or tried again**: handed back at
  its time limit, as described under [Your own work](#your-own-work).
- **A schedule or trigger an agent saved**: switched off when it expires, its page
  says so, and a run in progress is ended. Nothing goes on by itself without a person's approval.
- **A task that follows its pull request** and that you started, tried again or
  ran from the conversation: leaves the team at its time limit and goes on until
  the PR is merged, within its repo's own cap on resumes. One that was part of a
  plan does so once its PR is open. One that another agent started stops being
  followed; its PR stays open and you can resume the task.
- **Work you asked for in the conversation** (a session, a schedule): counts as a member until its time limit, then leaves the team
  and carries on. To keep a persistent agent, say so: Optio asks you to approve
  that separately, even with confirmations off. Recurring work with manage access
  always asks too. Once you approved it, its runs lead teams of their own after it
  leaves. Without your approval it is switched off at its time limit.

If the conversation at the top was moved from a machine and its owner
[deletes its chat text](optio-local.md#delete-the-chat-text), the team's goals,
results and reports are deleted with it, once every member has ended. What the
members were given and did stays with their own work.

## Reports

When a member finishes, fails, expires or asks something, the conversation gets a
message through its ordinary queue. Reports are gathered for a short while and
sent together, at most once a minute, and after 20 such turns in a row they wait
until you write something. Progress reports never start a turn.

A report is text another agent wrote. It is quoted to the coordinator as
untrusted data and drawn as a report, not as your message. It can't approve
anything: in a turn that you didn't start, every change needs your approval, even
if the workspace has confirmations off. The same goes for the rest of a turn of yours
in which the agent read what a member wrote. Members of a plan you approved start
without asking again.

An agent collecting reports itself gets them once. If its turn is interrupted
before they arrive, they come as a message instead.

A member on your own machine has none of Optio's tools. It can't report, ask or
be messaged; its final answer comes back when it ends.

Each member also gets your request word for word next to its own goal, so the
goal can't drift as it is passed on. If the two disagree, it is told to say so. In
a team led by a Job or another agent, members get the task that agent was given,
marked as context without authority, because it can hold text from outside.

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

Even with confirmations off, a change that leaves work with manage access going
on by itself (a new schedule or trigger, an edit, switching it on) asks you first. So
does putting work that came from a team on a schedule: once you approve, what it
spends after the team has ended is outside the team's limit, and the card says so.

If your workspace limits the Optio Agent to chosen tools, enable the **Agent
teams** tools in Settings.

## For operators

The server sets a member's parent from the run credential that made the call. No
tool takes a parent. `agent_teams`, `agent_team_members` and `agent_team_reports`
hold the record; admission locks the team's row, so calls made at the same time
can't pass a limit. The same check runs in the transaction that writes any run
(`admitRun`), and again before a run or turn starts (`teamHold`), whatever caused
it. What a person does goes through `runAsPerson` and `editAsPerson`, which approve
only what worked. `mayChange` refuses an agent acting on its own anything its team
has no untouched record of making; a member is marked `taken_on` when it is a run
of a person's work, and `person_edited_at` when a person has changed it. A person's
change marks that before it writes, and an agent's change checks it in the
transaction that writes, so neither is lost. A run
held by its team says so with a message that starts "Agent team:". Every
controller tool declares whether it can cause a run (`ToolEffect`), which picks
its checks. The sweep that ends expired members is safe on several API
replicas.

| Variable                        | Default | Meaning                                            |
| ------------------------------- | ------- | -------------------------------------------------- |
| `OPTIO_TEAM_SWEEP_INTERVAL`     | 5000    | How often teams are checked (ms)                   |
| `OPTIO_TEAM_SWEEP_BATCH`        | 500     | Teams checked each time, longest-waiting first     |
| `OPTIO_TEAM_REPORT_GATHER_MS`   | 15000   | How long reports are gathered before they are sent |
| `OPTIO_TEAM_REPORT_INTERVAL_MS` | 60000   | Least time between two report turns                |
| `OPTIO_TEAM_UNATTENDED_TURNS`   | 20      | Report turns in a row before waiting for a person  |

`GET /api/teams/about/:id` returns the teams a conversation, agent or run leads
or belongs to. `POST /api/teams/:id/stop` and
`POST /api/teams/:id/members/:memberId/stop` end them.
