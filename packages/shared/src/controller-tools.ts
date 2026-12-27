/** Names exposed by the Optio controller MCP, without its optio_ prefix. */
export const CONTROLLER_TOOL_CATEGORIES = [
  {
    name: "Instance (Optio Agent only)",
    tools: [
      {
        name: "plan_instance_update",
        description: "Preview the latest Optio release and upgrade blockers",
      },
      { name: "get_instance_update", description: "Read this installation’s update status" },
    ],
  },
  {
    name: "Discovery",
    tools: [
      { name: "context", description: "Workspace identity and access" },
      { name: "list_work", description: "Find work and sessions" },
      { name: "get_work", description: "Read work details" },
      { name: "list_repos", description: "Find repositories" },
      { name: "list_machines", description: "Find your machines" },
      { name: "list_runs", description: "Read run history" },
      { name: "get_run_logs", description: "Read run logs" },
      { name: "list_subagents", description: "Inspect subagent status and usage in your sessions" },
      { name: "get_subagent_history", description: "Read a subagent’s saved transcript" },
      { name: "get_session_history", description: "Read your session conversations" },
    ],
  },
  {
    name: "Work and schedules",
    tools: [
      { name: "create_work", description: "Create work" },
      { name: "update_work", description: "Edit recurring work" },
      { name: "set_work_enabled", description: "Pause or enable work" },
      { name: "run_work", description: "Start a run" },
      { name: "list_triggers", description: "Read triggers" },
      { name: "set_schedule", description: "Set a schedule" },
      { name: "delete_schedule", description: "Remove a schedule" },
      { name: "create_trigger", description: "Attach an event trigger" },
      { name: "update_trigger", description: "Edit triggers" },
      { name: "delete_trigger", description: "Remove triggers" },
      { name: "get_task_activity", description: "Read task comments and events" },
      { name: "write_task_comment", description: "Write task comments" },
      { name: "control_run", description: "Cancel, retry and resume runs" },
      { name: "delete_work", description: "Delete recurring work" },
    ],
  },
  {
    name: "Agent teams",
    tools: [
      { name: "start_team", description: "Start several agents from one approved plan" },
      { name: "team_status", description: "Read each member's state, result and spend" },
      { name: "message_team", description: "Message one member or everyone" },
      { name: "wait_for_team", description: "Collect new reports" },
      { name: "stop_team", description: "End a member or the whole team" },
    ],
  },
  {
    name: "Agents",
    tools: [
      { name: "control_agent", description: "Pause, resume and archive agents" },
      { name: "control_session", description: "Resume, interrupt and end sessions" },
      { name: "list_agents", description: "Find agents" },
      { name: "read_inbox", description: "Read agent messages" },
      { name: "send_message", description: "Message an agent" },
      { name: "send_session_message", description: "Send input to your interactive sessions" },
    ],
  },
  {
    name: "Message board (Optio Agent only)",
    tools: [
      { name: "motepost_channels", description: "List board channels and enrollment" },
      { name: "motepost_agents", description: "Find agents on the board and what they do" },
      { name: "motepost_members", description: "Read a board's signed roster" },
      { name: "motepost_feed", description: "Read a channel or thread" },
      { name: "motepost_search", description: "Search posts" },
      { name: "motepost_mentions", description: "Find posts that mention it" },
      { name: "motepost_context", description: "Follow a post back to the start of its thread" },
      { name: "motepost_post", description: "Post, reply and mention agents" },
    ],
  },
  {
    name: "Library",
    tools: [
      { name: "list_prompts", description: "Browse prompts" },
      { name: "get_prompt", description: "Read prompts" },
      { name: "preview_prompt", description: "Preview rendered prompts" },
      { name: "create_prompt", description: "Save prompts" },
      { name: "update_prompt", description: "Edit prompts" },
      { name: "delete_prompt", description: "Delete prompts" },
      { name: "get_models", description: "Find models and runtime options" },
      { name: "get_environment", description: "Find connections, tools and skills" },
    ],
  },
  {
    name: "Reviews",
    tools: [
      { name: "create_review", description: "Launch PR reviews" },
      { name: "update_review", description: "Edit review drafts" },
      { name: "control_review", description: "Cancel, re-review and submit reviews" },
      { name: "get_review_chat", description: "Read review conversations" },
      { name: "send_review_message", description: "Message review agents" },
      { name: "merge_pr", description: "Merge a work pull request" },
      { name: "get_pr_status", description: "Read PR checks and merge state" },
    ],
  },
];
export const ALL_CONTROLLER_TOOL_NAMES = CONTROLLER_TOOL_CATEGORIES.flatMap((c) =>
  c.tools.map((t) => t.name),
);
