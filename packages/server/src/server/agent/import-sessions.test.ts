import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  AgentManager,
  type ManagedAgent,
  type ManagedImportableProviderSession,
} from "./agent-manager.js";
import { type StoredAgentRecord } from "./agent-storage.js";
import { INITIAL_AGENT_OWNERSHIP } from "./agent-ownership.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { createTestEnsureAgentInitialized } from "./test-utils/agent-loading.js";
import { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import { createStoredAgentTimeline } from "./timeline/index.js";
import { openTestTimelineDatabase, readAllAgentTimelineItems } from "./timeline/testing.js";
import type { FetchRecentProviderSessionsRequestMessage } from "@getpaseo/protocol/messages";
import {
  IMPORTED_PROVIDER_SESSION_LABEL,
  PARENT_AGENT_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import type {
  AgentClient,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentRunOptions,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
  AgentTimelineItem,
} from "./agent-sdk-types.js";
import {
  createPersistedWorkspaceRecord,
  FileBackedProjectRegistry,
  resolveWorkspaceDisplayName,
} from "../workspace-registry.js";
import {
  createWorkspaceProvisioningService,
  type WorkspaceProvisioningService,
} from "../session/workspace-provisioning/workspace-provisioning-service.js";
import { createNoopWorkspaceGitService } from "../test-utils/workspace-git-service-stub.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import {
  type ImportSessionAgentManager,
  type ListImportableProviderSessionsInput,
  ImportSessionsRequestError,
  importProviderSession,
  listImportableProviderSessions,
  normalizeImportAgentRequest,
  normalizeProviderSessionDisplayCwd,
} from "./import-sessions.js";
import {
  TranscriptWatchService,
  type TranscriptWatchCandidate,
} from "./transcript-watch-service.js";
import { createTestWorkspaceRegistry } from "../test-utils/workspace-registry.js";

const directorySymlinkType = process.platform === "win32" ? "junction" : "dir";
const importTestDirectories: string[] = [];

const TEST_CAPABILITIES = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  for (const directory of importTestDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function makeImportableSession(args: {
  provider?: string;
  sessionId: string;
  nativeHandle?: string;
  cwd?: string;
  title?: string | null;
  lastActivityAt: string;
  firstPrompt?: string;
  lastPrompt?: string;
}): ManagedImportableProviderSession {
  const provider = args.provider ?? "codex";
  const cwd = args.cwd ?? "/tmp/project";
  return {
    provider,
    providerHandleId: args.nativeHandle ?? args.sessionId,
    cwd,
    title: args.title ?? null,
    lastActivityAt: new Date(args.lastActivityAt),
    firstPromptPreview: args.firstPrompt ?? null,
    lastPromptPreview: args.lastPrompt ?? args.firstPrompt ?? null,
  };
}

function makeImportableSessionsResult(sessions: ManagedImportableProviderSession[]) {
  return { sessions, providerErrors: [] };
}

function makeManagedAgent(args: {
  id?: string;
  provider?: string;
  cwd: string;
  sessionId: string;
  nativeHandle?: string;
  title?: string | null;
}): ManagedAgent {
  const provider = args.provider ?? "codex";
  return {
    id: args.id ?? "00000000-0000-4000-8000-000000000632",
    provider,
    cwd: args.cwd,
    capabilities: TEST_CAPABILITIES,
    config: { provider, cwd: args.cwd, title: args.title },
    createdAt: new Date("2026-04-30T00:00:00.000Z"),
    updatedAt: new Date("2026-04-30T00:00:00.000Z"),
    availableModes: [],
    currentModeId: null,
    pendingPermissions: new Map(),
    bufferedPermissionResolutions: new Map(),
    inFlightPermissionResponses: new Set(),
    pendingTurnClaim: null,
    persistence: {
      provider,
      sessionId: args.sessionId,
      ...(args.nativeHandle ? { nativeHandle: args.nativeHandle } : {}),
      metadata: { provider, cwd: args.cwd },
    },
    lastUserMessageAt: null,
    lastMessage: { preview: null, role: null, seq: null, messageId: null },
    ownership: INITIAL_AGENT_OWNERSHIP,
    attention: { requiresAttention: false },
    foregroundTurnWaiters: new Set(),
    finalizedForegroundTurnIds: new Set(),
    unsubscribeSession: null,
    internal: false,
    labels: {},
    lifecycle: "closed",
    session: null,
    activeForegroundTurnId: null,
  } satisfies ManagedAgent;
}

function createImportWorkspace(
  workspaceId: string,
): Pick<WorkspaceProvisioningService, "runInImportWorkspace"> {
  return {
    async runInImportWorkspace(input, operation) {
      const workspace = createPersistedWorkspaceRecord({
        workspaceId,
        projectId: `project-${workspaceId}`,
        cwd: input.cwd,
        kind: "directory",
        displayName: "imported",
        createdAt: "2026-04-30T00:00:00.000Z",
        updatedAt: "2026-04-30T00:00:00.000Z",
      });
      return {
        value: await operation(workspace, async () => {}),
        createdWorkspace: null,
      };
    },
  };
}

function makeRequest(
  overrides: Partial<FetchRecentProviderSessionsRequestMessage> = {},
): FetchRecentProviderSessionsRequestMessage {
  return {
    type: "fetch_recent_provider_sessions_request",
    requestId: "recent-provider-sessions",
    ...overrides,
  };
}

type SeededAgent = Partial<StoredAgentRecord> & Pick<StoredAgentRecord, "provider">;

/** An agent database holding these agents, with everything the picker ignores filled in. */
async function storageHolding(...agents: SeededAgent[]): Promise<AgentStorage> {
  const storage = new AgentStorage(
    path.join(tmpdir(), `import-picker-${randomUUID()}`),
    createTestLogger(),
  );
  for (const agent of agents) {
    await storage.upsert({
      id: randomUUID(),
      cwd: "/tmp/project",
      createdAt: "2026-04-30T11:00:00.000Z",
      updatedAt: "2026-04-30T11:00:00.000Z",
      labels: {},
      lastStatus: "closed",
      ...agent,
    });
  }
  return storage;
}

test("listImportableProviderSessions filters, sorts, limits, and projects importable sessions", async () => {
  const cwd = "/tmp/project";
  const sessions = [
    makeImportableSession({
      sessionId: "outside-cwd",
      nativeHandle: "outside-cwd-handle",
      cwd: "/tmp/elsewhere",
      title: "Outside cwd",
      lastActivityAt: "2026-04-30T12:05:00.000Z",
    }),
    makeImportableSession({
      sessionId: "stored-session",
      nativeHandle: "stored-handle",
      cwd,
      title: "Already stored",
      lastActivityAt: "2026-04-30T12:04:00.000Z",
      firstPrompt: "stored prompt",
    }),
    makeImportableSession({
      sessionId: "older-session",
      nativeHandle: "older-handle",
      cwd,
      title: "Older than since",
      lastActivityAt: "2026-04-29T23:59:59.000Z",
    }),
    makeImportableSession({
      sessionId: "newer-session",
      nativeHandle: "newer-handle",
      cwd,
      title: "Newer import",
      lastActivityAt: "2026-04-30T12:02:00.000Z",
      firstPrompt: "newer first prompt",
      lastPrompt: "newer last prompt",
    }),
    makeImportableSession({
      sessionId: "second-session",
      nativeHandle: "second-handle",
      cwd,
      title: "Second import",
      lastActivityAt: "2026-04-30T12:00:00.000Z",
      firstPrompt: "second prompt",
    }),
    makeImportableSession({
      sessionId: "third-session",
      nativeHandle: "third-handle",
      cwd,
      title: "Third import",
      lastActivityAt: "2026-04-30T11:59:00.000Z",
      firstPrompt: "third prompt",
    }),
    makeImportableSession({
      sessionId: "live-session",
      nativeHandle: "live-handle",
      cwd,
      title: "Already live",
      lastActivityAt: "2026-04-30T12:01:00.000Z",
      firstPrompt: "live prompt",
    }),
  ];
  const listImportableSessions = vi.fn(async () => makeImportableSessionsResult(sessions));
  const agentManager = {
    listAgents: () =>
      [
        {
          id: "agent-live",
          provider: "codex",
          persistence: {
            provider: "codex",
            sessionId: "live-session",
            nativeHandle: "live-handle",
          },
        },
      ] as ManagedAgent[],
    listImportableSessions,
  } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">;
  const agentStorage = await storageHolding({
    id: "agent-stored",
    provider: "codex",
    persistence: {
      provider: "codex",
      sessionId: "stored-session",
      nativeHandle: "stored-handle",
    },
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({
      cwd,
      providers: ["codex"],
      since: "2026-04-30T00:00:00.000Z",
      limit: 2,
    }),
    agentManager,
    agentStorage,
    providerSnapshotManager: { getProviderLabel: () => "Codex" },
  });

  // S1 (RevServer B5): backfill sizes from the claim index (sessionId + nativeHandle
  // keys for both managed records), not the sessionId-only count — over-sizing is
  // harmless, under-sizing starves the window when rows filter by other keys.
  expect(listImportableSessions).toHaveBeenCalledWith({
    limit: 6,
    providerFilter: new Set(["codex"]),
    cwd,
  });
  expect(result).toEqual({
    filteredAlreadyImportedCount: 2,
    // B8-COUNT: 两条在册认领（live agent + stored record），与窗内剩几行无关。
    claimedTotal: 2,
    providerErrors: [],
    entries: [
      {
        providerId: "codex",
        providerLabel: "Codex",
        providerHandleId: "newer-handle",
        cwd,
        title: "Newer import",
        firstPromptPreview: "newer first prompt",
        lastPromptPreview: "newer last prompt",
        lastActivityAt: "2026-04-30T12:02:00.000Z",
      },
      {
        providerId: "codex",
        providerLabel: "Codex",
        providerHandleId: "second-handle",
        cwd,
        title: "Second import",
        firstPromptPreview: "second prompt",
        lastPromptPreview: "second prompt",
        lastActivityAt: "2026-04-30T12:00:00.000Z",
      },
    ],
  });
});

test("listImportableProviderSessions applies allowsCwd before sorting and pagination when cwd is omitted", async () => {
  const dirA = await createTempDir("paseo-import-scope-a-");
  const dirB = await createTempDir("paseo-import-scope-b-");
  const agentManager: ListImportableProviderSessionsInput["agentManager"] = {
    listAgents: () => [],
    listImportableSessions: async () => ({
      sessions: [
        makeImportableSession({
          provider: "codex",
          sessionId: "out-of-scope-newer",
          cwd: dirB,
          title: "Secret B",
          lastActivityAt: "2026-05-01T12:05:00.000Z",
        }),
        makeImportableSession({
          provider: "codex",
          sessionId: "in-scope-a",
          cwd: dirA,
          title: "Allowed A",
          lastActivityAt: "2026-05-01T12:00:00.000Z",
        }),
      ],
      errors: [],
    }),
  };
  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd: undefined, providers: ["codex"], limit: 1 }),
    agentManager,
    agentStorage: await storageHolding(),
    providerSnapshotManager: { getProviderLabel: () => "Codex" },
    allowsCwd: (candidate) => candidate === dirA,
  });

  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["in-scope-a"]);
});

test("listImportableProviderSessions excludes sessions recorded in active previousSessions", async () => {
  const cwd = "/tmp/project";
  const previousClaude = makeImportableSession({
    provider: "claude",
    sessionId: "claude-before-switch",
    cwd,
    lastActivityAt: "2026-04-30T12:02:00.000Z",
  });
  const freshClaude = makeImportableSession({
    provider: "claude",
    sessionId: "claude-unimported",
    cwd,
    lastActivityAt: "2026-04-30T12:01:00.000Z",
  });
  const listImportableSessions = vi.fn(async (options?: { limit?: number }) =>
    makeImportableSessionsResult([previousClaude, freshClaude].slice(0, options?.limit)),
  );

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"], limit: 5 }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions,
    },
    agentStorage: await storageHolding({
      id: "agent-switched",
      provider: "codex",
      persistence: { provider: "codex", sessionId: "codex-after-switch" },
      previousSessions: [{ provider: "claude", sessionId: "claude-before-switch" }],
    }),
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.filteredAlreadyImportedCount).toBe(1);
  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["claude-unimported"]);
});

test("listImportableProviderSessions looks past already-imported rows to fill the requested limit", async () => {
  const cwd = "/tmp/project";
  const imported = makeImportableSession({
    provider: "claude",
    sessionId: "already-imported",
    cwd,
    lastActivityAt: "2026-04-30T12:02:00.000Z",
  });
  const available = makeImportableSession({
    provider: "claude",
    sessionId: "available",
    cwd,
    lastActivityAt: "2026-04-30T12:01:00.000Z",
  });
  const listImportableSessions = vi.fn(async (options?: { limit?: number }) =>
    makeImportableSessionsResult([imported, available].slice(0, options?.limit)),
  );

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"], limit: 1 }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions,
    },
    agentStorage: await storageHolding({
      provider: "claude",
      persistence: { provider: "claude", sessionId: "already-imported" },
    }),
    providerSnapshotManager: { getProviderLabel: () => "Claude Code" },
  });

  expect(listImportableSessions).toHaveBeenCalledWith({
    limit: 2,
    providerFilter: new Set(["claude"]),
    cwd,
  });
  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["available"]);
  expect(result.filteredAlreadyImportedCount).toBe(1);
});

