/**
 * Real SDK regression test for upstream issue #16:
 * "/reload permanently disables retry takeover (native scheduler returns)".
 *
 * AgentSession.reload() emits session_shutdown (pi-retry unregisters its
 * binding and the manager -> session/agent record), rebuilds the extension
 * runner, and emits session_start WITHOUT calling bindExtensions() again.
 * The registry record must therefore be re-populated by the wrapped
 * _buildRuntime so the post-reload session_start can re-register the binding.
 *
 * Without the fix, the second prompt settles as an untried assistant error:
 * no binding means native retry is unsuppressed and pi-retry's loop cannot
 * resolve the session agent.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai";
import retryExtension from "../../retry.ts";
import { getSessionAgent, getRetrySession } from "../../src/session-registry.js";

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const transientError = {
  stopReason: "error" as const,
  errorMessage: "deterministic transient connection error",
};

interface ReloadHarness {
  root: string;
  session: Awaited<ReturnType<typeof createAgentSession>>["session"];
  faux: ReturnType<typeof fauxProvider>;
  close: () => Promise<void>;
}

async function createReloadHarness(): Promise<ReloadHarness> {
  const root = mkdtempSync(join(tmpdir(), "pi-retry-reload-"));
  temporaryRoots.push(root);
  const agentDir = join(root, "agent");
  mkdirSync(join(root, ".pi"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });

  // Ordinary-session policy: fast deterministic backoff, plenty of retries so
  // four consecutive transient failures still recover through pi-retry.
  writeFileSync(
    join(root, ".pi", "settings.json"),
    JSON.stringify({
      piRetry: {
        baseDelayMs: 30,
        maxDelayMs: 30,
        multiplier: 1,
        maxRetriesAtMaxDelay: 5,
      },
    }),
    "utf8",
  );

  const faux = fauxProvider({
    provider: "pi-retry-test-reload",
    api: "pi-retry-test-api",
    models: [{ id: "pi-retry-test-model", name: "Retry test model", reasoning: false, contextWindow: undefined }],
    tokenSize: { min: 1, max: 1 },
  });

  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  const model = modelRuntime.getModel("pi-retry-test-reload", "pi-retry-test-model");
  if (!model) throw new Error("The deterministic test model was not registered.");

  // Native retry stays disabled: recovery is only possible through pi-retry,
  // which makes the post-reload assertions unambiguous.
  const settingsManager = SettingsManager.inMemory({
    retry: { enabled: false },
  });

  const loader = new DefaultResourceLoader({
    cwd: root,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    appendSystemPrompt: [],
    extensionFactories: [retryExtension],
  });

  const previousCwd = process.cwd();
  process.chdir(root);
  try {
    await loader.reload();
  } finally {
    process.chdir(previousCwd);
  }

  const { session } = await createAgentSession({
    cwd: root,
    agentDir,
    model,
    thinkingLevel: "off",
    modelRuntime,
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(root),
    settingsManager,
  });
  await session.bindExtensions({ mode: "print" });

  return {
    root,
    session,
    faux,
    close: async () => {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
    },
  };
}

describe("pi-retry survives AgentSession.reload (issue #16)", () => {
  it("keeps retry ownership after a reload", async () => {
    const harness = await createReloadHarness();
    const { session, faux } = harness;
    try {
      // 1. Before the reload: four transient failures, then recovery.
      faux.setResponses([
        fauxAssistantMessage("fail 1", transientError),
        fauxAssistantMessage("fail 2", transientError),
        fauxAssistantMessage("fail 3", transientError),
        fauxAssistantMessage("fail 4", transientError),
        fauxAssistantMessage("recovered before reload"),
      ]);
      await session.prompt("Task: recover before reload");
      expect(faux.state.callCount).toBe(5);
      expect(session.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
      });

      // 2. Reload: session_shutdown unregisters, runner rebuilds, session_start
      //    re-registers. The registry identity must be intact afterwards.
      await session.reload({});
      expect(getRetrySession(session.sessionManager)).toBeDefined();
      expect(getSessionAgent(session.sessionManager)).toBeDefined();

      // 3. After the reload: pi-retry must still own retry scheduling. With
      //    the bug, the record/binding are gone and this prompt settles as an
      //    untried assistant error instead of recovering.
      faux.setResponses([
        fauxAssistantMessage("fail 5", transientError),
        fauxAssistantMessage("fail 6", transientError),
        fauxAssistantMessage("fail 7", transientError),
        fauxAssistantMessage("fail 8", transientError),
        fauxAssistantMessage("recovered after reload"),
      ]);
      await session.prompt("Task: recover after reload");
      expect(faux.state.callCount).toBe(10);
      expect(session.messages.at(-1)).toMatchObject({
        role: "assistant",
        stopReason: "stop",
      });
      expect(JSON.stringify(session.messages.at(-1))).toContain("recovered after reload");
    } finally {
      await harness.close();
    }
  });
});
