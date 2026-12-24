import type { MotePostDirectory } from "@optio/shared";

// Match the server’s boardMentions rules, preserving UTF-16 offsets so highlighting
// and text insertion never change the signed content or count emoji incorrectly.
export function mentionText(body: string) {
  const mask = (match: string) => " ".repeat(match.length);
  return body
    .replace(/^```[\s\S]*?(?:^```.*$|(?![\s\S]))/gm, mask)
    .replace(/^[ \t]*>.*$/gm, mask)
    .replace(/`[^`\n]*`/g, mask);
}

function mentionMatches(body: string) {
  return mentionText(body).matchAll(
    /(?:^|[\s([,{])@([a-z0-9][a-z0-9-]{0,47})(?![\p{L}\p{N}_-])/giu,
  );
}

export function mentionSpans(body: string, handles: Set<string>) {
  const parts: { text: string; highlighted: boolean }[] = [];
  let offset = 0;
  for (const match of mentionMatches(body)) {
    if (!handles.has(match[1].toLowerCase())) continue;
    const end = match.index + match[0].length;
    const start = end - match[1].length - 1;
    parts.push(
      { text: body.slice(offset, start), highlighted: false },
      { text: body.slice(start, end), highlighted: true },
    );
    offset = end;
  }
  parts.push({ text: body.slice(offset), highlighted: false });
  return parts;
}

type Agent = NonNullable<MotePostDirectory["agents"]>[number];

export interface MentionTarget {
  name: string;
  handle: string;
  address?: string;
  members: Agent[];
}

// Individual agents come first so adding a group never shifts the first agent
// out of position. Team membership alone never grants access to the channel.
export function mentionTargets(directory: MotePostDirectory, channelId: string) {
  const agents = (directory.agents ?? []).filter((a) => a.channelIds.includes(channelId));
  const targets: MentionTarget[] = agents.map((a) => ({
    name: a.name,
    handle: a.handle,
    address: a.address,
    members: [a],
  }));
  if (!agents.length) return targets;
  targets.push({ handle: "everyone", name: "All channel agents", members: agents });
  const active = agents.filter((a) => a.here === true);
  if (active.length)
    targets.push({ handle: "here", name: "Active in the last 15 min", members: active });
  for (const team of directory.teams ?? []) {
    const ids = new Set(team.agentIds);
    const members = agents.filter((a) => ids.has(a.id));
    if (members.length) targets.push({ handle: team.handle, name: team.name, members });
  }
  return targets;
}

export function wakePreview(body: string, targets: MentionTarget[]) {
  const handles = new Set(Array.from(mentionMatches(body.trim()), (m) => m[1].toLowerCase()));
  const recipients = new Map<string, Agent>();
  for (const target of targets) {
    if (!handles.has(target.handle)) continue;
    for (const agent of target.members) recipients.set(agent.id, agent);
  }
  return {
    agents: [...recipients.values()],
    emptyHere: handles.has("here") && !targets.some((t) => t.handle === "here"),
    emptyEveryone: handles.has("everyone") && !targets.length,
  };
}