test("listImportableProviderSessions requests a bounded deep scan for search results", async () => {
  const matchingSessions = [
    makeImportableSession({
      provider: "claude",
      sessionId: "title-match",
      cwd: "/tmp/archive",
      title: "Invoice cleanup",
      lastActivityAt: "2026-04-01T04:00:00.000Z",
    }),
    makeImportableSession({
      provider: "codex",
      sessionId: "first-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      firstPrompt: "Investigate invoice totals",
      lastActivityAt: "2026-04-01T03:00:00.000Z",
    }),
    makeImportableSession({
      provider: "pi",
      sessionId: "last-prompt-match",
      cwd: "/tmp/archive",
      title: "Unrelated",
      lastPrompt: "Finish invoice export",
      lastActivityAt: "2026-04-01T02:00:00.000Z",
    }),
    makeImportableSession({
      provider: "omp",
      sessionId: "cwd-match",
      cwd: "/tmp/invoice-service",
      title: "Unrelated",
      lastActivityAt: "2026-04-01T01:00:00.000Z",
    }),
  ];
  const listImportableSessions = vi.fn(async () => makeImportableSessionsResult(matchingSessions));

  const result = await listImportableProviderSessions({
    request: makeRequest({ query: "INVOICE", limit: 10 }),
    agentManager: { listAgents: () => [], listImportableSessions },
    agentStorage: await storageHolding(),
    providerSnapshotManager: { getProviderLabel: (provider) => provider },
  });

  expect(listImportableSessions).toHaveBeenCalledWith({
    limit: 500,
    query: "invoice",
    scanLimit: 500,
    providerFilter: undefined,
    cwd: undefined,
  });
  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual([
    "title-match",
    "first-prompt-match",
    "last-prompt-match",
    "cwd-match",
  ]);
});

test("listImportableProviderSessions keeps an archived import out of the list", async () => {
  // R2-19 A-side (FIX-B2 ruling): an ARCHIVED imported session is still an
  // imported session. The old skip-archivedAt read re-listed it as importable
  // (double-import entry) and under-counted filteredAlreadyImportedCount. The
  // revive path (importProviderSession unarchiving the same record) is unchanged
  // and covered by the importProviderSession restore tests below.
  const cwd = "/tmp/project";
  const archivedSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-session",
    cwd,
    title: "Archived import",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
    firstPrompt: "already imported once",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () => makeImportableSessionsResult([archivedSession]),
    },
    agentStorage: await storageHolding({
      provider: "claude",
      archivedAt: "2026-04-30T12:01:00.000Z",
      persistence: {
        provider: "claude",
        sessionId: "archived-session",
      },
    }),
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.entries).toEqual([]);
  expect(result.filteredAlreadyImportedCount).toBe(1);
});

test("listImportableProviderSessions filters an archived provider session still loaded in memory", async () => {
  // R2-19 A-side, runtime half: the agent object is live in the manager while its
  // stored record carries archivedAt (archive of a loaded tab). Both the runtime
  // loop and the storage loop must count it as imported.
  const cwd = "/tmp/project";
  const agentId = "00000000-0000-4000-8000-000000000633";
  const archivedSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-live-session",
    cwd,
    title: "Archived live import",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
    firstPrompt: "already imported, still loaded",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [
        makeManagedAgent({
          id: agentId,
          provider: "claude",
          cwd,
          sessionId: "archived-live-session",
        }),
      ],
      listImportableSessions: async () => makeImportableSessionsResult([archivedSession]),
    },
    agentStorage: await storageHolding({
      id: agentId,
      provider: "claude",
      archivedAt: "2026-04-30T12:01:00.000Z",
      persistence: {
        provider: "claude",
        sessionId: "archived-live-session",
      },
    }),
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.entries).toEqual([]);
  expect(result.filteredAlreadyImportedCount).toBe(1);
});

test("listImportableProviderSessions excludes archived background and internal agent sessions", async () => {
  const cwd = "/tmp/project";
  const archivedBackgroundSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-background-session",
    cwd,
    title: "Background plugin session",
    lastActivityAt: "2026-04-30T12:02:00.000Z",
  });
  const archivedInternalSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-internal-session",
    cwd,
    title: "Internal helper session",
    lastActivityAt: "2026-04-30T12:01:00.000Z",
  });
  const archivedForegroundSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-foreground-session",
    cwd,
    title: "Archived foreground session",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () =>
        makeImportableSessionsResult([
          archivedBackgroundSession,
          archivedInternalSession,
          archivedForegroundSession,
        ]),
    },
    agentStorage: await storageHolding(
      {
        id: "00000000-0000-4000-8000-000000000634",
        provider: "claude",
        background: true,
        archivedAt: "2026-04-30T12:03:00.000Z",
        persistence: {
          provider: "claude",
          sessionId: "archived-background-session",
        },
      },
      {
        id: "00000000-0000-4000-8000-000000000635",
        provider: "claude",
        internal: true,
        archivedAt: "2026-04-30T12:03:00.000Z",
        persistence: {
          provider: "claude",
          sessionId: "archived-internal-session",
        },
      },
      {
        id: "00000000-0000-4000-8000-000000000636",
        provider: "claude",
        archivedAt: "2026-04-30T12:03:00.000Z",
        persistence: {
          provider: "claude",
          sessionId: "archived-foreground-session",
        },
      },
    ),
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  // Paseo Go R2-19: archived foreground imports also stay excluded until
  // `includeExisting: true` is passed, alongside archived background/internal.
  expect(result.entries).toEqual([]);
  expect(result.filteredAlreadyImportedCount).toBe(3);
});

test("listImportableProviderSessions excludes an archived background agent still loaded in memory", async () => {
  const cwd = "/tmp/project";
  const agentId = "00000000-0000-4000-8000-000000000637";
  const archivedBackgroundSession = makeImportableSession({
    provider: "claude",
    sessionId: "archived-live-background-session",
    cwd,
    title: "Background live session",
    lastActivityAt: "2026-04-30T12:00:00.000Z",
  });

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"] }),
    agentManager: {
      listAgents: () => [
        {
          ...makeManagedAgent({
            id: agentId,
            provider: "claude",
            cwd,
            sessionId: "archived-live-background-session",
          }),
          background: true,
        },
      ],
      listImportableSessions: async () => makeImportableSessionsResult([archivedBackgroundSession]),
    },
    agentStorage: await storageHolding({
      id: agentId,
      provider: "claude",
      background: true,
      archivedAt: "2026-04-30T12:01:00.000Z",
      persistence: {
        provider: "claude",
        sessionId: "archived-live-background-session",
      },
    }),
    providerSnapshotManager: { getProviderLabel: () => "Claude" },
  });

  expect(result.entries).toEqual([]);
  expect(result.filteredAlreadyImportedCount).toBe(1);
});

test("listImportableProviderSessions filters out metadata generation sessions", async () => {
  const cwd = "/tmp/project";
  const sessions = [
    makeImportableSession({
      sessionId: "metadata-session",
      nativeHandle: "metadata-handle",
      cwd,
      title: "Generate metadata for a coding agent based on the user prom...",
      lastActivityAt: "2026-04-30T12:05:00.000Z",
      firstPrompt:
        "Generate metadata for a coding agent based on the user prompt.\nTitle: short descriptive label (<= 40 chars).",
    }),
    makeImportableSession({
      sessionId: "real-session",
      nativeHandle: "real-handle",
      cwd,
      title: "Real session",
      lastActivityAt: "2026-04-30T12:00:00.000Z",
      firstPrompt: "hey hey",
    }),
  ];

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["codex"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () => makeImportableSessionsResult(sessions),
    } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
    agentStorage: await storageHolding(),
    providerSnapshotManager: { getProviderLabel: () => "Codex" },
  });

  expect(result.entries).toHaveLength(1);
  expect(result.entries[0].providerHandleId).toBe("real-handle");
  expect(result.filteredAlreadyImportedCount).toBe(0);
});

// B5-IMPORT2（F17/D20）：includeExisting 两态 + existing 判定覆盖 原生/导入/归档
// 三路 + omp resume 链祖先（F17-4）。

test("listImportableProviderSessions includeExisting keeps existing rows and marks native/imported/archived", async () => {
  const cwd = "/tmp/project";
  const sessions = [
    makeImportableSession({
      sessionId: "native-session",
      nativeHandle: "native-handle",
      cwd,
      title: "Native live",
      lastActivityAt: "2026-04-30T12:03:00.000Z",
    }),
    makeImportableSession({
      sessionId: "imported-session",
      nativeHandle: "imported-handle",
      cwd,
      title: "Imported",
      lastActivityAt: "2026-04-30T12:02:00.000Z",
    }),
    makeImportableSession({
      sessionId: "archived-session",
      nativeHandle: "archived-handle",
      cwd,
      title: "Archived",
      lastActivityAt: "2026-04-30T12:01:00.000Z",
    }),
    makeImportableSession({
      sessionId: "free-session",
      nativeHandle: "free-handle",
      cwd,
      title: "Free",
      lastActivityAt: "2026-04-30T12:00:00.000Z",
    }),
  ];
  const listImportableSessions = vi.fn(async (options?: { limit?: number }) =>
    makeImportableSessionsResult(sessions.slice(0, options?.limit)),
  );

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["codex"], limit: 4, includeExisting: true }),
    agentManager: {
      listAgents: () => [
        makeManagedAgent({
          id: "agent-native",
          cwd,
          sessionId: "native-session",
          nativeHandle: "native-handle",
        }),
      ],
      listImportableSessions,
    } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
    agentStorage: {
      listAll: async () => [
        {
          id: "agent-imported",
          provider: "codex",
          persistence: {
            provider: "codex",
            sessionId: "imported-session",
            nativeHandle: "imported-handle",
          },
        } as StoredAgentRecord,
        {
          id: "agent-archived",
          provider: "codex",
          archivedAt: "2026-04-30T13:00:00.000Z",
          persistence: {
            provider: "codex",
            sessionId: "archived-session",
            nativeHandle: "archived-handle",
          },
        } as StoredAgentRecord,
      ],
    } satisfies Pick<AgentStorage, "listAll">,
    providerSnapshotManager: { getProviderLabel: () => "Codex" },
  });

  // includeExisting 不剔除 → 无需回填，listing 只要 limit 行。
  expect(listImportableSessions).toHaveBeenCalledWith({
    limit: 4,
    providerFilter: new Set(["codex"]),
    cwd,
  });
  expect(result.filteredAlreadyImportedCount).toBe(0);
  expect(result.entries.map((entry) => [entry.providerHandleId, entry.existing])).toEqual([
    ["native-handle", { agentId: "agent-native", archived: false }],
    ["imported-handle", { agentId: "agent-imported", archived: false }],
    ["archived-handle", { agentId: "agent-archived", archived: true }],
    ["free-handle", undefined],
  ]);
});

test("listImportableProviderSessions existing prefers the active agent over an archived claim", async () => {
  // 归档存量 + 重新导入的活跃体共用一个 handle（B4 壳侧同规则）：标「已导入」
  // 并可跳转活跃体，与服务端拒重复导入的取向一致。
  const cwd = "/tmp/project";
  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["claude"], includeExisting: true }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () =>
        makeImportableSessionsResult([
          makeImportableSession({
            provider: "claude",
            sessionId: "shared-handle",
            cwd,
            lastActivityAt: "2026-04-30T12:00:00.000Z",
          }),
        ]),
    } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
    agentStorage: {
      listAll: async () => [
        {
          id: "agent-old",
          provider: "claude",
          archivedAt: "2026-04-29T00:00:00.000Z",
          persistence: { provider: "claude", sessionId: "shared-handle" },
        } as StoredAgentRecord,
        {
          id: "agent-new",
          provider: "claude",
          persistence: { provider: "claude", sessionId: "shared-handle" },
        } as StoredAgentRecord,
      ],
    } satisfies Pick<AgentStorage, "listAll">,
    providerSnapshotManager: { getProviderLabel: () => "Claude Code" },
  });

  expect(result.entries[0].existing).toEqual({ agentId: "agent-new", archived: false });
});

