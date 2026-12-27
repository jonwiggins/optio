// The E2B template work runs in (docs/remote-workspaces.md, "E2B"):
// Node.js 24 (the Optio CLI needs 22.12+), git, curl and the agent CLIs.
// Optio brings its own CLI and runs its start script through the sandbox's
// envd. Build it with E2B's SDK
// (`npm install e2b`, then `npx tsx template.ts` with E2B_API_KEY set).
import { Template } from "e2b";

const template = Template()
  .fromImage(
    "node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202",
  )
  .aptInstall(["ca-certificates", "curl", "git", "procps"])
  .npmInstall(["@anthropic-ai/claude-code@2.1.310", "opencode-ai@1.14.20"], { g: true });

await Template.build(template, "optio-node", { cpuCount: 2, memoryMB: 2048 });
