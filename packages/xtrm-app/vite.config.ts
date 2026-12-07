import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { substrateCliApi } from "./server/substrate-cli.ts";
import { researchCliApi } from "./server/research-cli.ts";
import { agentHostSshApi } from "./server/agent-host-ssh.ts";
import { statusBoardApi } from "./server/status-board-api.ts";
import { jiraApi } from "./server/jira-api.ts";
import { githubApi } from "./server/github-api.ts";

// Every /api surface is an in-process plugin now (XTRM-1276): GitHub included, so Console v2
// needs no Console v1 backend and its 41 GB forensic store at runtime.

// Tailnet access via MagicDNS; not public.
const allowedHosts = [".ts.net"];

export default defineConfig({
  plugins: [react(), tailwindcss(), substrateCliApi(), researchCliApi(), agentHostSshApi(), statusBoardApi(), jiraApi(), githubApi()],
  server: {
    port: 5178,
    allowedHosts,
  },
  preview: { port: 5178, allowedHosts },
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}", "server/**/*.test.ts"],
    // XTRM-914: vitest's 5 s default is below the wall time these suites need on a loaded
    // runner. A full `vitest run` on a host at ~150% CPU measured one test at 4914 ms and six
    // above 4 s (slowest: GitHub Issues surface 4914 ms, Issues toolbar 4788 ms), so the gate
    // failed at random and reviewers re-ran it. 20 s keeps 4x margin over the slowest measured
    // test and still ends a hung test quickly; the tests that need more set their own value
    // (pi-ai import scan 30 s). Assertions are unchanged.
    testTimeout: 20_000,
  },
});