test("listImportableProviderSessions claims omp resume-chain ancestors for the existing verdict", async () => {
  // F17-4 实证（生产 home b0e1e6f7）：omp resume 写新 transcript，header
  // `parentSession` 指旧文件；agent persistence 只跟最新文件。修复前旧文件行
  // 既不剔除也不打标（截图「如果额外问题…」行=本会话祖先）。
  const root = mkdtempSync(path.join(tmpdir(), "paseo-import-chain-"));
  importTestDirectories.push(root);
  const cwd = "/tmp/project";
  const parentFile = path.join(root, "2026-09-26T00-00-00-000Z_parent.jsonl");
  const childFile = path.join(root, "2026-09-30T00-00-00-000Z_child.jsonl");
  writeFileSync(
    parentFile,
    `${JSON.stringify({ type: "session", id: "parent-id", cwd, timestamp: "2026-09-26T00:00:00.000Z" })}\n`,
  );
  writeFileSync(
    childFile,
    `${JSON.stringify({ type: "session", id: "child-id", cwd, timestamp: "2026-09-30T00:00:00.000Z", parentSession: parentFile })}\n`,
  );
  const sessions = [
    makeImportableSession({
      provider: "omp",
      sessionId: "child-id",
      nativeHandle: childFile,
      cwd,
      lastActivityAt: "2026-04-30T12:01:00.000Z",
    }),
    makeImportableSession({
      provider: "omp",
      sessionId: "parent-id",
      nativeHandle: parentFile,
      cwd,
      lastActivityAt: "2026-04-30T12:00:00.000Z",
    }),
  ];
  const agentManager = {
    listAgents: () => [],
    listImportableSessions: async () => makeImportableSessionsResult(sessions),
  } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">;
  const agentStorage = {
    listAll: async () => [
      {
        id: "agent-omp",
        provider: "omp",
        persistence: { provider: "omp", sessionId: "child-id", nativeHandle: childFile },
      } as StoredAgentRecord,
    ],
  } satisfies Pick<AgentStorage, "listAll">;
  const providerSnapshotManager = { getProviderLabel: (provider: string) => provider };

  // 默认态：祖先行=同一已管理会话的历史 → 剔除（修复前它漏网=双导入入口）。
  const filtered = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["omp"] }),
    agentManager,
    agentStorage,
    providerSnapshotManager,
  });
  expect(filtered.entries).toEqual([]);
  expect(filtered.filteredAlreadyImportedCount).toBe(2);

  // includeExisting：两行都在、同标一个 agent。
  const marked = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["omp"], includeExisting: true }),
    agentManager,
    agentStorage,
    providerSnapshotManager,
  });
  expect(marked.entries.map((entry) => [entry.providerHandleId, entry.existing])).toEqual([
    [childFile, { agentId: "agent-omp", archived: false }],
    [parentFile, { agentId: "agent-omp", archived: false }],
  ]);
});

test("listImportableProviderSessions sizes the backfill from the claim index when ancestors filter rows", async () => {
  // S1 (RevServer B5): count 只数 persistence.sessionId key，但 omp 列表行按
  // transcript 路径命中 nativeHandle/祖先 key —— 一条 resume 链剔除 2 行却只
  // 贡献 1 的回填计量，(limit + count) 窗口被已管理行吃光，官方客户端少给行。
  const root = mkdtempSync(path.join(tmpdir(), "paseo-import-backfill-"));
  importTestDirectories.push(root);
  const cwd = "/tmp/project";
  const parentFile = path.join(root, "2026-09-26T00-00-00-000Z_parent.jsonl");
  const childFile = path.join(root, "2026-09-30T00-00-00-000Z_child.jsonl");
  const freshFile = path.join(root, "2026-09-29T00-00-00-000Z_fresh.jsonl");
  writeFileSync(
    parentFile,
    `${JSON.stringify({ type: "session", id: "parent-id", cwd, timestamp: "2026-09-26T00:00:00.000Z" })}\n`,
  );
  writeFileSync(
    childFile,
    `${JSON.stringify({ type: "session", id: "child-id", cwd, timestamp: "2026-09-30T00:00:00.000Z", parentSession: parentFile })}\n`,
  );
  const sessions = [
    makeImportableSession({
      provider: "omp",
      sessionId: "child-id",
      nativeHandle: childFile,
      cwd,
      lastActivityAt: "2026-04-30T12:02:00.000Z",
    }),
    makeImportableSession({
      provider: "omp",
      sessionId: "parent-id",
      nativeHandle: parentFile,
      cwd,
      lastActivityAt: "2026-04-30T12:01:00.000Z",
    }),
    makeImportableSession({
      provider: "omp",
      sessionId: "fresh-id",
      nativeHandle: freshFile,
      cwd,
      lastActivityAt: "2026-04-30T12:00:00.000Z",
    }),
  ];
  const listImportableSessions = vi.fn(async (options?: { limit?: number }) =>
    makeImportableSessionsResult(sessions.slice(0, options?.limit)),
  );

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["omp"], limit: 1 }),
    agentManager: { listAgents: () => [], listImportableSessions },
    agentStorage: {
      listAll: async () => [
        {
          id: "agent-omp",
          provider: "omp",
          persistence: { provider: "omp", sessionId: "child-id", nativeHandle: childFile },
        } as StoredAgentRecord,
      ],
    },
    providerSnapshotManager: { getProviderLabel: (provider: string) => provider },
  });

  // 链剔除 2 行（child+祖先）；窗口必须足够深，limit=1 仍要给到下面那条 fresh。
  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual([freshFile]);
  expect(result.filteredAlreadyImportedCount).toBe(2);
});

test("listImportableProviderSessions survives a resume-chain parent path that rejects on read", async () => {
  // S2 (RevServer B5)：parentSession 可以指向一个目录名 *.jsonl —— open() 成功、
  // handle.read() 拒绝（EISDIR；网络盘同形 EIO）。修复前该拒绝穿透 collect，
  // 整个 fetch_recent_provider_sessions 变 rpc_error（两态、含官方客户端）。
  const root = mkdtempSync(path.join(tmpdir(), "paseo-import-eisdir-"));
  importTestDirectories.push(root);
  const cwd = "/tmp/project";
  const dirParent = path.join(root, "2026-09-26T00-00-00-000Z_dir.jsonl");
  mkdirSync(dirParent);
  const childFile = path.join(root, "2026-09-30T00-00-00-000Z_child.jsonl");
  writeFileSync(
    childFile,
    `${JSON.stringify({ type: "session", id: "child-id", cwd, timestamp: "2026-09-30T00:00:00.000Z", parentSession: dirParent })}\n`,
  );
  const freshFile = path.join(root, "2026-09-29T00-00-00-000Z_fresh.jsonl");
  const sessions = [
    makeImportableSession({
      provider: "omp",
      sessionId: "child-id",
      nativeHandle: childFile,
      cwd,
      lastActivityAt: "2026-04-30T12:01:00.000Z",
    }),
    makeImportableSession({
      provider: "omp",
      sessionId: "fresh-id",
      nativeHandle: freshFile,
      cwd,
      lastActivityAt: "2026-04-30T12:00:00.000Z",
    }),
  ];
  const agentManager = {
    listAgents: () => [],
    listImportableSessions: async () => makeImportableSessionsResult(sessions),
  } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">;
  const agentStorage = {
    listAll: async () => [
      {
        id: "agent-omp",
        provider: "omp",
        persistence: { provider: "omp", sessionId: "child-id", nativeHandle: childFile },
      } as StoredAgentRecord,
    ],
  } satisfies Pick<AgentStorage, "listAll">;
  const providerSnapshotManager = { getProviderLabel: (provider: string) => provider };

  const filtered = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["omp"] }),
    agentManager,
    agentStorage,
    providerSnapshotManager,
  });
  expect(filtered.entries.map((entry) => entry.providerHandleId)).toEqual([freshFile]);
  expect(filtered.filteredAlreadyImportedCount).toBe(1);

  const marked = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["omp"], includeExisting: true }),
    agentManager,
    agentStorage,
    providerSnapshotManager,
  });
  expect(marked.entries.map((entry) => entry.existing)).toEqual([
    { agentId: "agent-omp", archived: false },
    undefined,
  ]);
});

test("listImportableProviderSessions tolerates a non-string persisted nativeHandle", async () => {
  // S3 (RevServer B5)：nativeHandle 在持久化 schema 里是 z.any()
  // （agent-projections.test 故意喂 { id: "native" }）。pre-B5 走模板字符串
  // 容忍任何值；B5 守卫直接 .toLowerCase() 把整个列表请求炸成 rpc_error。
  const cwd = "/tmp/project";
  const sessions = [
    makeImportableSession({
      provider: "omp",
      sessionId: "sess-1",
      cwd,
      lastActivityAt: "2026-04-30T12:01:00.000Z",
    }),
    makeImportableSession({
      provider: "omp",
      sessionId: "sess-2",
      cwd,
      lastActivityAt: "2026-04-30T12:00:00.000Z",
    }),
  ];
  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["omp"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () => makeImportableSessionsResult(sessions),
    },
    agentStorage: {
      listAll: async () => [
        {
          id: "agent-omp",
          provider: "omp",
          persistence: { provider: "omp", sessionId: "sess-1", nativeHandle: { id: "native" } },
        } as unknown as StoredAgentRecord,
      ],
    },
    providerSnapshotManager: { getProviderLabel: (provider: string) => provider },
  });
  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["sess-2"]);
  expect(result.filteredAlreadyImportedCount).toBe(1);
});

test.skipIf(process.platform !== "win32")(
  "listImportableProviderSessions claims case-drifted omp resume-chain ancestors",
  async () => {
    // S5 (RevServer B5)：omp 写 parentSession 用的是它当时的拼写，扫描行来自
    // readdir —— 大小写不敏感文件系统上二者可能只差大小写。认领必须走 omp 自己
    // parent-link 用的 sessionPathKey 折叠，否则漂移祖先行继续以双导入入口示人。
    const root = mkdtempSync(path.join(tmpdir(), "paseo-import-casefold-"));
    importTestDirectories.push(root);
    const cwd = "/tmp/project";
    const parentFile = path.join(root, "2026-09-26T00-00-00-000Z_Parent.jsonl");
    const driftedParent = path.join(root, "2026-09-26T00-00-00-000Z_PARENT.JSONL");
    const childFile = path.join(root, "2026-09-30T00-00-00-000Z_child.jsonl");
    writeFileSync(
      parentFile,
      `${JSON.stringify({ type: "session", id: "parent-id", cwd, timestamp: "2026-09-26T00:00:00.000Z" })}\n`,
    );
    writeFileSync(
      childFile,
      `${JSON.stringify({ type: "session", id: "child-id", cwd, timestamp: "2026-09-30T00:00:00.000Z", parentSession: driftedParent })}\n`,
    );
    const sessions = [
      makeImportableSession({
        provider: "omp",
        sessionId: "child-id",
        nativeHandle: childFile,
        cwd,
        lastActivityAt: "2026-04-30T12:01:00.000Z",
      }),
      // 扫描行 = 磁盘拼写；omp 写进 child 头的是漂移拼写。
      makeImportableSession({
        provider: "omp",
        sessionId: "parent-id",
        nativeHandle: parentFile,
        cwd,
        lastActivityAt: "2026-04-30T12:00:00.000Z",
      }),
    ];
    const agentManager = {
      listAgents: () => [],
      listImportableSessions: async () => makeImportableSessionsResult(sessions),
    } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">;
    const agentStorage = {
      listAll: async () => [
        {
          id: "agent-omp",
          provider: "omp",
          persistence: { provider: "omp", sessionId: "child-id", nativeHandle: childFile },
        } as StoredAgentRecord,
      ],
    } satisfies Pick<AgentStorage, "listAll">;
    const providerSnapshotManager = { getProviderLabel: (provider: string) => provider };

    const filtered = await listImportableProviderSessions({
      request: makeRequest({ cwd, providers: ["omp"] }),
      agentManager,
      agentStorage,
      providerSnapshotManager,
    });
    expect(filtered.entries).toEqual([]);
    expect(filtered.filteredAlreadyImportedCount).toBe(2);

    const marked = await listImportableProviderSessions({
      request: makeRequest({ cwd, providers: ["omp"], includeExisting: true }),
      agentManager,
      agentStorage,
      providerSnapshotManager,
    });
    expect(marked.entries.map((entry) => [entry.providerHandleId, entry.existing])).toEqual([
      [childFile, { agentId: "agent-omp", archived: false }],
      [parentFile, { agentId: "agent-omp", archived: false }],
    ]);
  },
);

test("listImportableProviderSessions keeps metadata-generation sessions hidden under includeExisting", async () => {
  // B5-IMPORT2 裁定（用户明示「那就不显示 metadata」）：恒隐，两态一致。
  const cwd = "/tmp/project";
  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["codex"], includeExisting: true }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () =>
        makeImportableSessionsResult([
          makeImportableSession({
            sessionId: "metadata-session",
            nativeHandle: "metadata-handle",
            cwd,
            lastActivityAt: "2026-04-30T12:05:00.000Z",
            firstPrompt:
              "Generate metadata for a coding agent based on the user prompt.\nTitle: short descriptive label (<= 40 chars).",
          }),
        ]),
    } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
    agentStorage: { listAll: async () => [] } satisfies Pick<AgentStorage, "listAll">,
    providerSnapshotManager: { getProviderLabel: () => "Codex" },
  });

  expect(result.entries).toEqual([]);
});

test("listImportableProviderSessions keeps realpath-equivalent cwd matches", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-import-cwd-"));
  const realCwd = path.join(root, "real-project");
  const linkedCwd = path.join(root, "linked-project");
  mkdirSync(realCwd, { recursive: true });
  symlinkSync(realCwd, linkedCwd, directorySymlinkType);
  const persistedCwd = realpathSync(linkedCwd);

  const result = await listImportableProviderSessions({
    request: makeRequest({ cwd: linkedCwd, providers: ["pi"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () =>
        makeImportableSessionsResult([
          makeImportableSession({
            provider: "pi",
            sessionId: "pi-session",
            nativeHandle: "pi-handle",
            cwd: persistedCwd,
            title: "Pi session",
            lastActivityAt: "2026-04-30T12:00:00.000Z",
            firstPrompt: "remember this",
          }),
        ]),
    } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
    agentStorage: await storageHolding(),
    providerSnapshotManager: { getProviderLabel: () => "Pi" },
  });

  expect(result.entries.map((entry) => entry.providerHandleId)).toEqual(["pi-handle"]);
});

test("listImportableProviderSessions counts claimedTotal over the full claim index, deduped by conversation", async () => {
  // F24 根因=两口径不同轴：徽标只落在（agent ∩ 返回窗 ∩ handle 命中）的行上，
  // 对话列表数=全部在册 agent。claimedTotal 报后者：窗外存量要算进去（本例
  // agent-old 的 transcript 已被扫描窗甩掉，没有行可标），一个 agent 的多个
  // key（sessionId/nativeHandle/resume 链祖先/大小写折叠拼法）只算一条会话。
  const root = mkdtempSync(path.join(tmpdir(), "paseo-import-claimed-"));
  importTestDirectories.push(root);
  const cwd = "/tmp/project";
  const parentFile = path.join(root, "2026-09-26T00-00-00-000Z_parent.jsonl");
  const childFile = path.join(root, "2026-09-30T00-00-00-000Z_child.jsonl");
  writeFileSync(
    parentFile,
    `${JSON.stringify({ type: "session", id: "parent-id", cwd, timestamp: "2026-09-26T00:00:00.000Z" })}\n`,
  );
  writeFileSync(
    childFile,
    `${JSON.stringify({ type: "session", id: "child-id", cwd, timestamp: "2026-09-30T00:00:00.000Z", parentSession: parentFile })}\n`,
  );
  // 窗内三行：一条被 agent-in-window 认领、两条是 agent-chain 的同一会话
  // （现行 + 祖先），第四条 h-free 无人认领=唯一还能导入的行。
  const listed = [
    makeImportableSession({
      sessionId: "s-in",
      nativeHandle: "h-in",
      cwd,
      lastActivityAt: "2026-04-30T12:03:00.000Z",
    }),
    makeImportableSession({
      provider: "omp",
      sessionId: "child-id",
      nativeHandle: childFile,
      cwd,
      lastActivityAt: "2026-04-30T12:02:00.000Z",
    }),
    makeImportableSession({
      provider: "omp",
      sessionId: "parent-id",
      nativeHandle: parentFile,
      cwd,
      lastActivityAt: "2026-04-30T12:01:00.000Z",
    }),
    makeImportableSession({
      sessionId: "s-free",
      nativeHandle: "h-free",
      cwd,
      lastActivityAt: "2026-04-30T12:00:00.000Z",
    }),
  ];
  const listImportableSessions = vi.fn(async (options?: { limit?: number; query?: string }) =>
    options?.query
      ? makeImportableSessionsResult([])
      : makeImportableSessionsResult(listed.slice(0, options?.limit)),
  );
  const agentManager = {
    listAgents: () => [],
    listImportableSessions,
  } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">;
  const agentStorage = {
    listAll: async () =>
      [
        {
          id: "agent-in-window",
          provider: "codex",
          persistence: { provider: "codex", sessionId: "s-in", nativeHandle: "h-in" },
        },
        // 窗外存量：listing 根本不返回它的 transcript。
        {
          id: "agent-old",
          provider: "codex",
          archivedAt: "2026-04-29T00:00:00.000Z",
          persistence: { provider: "codex", sessionId: "s-old", nativeHandle: "h-old" },
        },
        {
          id: "agent-chain",
          provider: "omp",
          persistence: { provider: "omp", sessionId: "child-id", nativeHandle: childFile },
        },
      ] as StoredAgentRecord[],
  } satisfies Pick<AgentStorage, "listAll">;
  const providerSnapshotManager = { getProviderLabel: (provider: string) => provider };

  const windowed = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["codex", "omp"], limit: 1 }),
    agentManager,
    agentStorage,
    providerSnapshotManager,
  });
  expect(windowed.entries.map((entry) => entry.providerHandleId)).toEqual(["h-free"]);
  expect(windowed.claimedTotal).toBe(3);

  // 搜索窗是另一条 limit/scanLimit 路径：一行不剩也不动全量计数。
  const searched = await listImportableProviderSessions({
    request: makeRequest({ cwd, providers: ["codex", "omp"], query: "no-such-session" }),
    agentManager,
    agentStorage,
    providerSnapshotManager,
  });
  expect(searched.entries).toEqual([]);
  expect(searched.claimedTotal).toBe(3);
});

test("normalizeProviderSessionDisplayCwd folds Windows spellings and leaves POSIX case alone", () => {
  // 追加口径钉的等值对：同一目录的两种写法必须归一到同一串。
  expect(normalizeProviderSessionDisplayCwd("c:\\work\\paseo-go")).toBe("C:/work/paseo-go");
  expect(normalizeProviderSessionDisplayCwd("c:\\work\\paseo-go")).toBe(
    normalizeProviderSessionDisplayCwd("C:/work/paseo-go"),
  );
  expect(normalizeProviderSessionDisplayCwd("C:\\work\\paseo-go\\")).toBe("C:/work/paseo-go");
  expect(normalizeProviderSessionDisplayCwd("C:\\C:\\Users\\K\\Work\\Game\\IdleGame")).toBe(
    "C:/Users/K/Work/Game/IdleGame",
  );
  expect(normalizeProviderSessionDisplayCwd("/C:/Users/K")).toBe("C:/Users/K");
  expect(normalizeProviderSessionDisplayCwd("/C:/Users/K/Work/Game/temp/CardDemo")).toBe(
    "C:/Users/K/Work/Game/temp/CardDemo",
  );
  expect(normalizeProviderSessionDisplayCwd("c:/work//paseo-go/./.dev")).toBe(
    "C:/work/paseo-go/.dev",
  );
  expect(normalizeProviderSessionDisplayCwd("\\\\?\\c:\\work\\paseo-go")).toBe("C:/work/paseo-go");
  expect(normalizeProviderSessionDisplayCwd("\\\\server\\share\\repo")).toBe("//server/share/repo");
  // POSIX 大小写有意义（/home/User 与 /home/user 是两个目录）→ 原样返回。
  expect(normalizeProviderSessionDisplayCwd("/home/User/Project")).toBe("/home/User/Project");
});

// REVIEW-B8-06 (P3): the function's own `\\?\` contract had a divergent sibling shape.
// The self-written prefix regex only dropped `\\?\`, leaving `UNC\server\share\repo` —
// which hits none of the three Windows shapes and came back verbatim, device prefix and
// all. The truth source utils/path.ts stripWindowsNamespacePrefix rebuilds the UNC device
// form to `\\server\share\repo` first, so the device spelling must display exactly like
// the plain UNC form the line above pins (`//server/share/repo` after the display fold).
test("normalizeProviderSessionDisplayCwd rebuilds the \\\\?\\UNC\\ device form (REVIEW-B8-06)", () => {
  expect(normalizeProviderSessionDisplayCwd("\\\\?\\UNC\\server\\share\\repo")).toBe(
    "//server/share/repo",
  );
  expect(normalizeProviderSessionDisplayCwd("\\\\?\\UNC\\server\\share\\repo")).toBe(
    normalizeProviderSessionDisplayCwd("\\\\server\\share\\repo"),
  );
  // The share root itself: the trailing separator IS the path (the function's root rule),
  // and the device form must land on exactly what the plain form already produced.
  expect(normalizeProviderSessionDisplayCwd("\\\\?\\UNC\\server\\share")).toBe(
    normalizeProviderSessionDisplayCwd("\\\\server\\share"),
  );
  expect(normalizeProviderSessionDisplayCwd("\\\\?\\UNC\\server\\share")).toBe("//server/share/");
  // The non-Windows passthrough is the guard's job, not a win32 round-trip: a POSIX
  // path with `..` segments comes back verbatim, never folded (REVIEW-B8-06 keeps it).
  expect(normalizeProviderSessionDisplayCwd("/home/user/../Project")).toBe("/home/user/../Project");
});

test("listImportableProviderSessions projects a Windows cwd in one spelling without touching the handle", async () => {
  const windowsCwd = "c:\\work\\paseo-go";
  const transcript = "c:\\Users\\K\\.omp\\agent\\2026-10-01_chat.jsonl";
  const result = await listImportableProviderSessions({
    request: makeRequest({ providers: ["omp"] }),
    agentManager: {
      listAgents: () => [],
      listImportableSessions: async () =>
        makeImportableSessionsResult([
          makeImportableSession({
            provider: "omp",
            sessionId: "omp-session",
            nativeHandle: transcript,
            cwd: windowsCwd,
            lastActivityAt: "2026-04-30T12:00:00.000Z",
          }),
        ]),
    } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
    agentStorage: { listAll: async () => [] } satisfies Pick<AgentStorage, "listAll">,
    providerSnapshotManager: { getProviderLabel: () => "OMP" },
  });

  expect(result.entries[0]?.cwd).toBe("C:/work/paseo-go");
  // handle=认领键/去重键的输入，一个字符都不能动。
  expect(result.entries[0]?.providerHandleId).toBe(transcript);
  expect(result.claimedTotal).toBe(0);
});

test("listImportableProviderSessions rejects invalid since values", async () => {
  await expect(
    listImportableProviderSessions({
      request: makeRequest({ since: "not-a-date" }),
      agentManager: {
        listAgents: () => [],
        listImportableSessions: async () => makeImportableSessionsResult([]),
      } satisfies Pick<AgentManager, "listAgents" | "listImportableSessions">,
      agentStorage: await storageHolding(),
      providerSnapshotManager: { getProviderLabel: () => "" },
    }),
  ).rejects.toMatchObject(
    new ImportSessionsRequestError("invalid_since", "Invalid recent provider sessions since"),
  );
});

test("normalizeImportAgentRequest accepts new and legacy import handle shapes", () => {
  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "new-shape",
      providerId: "custom-codex",
      providerHandleId: "thread-1",
    }),
  ).toEqual({
    requestId: "new-shape",
    provider: "custom-codex",
    providerHandleId: "thread-1",
  });

  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "legacy-shape",
      provider: "codex",
      sessionId: "thread-2",
    }),
  ).toEqual({
    requestId: "legacy-shape",
    provider: "codex",
    providerHandleId: "thread-2",
  });
});

test("normalizeImportAgentRequest carries a request for a new workspace", () => {
  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "new-workspace",
      providerId: "codex",
      providerHandleId: "thread-1",
      cwd: "/tmp/repo",
      newWorkspace: true,
    }),
  ).toEqual({
    requestId: "new-workspace",
    provider: "codex",
    providerHandleId: "thread-1",
    cwd: "/tmp/repo",
    newWorkspace: true,
  });
});

test("normalizeImportAgentRequest rejects a request for both an existing and a new workspace", () => {
  expect(
    normalizeImportAgentRequest({
      type: "import_agent_request",
      requestId: "conflicting-placement",
      providerId: "codex",
      providerHandleId: "thread-1",
      cwd: "/tmp/repo",
      workspaceId: "wks_0000000000000001",
      newWorkspace: true,
    }),
  ).toEqual({ error: "Import targets either workspaceId or a new workspace, not both" });
});

function makeStoredProviderSession(input: {
  id: string;
  cwd: string;
  sessionId: string;
  nativeHandle?: string;
  workspaceId?: string;
  labels?: Record<string, string>;
  archivedAt?: string | null;
}): StoredAgentRecord {
  return {
    id: input.id,
    provider: "codex",
    cwd: input.cwd,
    workspaceId: input.workspaceId ?? "ws-archived",
    createdAt: "2026-04-30T10:00:00.000Z",
    updatedAt: "2026-04-30T11:00:00.000Z",
    lastActivityAt: "2026-04-30T10:30:00.000Z",
    lastUserMessageAt: null,
    labels: input.labels ?? {},
    // What reading a stored record back fills in.
    metadata: {},
    lastStatus: "closed",
    config: {},
    persistence: {
      provider: "codex",
      sessionId: input.sessionId,
      nativeHandle: input.nativeHandle ?? input.sessionId,
      metadata: { provider: "codex", cwd: input.cwd },
    },
    archivedAt: input.archivedAt === undefined ? "2026-04-30T12:00:00.000Z" : input.archivedAt,
  };
}

class ProviderImportHarness {
  readonly storage: AgentStorage;
  readonly manager: ImportSessionAgentManager;
  readonly snapshot: ManagedAgent;
  readonly freshImports: unknown[] = [];
  readonly closedAgentIds: string[] = [];
  /** R4-30: the handles this fake provider currently lists as importable. */
  importableHandleIds: string[];
  timeline: AgentTimelineItem[] = [];
  activeAgent: ManagedAgent | null = null;
  resumeError: Error | null = null;
  reconcileError: Error | null = null;
  resumeAttempts = 0;
  reconcileAttempts = 0;
  storedHistory = false;
  private unarchiveWait: Promise<void> | null = null;
  private releaseUnarchive: (() => void) | null = null;

  private constructor(input: { storage: AgentStorage; snapshot: ManagedAgent }) {
    this.storage = input.storage;
    this.snapshot = input.snapshot;
    this.importableHandleIds = [input.snapshot.persistence?.sessionId ?? ""];
    this.manager = {
      importProviderSession: async (request: unknown) => {
        this.freshImports.push(request);
        this.activeAgent = this.snapshot;
        return this.snapshot;
      },
      unarchiveSnapshot: async (
        agentId: string,
        updates?: { workspaceId?: string; labels?: Record<string, string | null> },
      ) => {
        if (this.unarchiveWait) {
          await this.unarchiveWait;
        }
        const record = await this.storage.get(agentId);
        if (!record?.archivedAt) {
          return false;
        }
        const labels = { ...record.labels };
        for (const [key, value] of Object.entries(updates?.labels ?? {})) {
          if (value === null) {
            delete labels[key];
          } else {
            labels[key] = value;
          }
        }
        await this.storage.upsert({
          ...record,
          workspaceId: updates?.workspaceId ?? record.workspaceId,
          labels,
          archivedAt: null,
        });
        return true;
      },
      notifyAgentState: () => {},
      getAgent: () => this.activeAgent,
      ensureAgentInitialized: createTestEnsureAgentInitialized(() => this.activeAgent),
      getRegisteredProviderIds: () => ["codex"],
      loadAgentFromRecord: async () => {
        this.resumeAttempts += 1;
        if (this.resumeError) {
          this.activeAgent = this.snapshot;
          throw this.resumeError;
        }
        this.activeAgent = this.snapshot;
        return this.snapshot;
      },
      describeTimeline: async () => ({
        epoch: "epoch",
        seq: this.timeline.length,
        size: this.timeline.length,
        retirementCount: 0,
        activeSegmentStartSeq: 0,
        rewind: null,
        providerSwitch: null,
      }),
      hasStoredHistory: async () => this.storedHistory,
      reconcileProviderHistory: async () => {
        this.reconcileAttempts += 1;
        if (this.reconcileError) {
          throw this.reconcileError;
        }
        return { kind: "unchanged" };
      },
      closeAgent: async (agentId: string) => {
        this.closedAgentIds.push(agentId);
        this.activeAgent = null;
      },
      archiveSnapshot: async (agentId: string, archivedAt: string) => {
        const record = await this.storage.get(agentId);
        if (!record) {
          throw new Error("Agent not found: " + agentId);
        }
        const archived = { ...record, archivedAt };
        await this.storage.upsert(archived);
        return archived;
      },
      listImportableSessions: async () =>
        makeImportableSessionsResult(
          this.importableHandleIds.map((handleId) =>
            makeImportableSession({
              sessionId: handleId,
              cwd: this.snapshot.cwd,
              lastActivityAt: "2026-04-30T00:00:00.000Z",
            }),
          ),
        ),
    } satisfies ImportSessionAgentManager;
  }

  static async create(
    input: {
      id?: string;
      cwd?: string;
      sessionId?: string;
      nativeHandle?: string;
    } = {},
  ): Promise<ProviderImportHarness> {
    const directory = mkdtempSync(path.join(tmpdir(), "provider-import-"));
    importTestDirectories.push(directory);
    const storage = new AgentStorage(path.join(directory, "agents"), createTestLogger());
    await storage.initialize();
    const cwd = input.cwd ?? "/tmp/imported-agent";
    const sessionId = input.sessionId ?? "thread-imported";
    const snapshot = makeManagedAgent({
      id: input.id,
      provider: "codex",
      cwd,
      sessionId,
      nativeHandle: input.nativeHandle,
    });
    return new ProviderImportHarness({ storage, snapshot });
  }

  async seed(record: StoredAgentRecord): Promise<void> {
    await this.storage.upsert(record);
  }

  blockUnarchive(): () => void {
    this.unarchiveWait = new Promise<void>((resolve) => {
      this.releaseUnarchive = resolve;
    });
    return () => {
      this.releaseUnarchive?.();
      this.unarchiveWait = null;
      this.releaseUnarchive = null;
    };
  }

  import(input: { providerHandleId: string; cwd?: string; labels?: Record<string, string> }) {
    return importProviderSession({
      request: {
        requestId: "import-thread",
        provider: "codex",
        providerHandleId: input.providerHandleId,
        cwd: input.cwd,
        labels: input.labels,
      },
      workspaceProvisioning: createImportWorkspace("ws-restored"),
      agentManager: this.manager,
      agentStorage: this.storage,
      logger: createTestLogger(),
    });
  }
}

test("importProviderSession uses the provider import path with the requested labels", async () => {
  const harness = await ProviderImportHarness.create();
  harness.timeline = [
    { type: "user_message", text: "Trace recent provider sessions" },
    { type: "assistant_message", text: "I will inspect the provider listing." },
  ];

  const result = await harness.import({
    providerHandleId: "thread-imported",
    cwd: "/tmp/imported-agent",
    labels: { source: "import" },
  });

  expect(harness.freshImports).toEqual([
    {
      provider: "codex",
      providerHandleId: "thread-imported",
      cwd: "/tmp/imported-agent",
      workspaceId: "ws-restored",
      assertWorkspaceActive: expect.any(Function),
      labels: { source: "import" },
    },
  ]);
  expect(result).toEqual({
    snapshot: harness.snapshot,
    timelineSize: 2,
    createdWorkspace: null,
  });
});

test("importProviderSession refuses a handle the provider does not list (R4-30)", async () => {
  // `providerHandleId` is a client string that becomes the persisted handle
  // the transcript watcher tails for the agent's whole life. Only handles the
  // provider itself lists right now may reach storage.
  const harness = await ProviderImportHarness.create();
  await expect(
    harness.import({
      providerHandleId: "/home/victim/.omp/sessions/planted.jsonl",
      cwd: "/tmp/imported-agent",
    }),
  ).rejects.toThrow("Provider session is not currently importable");
  expect(harness.freshImports).toEqual([]);

  // Once the provider lists it, the same import proceeds.
  harness.importableHandleIds.push("/home/victim/.omp/sessions/planted.jsonl");
  await expect(
    harness.import({
      providerHandleId: "/home/victim/.omp/sessions/planted.jsonl",
      cwd: "/tmp/imported-agent",
    }),
  ).resolves.toMatchObject({ snapshot: { id: harness.snapshot.id } });
  expect(harness.freshImports).toHaveLength(1);
});

test("importProviderSession rejects a provider session with an active stored owner", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-active" });
  await harness.seed(
    makeStoredProviderSession({
      id: harness.snapshot.id,
      cwd: harness.snapshot.cwd,
      sessionId: "thread-active",
      archivedAt: null,
    }),
  );

  await expect(
    harness.import({ providerHandleId: "thread-active", cwd: harness.snapshot.cwd }),
  ).rejects.toThrow("Provider session is already imported: thread-active");
  expect(harness.freshImports).toEqual([]);
});

test("importProviderSession restores an archived session as the same standalone agent", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-archived" });
  harness.timeline = [{ type: "user_message", text: "restored" }];
  const archived = makeStoredProviderSession({
    id: harness.snapshot.id,
    cwd: harness.snapshot.cwd,
    sessionId: "thread-archived",
    labels: { existing: "label", [PARENT_AGENT_ID_LABEL]: "archived-parent" },
  });
  await harness.seed(archived);

  const result = await harness.import({
    providerHandleId: "thread-archived",
    cwd: harness.snapshot.cwd,
    labels: { source: "reimport" },
  });

  expect(result).toEqual({
    snapshot: harness.snapshot,
    timelineSize: 1,
    createdWorkspace: null,
  });
  expect(await harness.storage.get(harness.snapshot.id)).toMatchObject({
    id: harness.snapshot.id,
    workspaceId: "ws-restored",
    labels: { existing: "label", source: "reimport" },
    archivedAt: null,
  });
  expect((await harness.storage.get(harness.snapshot.id))?.labels).not.toHaveProperty(
    PARENT_AGENT_ID_LABEL,
  );
  expect((await harness.storage.get(harness.snapshot.id))?.labels).toHaveProperty(
    IMPORTED_PROVIDER_SESSION_LABEL,
    "true",
  );
  expect(harness.resumeAttempts).toBe(1);
  expect(harness.freshImports).toEqual([]);
});

test("importProviderSession rejects an archived session from a different cwd before restoring", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-other-cwd" });
  const archived = makeStoredProviderSession({
    id: harness.snapshot.id,
    cwd: "/tmp/other-agent",
    sessionId: "thread-other-cwd",
  });
  await harness.seed(archived);

  await expect(
    harness.import({ providerHandleId: "thread-other-cwd", cwd: "/tmp/target-agent" }),
  ).rejects.toThrow("Provider session cwd does not match import cwd: thread-other-cwd");
  expect(await harness.storage.get(harness.snapshot.id)).toEqual(archived);
  expect(harness.resumeAttempts).toBe(0);
});

test("importProviderSession restores storage and closes a partial runtime when loading fails", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-stale" });
  const archived = makeStoredProviderSession({
    id: harness.snapshot.id,
    cwd: harness.snapshot.cwd,
    sessionId: "thread-stale",
  });
  await harness.seed(archived);
  harness.resumeError = new Error("provider session is unavailable");

  await expect(
    harness.import({ providerHandleId: "thread-stale", cwd: harness.snapshot.cwd }),
  ).rejects.toThrow("provider session is unavailable");

  expect(await harness.storage.get(harness.snapshot.id)).toEqual(archived);
  expect(harness.activeAgent).toBeNull();
  expect(harness.closedAgentIds).toEqual([harness.snapshot.id]);
});

test("importProviderSession restores storage and closes the runtime when history reconciliation fails", async () => {
  const harness = await ProviderImportHarness.create({ sessionId: "thread-reconcile-fails" });
  const archived = makeStoredProviderSession({
    id: harness.snapshot.id,
    cwd: harness.snapshot.cwd,
    sessionId: "thread-reconcile-fails",
  });
  await harness.seed(archived);
  harness.storedHistory = true;
  harness.reconcileError = new Error("provider history read failed");

  await expect(
    harness.import({ providerHandleId: "thread-reconcile-fails", cwd: harness.snapshot.cwd }),
  ).rejects.toThrow("provider history read failed");

  expect(await harness.storage.get(harness.snapshot.id)).toEqual(archived);
  expect(harness.activeAgent).toBeNull();
  expect(harness.closedAgentIds).toEqual([harness.snapshot.id]);
});

test("importProviderSession serializes legacy and native aliases for one archived session", async () => {
  const harness = await ProviderImportHarness.create({
    sessionId: "legacy-thread",
    nativeHandle: "native-thread",
  });
  await harness.seed(
    makeStoredProviderSession({
      id: harness.snapshot.id,
      cwd: harness.snapshot.cwd,
      sessionId: "legacy-thread",
      nativeHandle: "native-thread",
    }),
  );
  const releaseUnarchive = harness.blockUnarchive();

  const winningRestore = harness.import({
    providerHandleId: "native-thread",
    cwd: harness.snapshot.cwd,
  });
  const duplicateRestore = harness.import({
    providerHandleId: "legacy-thread",
    cwd: harness.snapshot.cwd,
  });
  releaseUnarchive();

  await expect(winningRestore).resolves.toMatchObject({
    snapshot: { id: harness.snapshot.id },
    timelineSize: 0,
  });
  await expect(duplicateRestore).rejects.toThrow(
    "Provider session is already imported: legacy-thread",
  );
  expect(harness.resumeAttempts).toBe(1);
  expect(harness.closedAgentIds).toEqual([]);
});

test("importProviderSession requires cwd from the selected provider row", async () => {
  const harness = await ProviderImportHarness.create();

  await expect(harness.import({ providerHandleId: "thread-imported" })).rejects.toThrow(
    "Import requires cwd from the selected provider session",
  );
});

// B9-SUBACT (F31 ruling B+, card §5) + B9-05 (REVIEW-B9-05, ruling A): the
// import screen's 子行实况. The watcher's verdict replaces the scan's mtime
// estimate only where it is the FRESHER answer: a positive verdict lights a
// dark row, and a negative one goes dark only when the estimate is not already
// positive — mtime is monotonic, so a cached scan can never out-vote a write
// the list's own scan just saw. Everything the watcher has no verdict for
// (unobserved parents, post-scan arrivals, other providers, and a manager
// without the channel at all) keeps the estimate.
test("listImportableProviderSessions overlays the watcher's live verdict on observed omp children", async () => {
  const childLive = "/tmp/omp-sessions/parent/Explore.jsonl";
  const childQuiet = "/tmp/omp-sessions/parent/Worker.jsonl";
  const childDecayed = "/tmp/omp-sessions/parent/Old.jsonl";
  const childUnwatched = "/tmp/omp-sessions/other/Late.jsonl";
  const claudeChild = "/tmp/claude-sessions/parent/Explore.jsonl";
  const rows: Array<{ handle: string; provider: string; estimate: boolean }> = [
    // Stale by mtime, LIVE by the watcher: the 可能活跃 chip must light up.
    { handle: childLive, provider: "omp", estimate: false },
    // Fresh by mtime, quiet by the watcher's CACHED scan: the write landed
    // after that scan, so the fresher estimate wins (B9-05: the chip stays lit).
    { handle: childQuiet, provider: "omp", estimate: true },
    // Quiet by BOTH sources — the honest decay: the overlay applies and the
    // chip goes dark (ruling A never blocks the decay's goes-dark path).
    { handle: childDecayed, provider: "omp", estimate: false },
    // Under an UNOBSERVED parent (verdict null): the estimate stands.
    { handle: childUnwatched, provider: "omp", estimate: true },
    // No child layout outside omp: never consulted, estimate stands.
    { handle: claudeChild, provider: "claude", estimate: true },
  ];
  const verdicts: Record<string, boolean | null> = {
    [childLive]: true,
    [childQuiet]: false,
    [childDecayed]: false,
  };
  const listing = async () =>
    makeImportableSessionsResult(
      rows.map((row) => {
        const session = makeImportableSession({
          provider: row.provider,
          sessionId: row.handle,
          nativeHandle: row.handle,
          lastActivityAt: "2026-04-30T12:00:00.000Z",
        });
        session.looksActive = row.estimate;
        return session;
      }),
    );
  const base = {
    request: makeRequest({ limit: 10 }),
    agentStorage: { listAll: async () => [] },
    providerSnapshotManager: { getProviderLabel: (provider: string) => provider },
  };

  const overlaid = await listImportableProviderSessions({
    ...base,
    agentManager: {
      listAgents: () => [],
      listImportableSessions: listing,
      subagentLiveState: (transcriptPath: string) => verdicts[transcriptPath] ?? null,
    },
  });
  const byHandle = new Map(overlaid.entries.map((entry) => [entry.providerHandleId, entry]));
  expect(byHandle.get(childLive)?.looksActive).toBe(true);
  expect(byHandle.get(childQuiet)?.looksActive).toBe(true);
  expect(byHandle.get(childDecayed)?.looksActive).toBe(false);
  expect(byHandle.get(childUnwatched)?.looksActive).toBe(true);
  expect(byHandle.get(claudeChild)?.looksActive).toBe(true);

  // A manager without the live channel (every pre-B9 caller, and the type's
  // Partial) is indistinguishable from "nobody watches": estimates all stand.
  const estimated = await listImportableProviderSessions({
    ...base,
    agentManager: { listAgents: () => [], listImportableSessions: listing },
  });
  expect(estimated.entries.map((entry) => entry.looksActive)).toEqual([
    false,
    true,
    false,
    true,
    true,
  ]);
});

// B9-05 (REVIEW-B9-05, ruling A) at the real seam: a genuine watcher whose
// last scan cached the child STALE, then the child wakes back up, then the
// import list runs its own (fresher) scan. The cached negative verdict must
// not darken the freshly-written row — pre-fix this exact shape showed a
// running subagent as idle for up to a full scan interval.
test("a watcher scan older than the list scan cannot darken a freshly-written child (B9-05)", async () => {
  const work = mkdtempSync(path.join(tmpdir(), "import-overlay-scan-lag-"));
  const transcript = path.join(work, "sessions", "parent.jsonl");
  mkdirSync(path.dirname(transcript), { recursive: true });
  writeFileSync(
    transcript,
    `${JSON.stringify({ type: "session", id: "sess-lag", cwd: work, timestamp: "2026-10-02T00:00:00.000Z" })}\n`,
  );
  const childDir = transcript.slice(0, -".jsonl".length);
  mkdirSync(childDir, { recursive: true });
  const child = path.join(childDir, "Explore.jsonl");
  writeFileSync(child, '{"type":"session","id":"sess-child"}\n');
  const stale = Date.now() - 10 * 60 * 1000;
  utimesSync(child, new Date(stale), new Date(stale));
  utimesSync(transcript, new Date(stale), new Date(stale));

  const candidate: TranscriptWatchCandidate = {
    agentId: "agent-lag",
    provider: "omp",
    persistence: { provider: "omp", sessionId: "sess-lag", nativeHandle: transcript },
    cwd: work,
    baselineBytes: null,
    updatedAtMs: Date.now(),
    lastWriterSelf: false,
  };
  const service = new TranscriptWatchService({
    logger: createTestLogger(),
    statPollIntervalMs: 60 * 60 * 1000,
    maxWatchers: 0,
    attachThrottleMs: 0,
    chainFollowIntervalMs: 0,
    listCandidates: async () => [candidate],
    onChange: async () => {},
  });
  try {
    // The first scan caches the child stale…
    await service.attach(candidate);
    expect(service.subagentLiveState(child)).toBe(false);

    // …then the subagent wakes back up, and the list's own scan (which runs
    // after the touch) estimates the row fresh.
    const now = new Date();
    utimesSync(child, now, now);
    const session = makeImportableSession({
      provider: "omp",
      sessionId: child,
      nativeHandle: child,
      lastActivityAt: now.toISOString(),
    });
    session.looksActive = true;

    const overlaid = await listImportableProviderSessions({
      request: makeRequest({ limit: 10 }),
      agentStorage: { listAll: async () => [] },
      providerSnapshotManager: { getProviderLabel: (provider: string) => provider },
      agentManager: {
        listAgents: () => [],
        listImportableSessions: async () => makeImportableSessionsResult([session]),
        subagentLiveState: (transcriptPath: string) => service.subagentLiveState(transcriptPath),
      },
    });
    expect(overlaid.entries[0]?.looksActive).toBe(true);

    // The other direction still holds: with no new sweep the watcher's cache
    // still says stale, and an estimate that agrees with it goes dark — the
    // decay's goes-dark path is untouched by ruling A.
    const relapsed = makeImportableSession({
      provider: "omp",
      sessionId: child,
      nativeHandle: child,
      lastActivityAt: new Date(stale).toISOString(),
    });
    relapsed.looksActive = false;
    const dark = await listImportableProviderSessions({
      request: makeRequest({ limit: 10 }),
      agentStorage: { listAll: async () => [] },
      providerSnapshotManager: { getProviderLabel: (provider: string) => provider },
      agentManager: {
        listAgents: () => [],
        listImportableSessions: async () => makeImportableSessionsResult([relapsed]),
        subagentLiveState: (transcriptPath: string) => service.subagentLiveState(transcriptPath),
      },
    });
    expect(dark.entries[0]?.looksActive).toBe(false);
  } finally {
    service.stop();
    rmSync(work, { recursive: true, force: true });
  }
});

interface ReimportTranscriptEntry {
  item: AgentTimelineItem;
  timestamp?: string;
}

class ReimportableDiskSession implements AgentSession {
  readonly capabilities = { ...TEST_CAPABILITIES, supportsRewindConversation: true };
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turnCounter = 0;
  private streamedOnce = false;

  constructor(
    private readonly config: AgentSessionConfig,
    private readonly sessionId: string,
    private readonly diskTranscript: ReimportTranscriptEntry[],
    private readonly options: {
      supportsHistoryReplay?: boolean;
      oneShotReplay?: boolean;
      onStreamHistory?: () => void;
    } = {},
  ) {}

  async run() {
    return { sessionId: this.sessionId, finalText: "", timeline: [] };
  }

  async startTurn(
    prompt: AgentPromptInput,
    options?: AgentRunOptions,
  ): Promise<{ turnId: string }> {
    const turnIndex = ++this.turnCounter;
    const turnId = `turn-${turnIndex}`;
    const text = typeof prompt === "string" ? prompt : prompt.text;
    const providerMessageId = `provider-user-${turnIndex}`;
    const assistantMessageId = `provider-assistant-${turnIndex}`;
    const replyText = `Reply to: ${text}`;

    this.diskTranscript.push(
      {
        item: { type: "user_message", text, messageId: providerMessageId },
        timestamp: "2026-04-30T10:00:00.000Z",
      },
      {
        item: { type: "assistant_message", text: replyText, messageId: assistantMessageId },
        timestamp: "2026-04-30T10:00:01.000Z",
      },
    );

    setTimeout(() => {
      this.push({ type: "turn_started", provider: this.config.provider, turnId });
      this.push({
        type: "timeline",
        provider: this.config.provider,
        turnId,
        item: {
          type: "user_message",
          text,
          messageId: providerMessageId,
          ...(options?.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
        },
      });
      this.push({
        type: "timeline",
        provider: this.config.provider,
        turnId,
        item: { type: "assistant_message", text: replyText, messageId: assistantMessageId },
      });
      this.push({ type: "turn_completed", provider: this.config.provider, turnId });
    }, 0);

    return { turnId };
  }

  private push(event: AgentStreamEvent): void {
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {
    this.options.onStreamHistory?.();
    if (this.options.supportsHistoryReplay === false) {
      return;
    }
    if (this.options.oneShotReplay && this.streamedOnce) {
      return;
    }
    this.streamedOnce = true;
    for (const entry of this.diskTranscript) {
      yield {
        type: "timeline",
        provider: this.config.provider,
        item: entry.item,
        ...(entry.timestamp ? { timestamp: entry.timestamp } : {}),
      };
    }
  }

  async getRuntimeInfo() {
    return {
      provider: this.config.provider,
      sessionId: this.sessionId,
      model: this.config.model ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence(): AgentPersistenceHandle {
    return {
      provider: this.config.provider,
      sessionId: this.sessionId,
      nativeHandle: this.sessionId,
      metadata: { provider: this.config.provider, cwd: this.config.cwd },
    };
  }

  async interrupt(): Promise<void> {}

  async revertConversation(input: { messageId: string }): Promise<{ kind: "at_target" }> {
    const cutIndex = this.diskTranscript.findIndex(
      (entry) => entry.item.type === "user_message" && entry.item.messageId === input.messageId,
    );
    if (cutIndex >= 0) {
      this.diskTranscript.length = cutIndex;
    }
    return { kind: "at_target" };
  }

  async close(): Promise<void> {}
}

class ReimportableDiskClient implements AgentClient {
  readonly provider = "codex" as const;
  readonly capabilities = { ...TEST_CAPABILITIES, supportsRewindConversation: true };
  streamHistoryCalls = 0;

  constructor(
    private readonly sessionId: string,
    private readonly diskTranscript: ReimportTranscriptEntry[],
    private readonly options: {
      supportsHistoryReplay?: boolean;
      oneShotReplay?: boolean;
    } = {},
  ) {}

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    return new ReimportableDiskSession(config, this.sessionId, this.diskTranscript, {
      ...this.options,
      onStreamHistory: () => {
        this.streamHistoryCalls += 1;
      },
    });
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    overrides?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    const metadata = (handle.metadata ?? {}) as Partial<AgentSessionConfig>;
    const config: AgentSessionConfig = {
      ...metadata,
      ...overrides,
      provider: this.provider,
      cwd: overrides?.cwd ?? metadata.cwd ?? process.cwd(),
    };
    return new ReimportableDiskSession(config, handle.sessionId, this.diskTranscript, {
      ...this.options,
      onStreamHistory: () => {
        this.streamHistoryCalls += 1;
      },
    });
  }
}

async function createRealReimportEnvironment(
  options: {
    supportsHistoryReplay?: boolean;
    oneShotReplay?: boolean;
  } = {},
) {
  const workdir = mkdtempSync(path.join(tmpdir(), "paseo-reimport-real-"));
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(workdir, "agents"), logger);
  await storage.initialize();
  const timeline = createStoredAgentTimeline(openTestTimelineDatabase());
  const sessionId = "provider-session-1";
  const diskTranscript: ReimportTranscriptEntry[] = [];
  const client = new ReimportableDiskClient(sessionId, diskTranscript, options);
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    timeline,
    logger,
  });
  onTestFinished(async () => {
    for (const agent of manager.listAgents()) {
      await manager.closeAgent(agent.id).catch(() => undefined);
    }
    await manager.flush();
  });
  return { workdir, logger, storage, timeline, sessionId, diskTranscript, client, manager };
}

test("importProviderSession reconciles newer external CLI turns when re-importing an archived agent", async () => {
  const env = await createRealReimportEnvironment({ oneShotReplay: true });
  const agent = await env.manager.createAgent(
    { provider: "codex", cwd: env.workdir, title: "Paseo Custom Title" },
    undefined,
    {
      workspaceId: "ws-1",
      labels: { team: "core" },
      metadata: { source: "paseo", custom: { kept: true } },
    },
  );

  for await (const _event of env.manager.streamAgent(agent.id, "Turn 1 from Paseo", {
    clientMessageId: "paseo-client-1",
  })) {
  }
  expect(await readAllAgentTimelineItems(env.manager, agent.id)).toMatchObject([
    { type: "user_message", text: "Turn 1 from Paseo" },
    { type: "assistant_message", text: "Reply to: Turn 1 from Paseo" },
  ]);

  await env.manager.archiveAgent(agent.id);
  expect((await env.storage.get(agent.id))?.archivedAt).not.toBeNull();

  // Simulate continuing the same provider session externally in the CLI while archived.
  env.diskTranscript.push(
    {
      item: {
        type: "user_message",
        text: "Turn 2 from external CLI",
        messageId: "cli-user-2",
      },
      timestamp: "2026-04-30T11:00:00.000Z",
    },
    {
      item: {
        type: "assistant_message",
        text: "External CLI reply 2",
        messageId: "cli-assistant-2",
      },
      timestamp: "2026-04-30T11:00:02.000Z",
    },
  );

  const result = await importProviderSession({
    request: {
      requestId: "reimport-continued",
      provider: "codex",
      providerHandleId: env.sessionId,
      cwd: env.workdir,
      labels: { reimported: "yes" },
    },
    workspaceProvisioning: createImportWorkspace("ws-1"),
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(result.snapshot.id).toBe(agent.id);
  expect(result.timelineSize).toBe(4);
  expect(await readAllAgentTimelineItems(env.manager, agent.id)).toMatchObject([
    { type: "user_message", text: "Turn 1 from Paseo" },
    { type: "assistant_message", text: "Reply to: Turn 1 from Paseo" },
    { type: "user_message", text: "Turn 2 from external CLI", messageId: "cli-user-2" },
    { type: "assistant_message", text: "External CLI reply 2", messageId: "cli-assistant-2" },
  ]);
  expect(env.client.streamHistoryCalls).toBe(1);

  await env.manager.flush();
  const stored = await env.storage.get(agent.id);
  expect(stored).toMatchObject({
    id: agent.id,
    archivedAt: null,
    title: "Paseo Custom Title",
    labels: { team: "core", reimported: "yes" },
    metadata: { source: "paseo", custom: { kept: true } },
  });
});

test("importProviderSession keeps the archived timeline when the provider cannot replay history", async () => {
  const env = await createRealReimportEnvironment({ supportsHistoryReplay: false });
  const agent = await env.manager.createAgent(
    { provider: "codex", cwd: env.workdir, title: "Saved Title" },
    undefined,
    {
      workspaceId: "ws-1",
      labels: { keep: "label" },
      metadata: { custom: 42 },
    },
  );

  for await (const _event of env.manager.streamAgent(agent.id, "Turn 1 from Paseo", {
    clientMessageId: "paseo-client-1",
  })) {
  }
  await env.manager.archiveAgent(agent.id);

  const result = await importProviderSession({
    request: {
      requestId: "reimport-no-replay",
      provider: "codex",
      providerHandleId: env.sessionId,
      cwd: env.workdir,
    },
    workspaceProvisioning: createImportWorkspace("ws-1"),
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(result.snapshot.id).toBe(agent.id);
  expect(result.timelineSize).toBe(2);
  expect(await readAllAgentTimelineItems(env.manager, agent.id)).toMatchObject([
    { type: "user_message", text: "Turn 1 from Paseo" },
    { type: "assistant_message", text: "Reply to: Turn 1 from Paseo" },
  ]);
  expect(await env.storage.get(agent.id)).toMatchObject({
    archivedAt: null,
    title: "Saved Title",
    labels: { keep: "label" },
    metadata: { custom: 42 },
  });
});

test("importProviderSession preserves a rewound timeline when re-importing an archived agent", async () => {
  const env = await createRealReimportEnvironment({ oneShotReplay: true });
  const agent = await env.manager.createAgent({ provider: "codex", cwd: env.workdir }, undefined, {
    workspaceId: "ws-1",
  });

  for await (const _event of env.manager.streamAgent(agent.id, "Turn 1", {
    clientMessageId: "paseo-client-1",
  })) {
  }
  for await (const _event of env.manager.streamAgent(agent.id, "Turn 2", {
    clientMessageId: "paseo-client-2",
  })) {
  }
  await env.manager.rewind(agent.id, "paseo-client-2", "conversation");
  expect(await readAllAgentTimelineItems(env.manager, agent.id)).toMatchObject([
    { type: "user_message", text: "Turn 1" },
    { type: "assistant_message", text: "Reply to: Turn 1" },
  ]);

  await env.manager.archiveAgent(agent.id);

  const result = await importProviderSession({
    request: {
      requestId: "reimport-rewound",
      provider: "codex",
      providerHandleId: env.sessionId,
      cwd: env.workdir,
    },
    workspaceProvisioning: createImportWorkspace("ws-1"),
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(result.timelineSize).toBe(2);
  expect(await readAllAgentTimelineItems(env.manager, agent.id)).toMatchObject([
    { type: "user_message", text: "Turn 1" },
    { type: "assistant_message", text: "Reply to: Turn 1" },
  ]);
});

test("importProviderSession imports history once for an archived agent without stored timeline history", async () => {
  const env = await createRealReimportEnvironment({ oneShotReplay: true });
  const agentId = "00000000-0000-4000-8000-000000000777";
  env.diskTranscript.push(
    {
      item: { type: "user_message", text: "Pre-existing turn", messageId: "disk-user-1" },
      timestamp: "2026-04-30T09:00:00.000Z",
    },
    {
      item: {
        type: "assistant_message",
        text: "Pre-existing reply",
        messageId: "disk-assistant-1",
      },
      timestamp: "2026-04-30T09:00:01.000Z",
    },
  );
  await env.storage.upsert(
    makeStoredProviderSession({
      id: agentId,
      cwd: env.workdir,
      sessionId: env.sessionId,
      workspaceId: "ws-1",
    }),
  );

  const result = await importProviderSession({
    request: {
      requestId: "reimport-no-stored-timeline",
      provider: "codex",
      providerHandleId: env.sessionId,
      cwd: env.workdir,
    },
    workspaceProvisioning: createImportWorkspace("ws-1"),
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(env.client.streamHistoryCalls).toBe(1);
  expect(result.timelineSize).toBe(2);
  expect(await readAllAgentTimelineItems(env.manager, agentId)).toMatchObject([
    { type: "user_message", text: "Pre-existing turn", messageId: "disk-user-1" },
    { type: "assistant_message", text: "Pre-existing reply", messageId: "disk-assistant-1" },
  ]);
});

async function codexProfiles() {
  const logger = createTestLogger();
  const { storage } = await ProviderImportHarness.create();
  const cwd = mkdtempSync(path.join(tmpdir(), "codex-profiles-"));
  importTestDirectories.push(cwd);
  const providers = new ProviderSnapshotManager({
    logger,
    providerOverrides: {
      codex: { env: { CODEX_HOME: cwd } },
      work: { label: "Work", extends: "codex", env: { CODEX_HOME: cwd } },
      other: { label: "Other", extends: "codex", env: { CODEX_HOME: path.join(cwd, "other") } },
    },
  });
  onTestFinished(() => providers.destroy());
  const state = providers.getAgentManagerProviderState();
  const manager = new AgentManager({
    ...state,
    logger,
    registry: storage,
    paseoToolsEnabled: false,
  });
  const owner = makeStoredProviderSession({
    id: "owner",
    sessionId: "thread",
    cwd,
    archivedAt: null,
  });
  await storage.upsert(owner);
  return { manager, providers, storage, clients: state.clients, owner, cwd, logger };
}

test("Codex profiles filter imports only within the same home", async () => {
  const { manager, providers, storage, cwd } = await codexProfiles();
  const list = async (provider: string) => {
    vi.spyOn(manager, "listImportableSessions").mockResolvedValue(
      makeImportableSessionsResult([
        makeImportableSession({
          provider,
          sessionId: "thread",
          cwd,
          lastActivityAt: "2026-04-30T10:00:00Z",
        }),
      ]),
    );
    return listImportableProviderSessions({
      request: makeRequest({ providers: [provider] }),
      agentManager: manager,
      agentStorage: storage,
      providerSnapshotManager: providers,
    });
  };
  expect((await list("other")).entries).toHaveLength(1);
  expect((await list("work")).filteredAlreadyImportedCount).toBe(1);
});

test("Codex profiles reject a stale import selection from the same home", async () => {
  const { manager, storage, cwd, logger } = await codexProfiles();
  vi.spyOn(manager, "importProviderSession").mockRejectedValue(new Error("unexpected import"));
  await expect(
    importProviderSession({
      request: { requestId: "request", provider: "work", providerHandleId: "thread", cwd },
      agentManager: manager,
      agentStorage: storage,
      logger,
      workspaceProvisioning: createImportWorkspace("ws"),
    }),
  ).rejects.toThrow("Provider session is already imported");
});

test("Codex profiles archive the native thread only for the last owner in its home", async () => {
  const { manager, storage, clients, owner } = await codexProfiles();
  const archive = vi.fn(async () => {});
  for (const provider of ["work", "other", "codex"]) {
    vi.spyOn(clients[provider]!, "archiveNativeSession").mockImplementation(archive);
    if (provider === "codex") continue;
    await storage.upsert({
      ...owner,
      id: provider,
      provider,
      config: { provider, cwd: owner.cwd },
      persistence: { provider, sessionId: "thread" },
    });
  }
  const now = new Date().toISOString();
  await manager.archiveSnapshot("work", now);
  expect(archive).not.toHaveBeenCalled();
  await manager.archiveSnapshot("other", now);
  expect(archive).toHaveBeenCalledOnce();
  await manager.archiveSnapshot(owner.id, now);
  expect(archive).toHaveBeenCalledTimes(2);
});

test.each(["disabled", "symlink"] as const)(
  "Codex store ownership survives a %s profile",
  async (scenario) => {
    const { manager, providers, storage, owner, cwd, logger } = await codexProfiles();
    const linked = path.join(cwd, "alias");
    if (scenario === "symlink") symlinkSync(cwd, linked, directorySymlinkType);
    const next = providers.prepareMutableProviderConfig(
      {
        codex: { enabled: scenario !== "disabled", env: { CODEX_HOME: cwd } },
        work: {
          label: "Work",
          extends: "codex",
          env: { CODEX_HOME: scenario === "symlink" ? linked : cwd },
        },
        other: { label: "Other", extends: "codex", env: { CODEX_HOME: path.join(cwd, "other") } },
      },
      { replace: true },
    );
    next.commit();
    manager.updateProviderRegistry(next.agentManagerState);
    if (scenario === "disabled") expect(next.agentManagerState.clients.codex).toBeUndefined();
    expect(manager.getSessionStoreProviders("other")).toEqual(["other"]);
    vi.spyOn(manager, "listImportableSessions").mockResolvedValue(
      makeImportableSessionsResult([
        makeImportableSession({
          provider: "work",
          sessionId: "thread",
          cwd,
          lastActivityAt: "2026-04-30T10:00:00Z",
        }),
      ]),
    );
    const result = await listImportableProviderSessions({
      request: makeRequest({ providers: ["work"] }),
      agentManager: manager,
      agentStorage: storage,
      providerSnapshotManager: providers,
    });
    expect(result.filteredAlreadyImportedCount).toBe(1);
    vi.spyOn(manager, "importProviderSession").mockRejectedValue(new Error("unexpected import"));
    await expect(
      importProviderSession({
        request: { requestId: "request", provider: "work", providerHandleId: "thread", cwd },
        agentManager: manager,
        agentStorage: storage,
        logger,
        workspaceProvisioning: createImportWorkspace("ws"),
      }),
    ).rejects.toThrow("Provider session is already imported");
    const archive = vi
      .spyOn(next.agentManagerState.clients.work!, "archiveNativeSession")
      .mockResolvedValue(undefined);
    await storage.upsert({
      ...owner,
      id: "duplicate",
      provider: "work",
      config: { provider: "work", cwd },
      persistence: { provider: "work", sessionId: "thread" },
    });
    await manager.archiveSnapshot("duplicate", new Date().toISOString());
    expect(archive).not.toHaveBeenCalled();
  },
);

async function createRealWorkspaceImportEnv(
  sessions: Record<string, { title?: string; firstUserMessage?: string }>,
  getArchivingAt?: (workspaceId: string) => string | null,
) {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-import-workspace-title-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "shared-project");
  mkdirSync(cwd, { recursive: true });
  const logger = createTestLogger();
  const storage = new AgentStorage(path.join(root, "agents"), logger);
  const workspaceRegistry = createTestWorkspaceRegistry({ paseoHome: root, logger });
  const projectRegistry = new FileBackedProjectRegistry(
    path.join(root, "projects", "projects.json"),
    logger,
  );
  await workspaceRegistry.initialize();
  await projectRegistry.initialize();
  const workspaceProvisioning = createWorkspaceProvisioningService({
    getArchivingAt,
    unarchiveWorkspaceAgents: async () => {},
    workspaceRegistry,
    projectRegistry,
    workspaceGitService: createNoopWorkspaceGitService(),
    isDirectory: async () => true,
    logger,
  });

  const closeSession = vi.fn(async () => {});
  const idFactory = vi.fn(() => randomUUID());
  const client: AgentClient = {
    provider: "codex",
    capabilities: { ...TEST_CAPABILITIES, supportsSessionListing: true },
    isAvailable: async () => true,
    listImportableSessions: async () =>
      Object.entries(sessions).map(([providerHandleId, spec]) => ({
        providerHandleId,
        cwd,
        title: spec.title ?? null,
        firstPromptPreview: spec.firstUserMessage ?? null,
        lastPromptPreview: spec.firstUserMessage ?? null,
        lastActivityAt: new Date("2026-12-16T00:00:00.000Z"),
      })),
    createSession: async () => {
      throw new Error("not used");
    },
    resumeSession: async (handle, overrides) => ({
      provider: "codex",
      capabilities: TEST_CAPABILITIES,
      run: async () => ({ finalText: "" }),
      stream: async function* () {},
      streamHistory: async function* () {},
      subscribe: () => () => {},
      interrupt: async () => {},
      close: closeSession,
      getRuntimeInfo: async () => ({
        provider: "codex",
        sessionId: handle.sessionId,
        model: "gpt-5.4",
        modeId: null,
      }),
      getAvailableModes: async () => [],
      getCurrentMode: async () => null,
      setMode: async () => {},
      getPendingPermissions: () => [],
      respondToPermission: async () => {},
      describePersistence: () => ({
        provider: "codex",
        sessionId: handle.sessionId,
        nativeHandle: handle.sessionId,
        metadata: { provider: "codex", cwd: overrides?.cwd ?? cwd },
      }),
    }),
    importSession: async (input, context) => {
      const spec = sessions[input.providerHandleId] ?? {};
      const session = await client.resumeSession(
        { provider: "codex", sessionId: input.providerHandleId },
        context.config,
      );
      const timeline = spec.firstUserMessage
        ? [
            {
              item: { type: "user_message" as const, text: spec.firstUserMessage },
              timestamp: "2026-12-16T00:00:00.000Z",
            },
          ]
        : [];
      return {
        session,
        config: {
          ...context.storedConfig,
          ...(spec.title ? { title: spec.title } : {}),
        },
        persistence: {
          provider: "codex",
          sessionId: input.providerHandleId,
          nativeHandle: input.providerHandleId,
        },
        timeline,
      };
    },
  };

  const timeline = createStoredAgentTimeline(openTestTimelineDatabase());
  const manager = new AgentManager({
    timeline,
    resolvePaseoToolPolicy: () => ({ enabled: true }),
    idFactory,
    clients: { codex: client },
    registry: storage,
    logger,
  });
  onTestFinished(async () => {
    for (const agent of manager.listAgents()) {
      await manager.closeAgent(agent.id).catch(() => undefined);
    }
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
  });

  return {
    root,
    cwd,
    logger,
    manager,
    client,
    timeline,
    closeSession,
    idFactory,
    storage,
    projectRegistry,
    workspaceRegistry,
    workspaceProvisioning,
  };
}

test.each(["read", "write"])(
  "keeps the imported workspace when the title %s fails",
  async (failure) => {
    const env = await createRealWorkspaceImportEnv({ thread: { title: "Release audit" } });
    const error = new Error("Title storage unavailable");
    // Only fail the importer's title lookup, not the manager's own storage reads.
    const storage: AgentStorage = Object.create(env.storage);
    const fault =
      failure === "read"
        ? vi.spyOn(storage, "get").mockRejectedValueOnce(error)
        : vi.spyOn(env.workspaceRegistry, "update").mockRejectedValueOnce(error);
    const run = () =>
      importProviderSession({
        request: {
          requestId: "title-failure",
          provider: "codex",
          providerHandleId: "thread",
          cwd: env.cwd,
          newWorkspace: true,
        },
        workspaceProvisioning: env.workspaceProvisioning,
        agentManager: env.manager,
        agentStorage: storage,
        logger: env.logger,
      });
    const result = await run();
    expect(fault).toHaveBeenCalled();
    fault.mockRestore();
    await env.storage.flush();
    const reopened = new AgentStorage(path.join(env.root, "agents"), env.logger);
    await reopened.initialize();
    const [agent] = await reopened.listByProviderSession("codex", "thread");
    expect(agent.workspaceId).toBe(result.createdWorkspace?.workspaceId);
    expect(await env.workspaceRegistry.get(agent.workspaceId!)).toMatchObject({ title: null });
    await expect(run()).rejects.toThrow("already imported");
  },
);

test("importProviderSession seeds titles for auto-created workspaces from the same directory", async () => {
  const env = await createRealWorkspaceImportEnv({
    "thread-a": { title: "Compare two projects", firstUserMessage: "Compare A and B" },
    "thread-b": { firstUserMessage: "Upgrade multi-agent workflow" },
  });

  const first = await importProviderSession({
    request: {
      requestId: "import-a",
      provider: "codex",
      providerHandleId: "thread-a",
      cwd: env.cwd,
      newWorkspace: true,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });
  const second = await importProviderSession({
    request: {
      requestId: "import-b",
      provider: "codex",
      providerHandleId: "thread-b",
      cwd: env.cwd,
      newWorkspace: true,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(first.createdWorkspace?.title).toBe("Compare two projects");
  expect(second.createdWorkspace?.title).toBe("Upgrade multi-agent workflow");
  expect(resolveWorkspaceDisplayName(first.createdWorkspace!)).toBe("Compare two projects");
  expect(resolveWorkspaceDisplayName(second.createdWorkspace!)).toBe(
    "Upgrade multi-agent workflow",
  );

  const persistedFirst = await env.workspaceRegistry.get(first.createdWorkspace!.workspaceId);
  const persistedSecond = await env.workspaceRegistry.get(second.createdWorkspace!.workspaceId);
  expect(persistedFirst?.title).toBe("Compare two projects");
  expect(persistedSecond?.title).toBe("Upgrade multi-agent workflow");
});

test("importProviderSession preserves existing workspace titles when targeting or reusing a workspace", async () => {
  const env = await createRealWorkspaceImportEnv({
    "thread-1": { title: "Initial untargeted import" },
    "thread-2": { title: "Should not overwrite reused workspace" },
    "thread-3": { title: "Should not overwrite untitled existing workspace" },
  });

  const created = await importProviderSession({
    request: {
      requestId: "import-1",
      provider: "codex",
      providerHandleId: "thread-1",
      cwd: env.cwd,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });
  expect(created.createdWorkspace?.title).toBe("Initial untargeted import");

  const workspaceId = created.createdWorkspace!.workspaceId;
  await env.workspaceRegistry.update(workspaceId, (existing) => ({
    ...existing,
    title: "User custom workspace",
    updatedAt: "2026-12-16T01:00:00.000Z",
  }));

  const reused = await importProviderSession({
    request: {
      requestId: "import-2",
      provider: "codex",
      providerHandleId: "thread-2",
      cwd: env.cwd,
      workspaceId,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });
  expect(reused.createdWorkspace).toBeNull();
  expect((await env.workspaceRegistry.get(workspaceId))?.title).toBe("User custom workspace");

  await env.workspaceRegistry.update(workspaceId, (existing) => ({
    ...existing,
    title: null,
    updatedAt: "2026-12-16T01:05:00.000Z",
  }));

  const reusedUntitled = await importProviderSession({
    request: {
      requestId: "import-3",
      provider: "codex",
      providerHandleId: "thread-3",
      cwd: env.cwd,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });
  expect(reusedUntitled.createdWorkspace).toBeNull();
  expect((await env.workspaceRegistry.get(workspaceId))?.title).toBeNull();
});

test("importProviderSession leaves auto-created workspace title null when imported session has no title", async () => {
  const env = await createRealWorkspaceImportEnv({
    "empty-thread": {},
  });

  const imported = await importProviderSession({
    request: {
      requestId: "import-empty",
      provider: "codex",
      providerHandleId: "empty-thread",
      cwd: env.cwd,
      newWorkspace: true,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(imported.createdWorkspace?.title).toBeNull();
  expect(resolveWorkspaceDisplayName(imported.createdWorkspace!)).toBe("shared-project");
});

test("importProviderSession seeds the new workspace title when re-importing an archived agent", async () => {
  const env = await createRealWorkspaceImportEnv({
    "archived-thread": { title: "Initial title", firstUserMessage: "Turn 1" },
  });

  const initial = await importProviderSession({
    request: {
      requestId: "import-initial",
      provider: "codex",
      providerHandleId: "archived-thread",
      cwd: env.cwd,
      newWorkspace: true,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });
  await env.manager.setTitle(initial.snapshot.id, "Paseo Renamed Title");
  await env.manager.archiveAgent(initial.snapshot.id);

  const reimported = await importProviderSession({
    request: {
      requestId: "reimport-archived",
      provider: "codex",
      providerHandleId: "archived-thread",
      cwd: env.cwd,
      newWorkspace: true,
    },
    workspaceProvisioning: env.workspaceProvisioning,
    agentManager: env.manager,
    agentStorage: env.storage,
    logger: env.logger,
  });

  expect(reimported.createdWorkspace?.title).toBe("Paseo Renamed Title");
  expect((await env.workspaceRegistry.get(reimported.createdWorkspace!.workspaceId))?.title).toBe(
    "Paseo Renamed Title",
  );
});

test.each(["archive", "remove", "archiving", "project-only removal"])(
  "rejects an import and allows a retry after %s during provider import",
  async (action) => {
    const timestamp = "2026-12-16T00:01:00.000Z";
    let workspaceId = "";
    const env = await createRealWorkspaceImportEnv(
      { thread: { title: "Release audit", firstUserMessage: "Review the release" } },
      (id) => (action === "archiving" && id === workspaceId ? timestamp : null),
    );
    const rejectedAgentId = randomUUID();
    env.idFactory.mockReturnValueOnce(rejectedAgentId);
    const original = env.client.importSession!.bind(env.client);
    vi.spyOn(env.client, "importSession").mockImplementationOnce(async (input, context) => {
      const imported = await original(input, context);
      const [workspace] = await env.workspaceRegistry.listActive();
      if (!workspace?.projectId) throw new Error("Expected a project workspace");
      workspaceId = workspace.workspaceId;
      if (action === "archive" || action === "remove") {
        await env.workspaceRegistry.archive(workspaceId, timestamp);
      }
      if (action === "remove" || action === "project-only removal") {
        await env.projectRegistry.remove(workspace.projectId);
      }
      return imported;
    });
    const run = () =>
      importProviderSession({
        request: {
          requestId: randomUUID(),
          provider: "codex",
          providerHandleId: "thread",
          cwd: env.cwd,
          newWorkspace: true,
        },
        workspaceProvisioning: env.workspaceProvisioning,
        agentManager: env.manager,
        agentStorage: env.storage,
        logger: env.logger,
      });

    await expect(run()).rejects.toThrow(/workspace is no longer active/i);
    expect(env.closeSession).toHaveBeenCalledTimes(1);
    expect(await env.manager.hasStoredHistory(rejectedAgentId)).toBe(false);
    expect(env.manager.listAgents()).toHaveLength(0);
    expect(await env.storage.listActive()).toHaveLength(0);

    const previous = await env.workspaceRegistry.get(workspaceId);
    if (action === "archive" || action === "remove") {
      expect(previous).toMatchObject({ workspaceId, archivedAt: timestamp });
    } else if (action === "archiving") {
      expect(previous).toMatchObject({ workspaceId, archivedAt: null });
    }

    const retry = await run();
    expect(await env.storage.listActive()).toMatchObject([
      { id: retry.snapshot.id, workspaceId: retry.createdWorkspace?.workspaceId },
    ]);
  },
);

test.each([false, true])(
  "shutdown during destination check cleans up only new history (existing: %s)",
  async (existing) => {
    const env = await createRealWorkspaceImportEnv({
      thread: { firstUserMessage: "Review the release" },
    });
    const id = randomUUID();
    env.idFactory.mockReturnValueOnce(id);
    if (existing) {
      await env.timeline.importHistory({ agentId: id }, [
        { item: { type: "user_message", text: "Earlier conversation" } },
      ]);
    }
    await expect(
      env.manager.importProviderSession({
        provider: "codex",
        providerHandleId: "thread",
        cwd: env.cwd,
        workspaceId: randomUUID(),
        assertWorkspaceActive: async () => {
          expect(await env.manager.hasStoredHistory(id)).toBe(true);
          expect(env.manager.getPaseoToolPolicy(id)).toBeDefined();
          env.manager.prepareForShutdown();
        },
      }),
    ).rejects.toThrow(/shutting down/i);
    expect(env.closeSession).toHaveBeenCalledTimes(1);
    expect(env.manager.getPaseoToolPolicy(id)).toBeUndefined();
    expect(await env.manager.hasStoredHistory(id)).toBe(existing);
    if (existing)
      expect(await readAllAgentTimelineItems(env.manager, id)).toMatchObject([
        { text: "Earlier conversation" },
      ]);
    expect(env.manager.listAgents()).toHaveLength(0);
    expect(await env.storage.listActive()).toHaveLength(0);
  },
);
