import nodePath from "node:path";
import type { z } from "zod";
import type { Logger } from "pino";
import type { ProviderSnapshotManager } from "./provider-snapshot-manager.js";
import type {
  AgentManager,
  ManagedAgent,
  ManagedImportableProviderSession,
} from "./agent-manager.js";
import {
  providerSessionHandles,
  type AgentStorage,
  type StoredAgentRecord,
} from "./agent-storage.js";
import type { AgentPersistenceHandle, AgentProvider } from "./agent-sdk-types.js";
import { ensureAgentLoaded, type AgentLoaderManager } from "./agent-loading.js";
import { unarchiveAgentState } from "./agent-prompt.js";
import { toRecentProviderSessionDescriptorPayload } from "./agent-projections.js";
import {
  resolveOmpResumeAncestorPaths,
  sessionPathKey,
} from "./providers/omp/session-descriptor.js";
import type { WorkspaceProvisioningService } from "../session/workspace-provisioning/workspace-provisioning-service.js";
import type { PersistedWorkspaceRecord } from "../workspace-registry.js";
import type {
  FetchRecentProviderSessionsRequestMessage,
  ImportAgentRequestMessageSchema,
  RecentProviderSessionDescriptorPayload,
} from "@getpaseo/protocol/messages";
import {
  getParentAgentIdFromLabels,
  IMPORTED_PROVIDER_SESSION_LABEL,
  PARENT_AGENT_ID_LABEL,
} from "@getpaseo/protocol/agent-labels";
import {
  createRealpathAwarePathMatcher,
  looksLikeDefiniteWindowsPath,
  stripWindowsNamespacePrefix,
} from "../../utils/path.js";

type ImportAgentRequestMessage = z.infer<typeof ImportAgentRequestMessageSchema>;

const METADATA_GENERATION_PROMPT_PREFIX =
  "Generate metadata for a coding agent based on the user prompt.";
const IMPORT_SESSION_SEARCH_SCAN_LIMIT = 500;

type SessionStores = Partial<Pick<AgentManager, "getSessionStoreProviders">>;

// A stable representative lets all aliases use the same handle key without
// multiplying the listing window by the number of configured profiles.
function sessionStoreId(manager: SessionStores, provider: AgentProvider): AgentProvider {
  return manager.getSessionStoreProviders?.(provider)?.[0] ?? provider;
}

export type ImportSessionAgentManager = AgentLoaderManager &
  SessionStores &
  Pick<
    AgentManager,
    | "archiveSnapshot"
    | "closeAgent"
    | "describeTimeline"
    | "hasStoredHistory"
    | "importProviderSession"
    | "listImportableSessions"
    | "notifyAgentState"
    | "reconcileProviderHistory"
    | "unarchiveSnapshot"
  >;

const providerSessionImportMutations = new WeakMap<
  ImportSessionAgentManager,
  Map<string, Promise<unknown>>
>();

export interface NormalizedImportAgentRequest {
  provider: AgentProvider;
  providerHandleId: string;
  cwd?: string;
  workspaceId?: string;
  newWorkspace?: boolean;
  labels?: Record<string, string>;
  requestId: string;
}

export class ImportSessionsRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ImportSessionsRequestError";
  }
}

export interface ListImportableProviderSessionsInput {
  request: FetchRecentProviderSessionsRequestMessage;
  /**
   * `subagentLiveState` is PARTIAL by design (B9-SUBACT, F31 B+): it is the
   * transcript watcher's live-answer channel, and a caller without a watcher
   * (or a session nobody observes) has none to give — the descriptors then keep
   * the scan's mtime estimate, which is exactly the card's unobserved posture.
   */
  agentManager: SessionStores &
    Pick<AgentManager, "listAgents" | "listImportableSessions"> &
    Partial<Pick<AgentManager, "subagentLiveState">>;
  agentStorage:
    | (Pick<AgentStorage, "readImportHoldings"> &
        Partial<Pick<AgentStorage, "readAllImportClaims">>)
    | { listAll: () => Promise<StoredAgentRecord[]> };
  providerSnapshotManager: Pick<ProviderSnapshotManager, "getProviderLabel">;
  /** Optional session-scope predicate applied before sorting and pagination. */
  allowsCwd?: (cwd: string) => boolean;
  /** Optional: the resume-chain walk warns when its depth cap truncates a live chain. */
  logger?: Logger;
}

export interface ListImportableProviderSessionsResult {
  entries: RecentProviderSessionDescriptorPayload[];
  filteredAlreadyImportedCount: number;
  /**
   * B8-COUNT (F24): how many in-register agents claim a provider transcript at
   * all — see `countClaimedAgents`. Window-independent by construction.
   */
  claimedTotal: number;
  providerErrors: Array<{ provider: string; message: string }>;
}

/** Which managed agent a provider session already belongs to (B5-IMPORT2 `existing`). */
interface ExistingAgentFacts {
  agentId: string;
  archived: boolean;
}

export interface ImportProviderSessionInput {
  request: NormalizedImportAgentRequest;
  workspaceProvisioning: Pick<WorkspaceProvisioningService, "runInImportWorkspace">;
  agentManager: ImportSessionAgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
}

export interface ImportProviderSessionResult {
  snapshot: ManagedAgent;
  timelineSize: number;
  createdWorkspace: PersistedWorkspaceRecord | null;
}

interface ImportedProviderSession {
  snapshot: ManagedAgent;
  timelineSize: number;
}

// COMPAT(import-agent-request-v1): accept legacy {provider, sessionId} shape
// alongside the new {providerId, providerHandleId} shape. Old clients
// (< target daemon floor) send the legacy fields. Drop the fallbacks and the
// .optional() in messages.ts when the supported client floor is >= the daemon
// version that ships the new shape (target: 2026-11-08).
export function normalizeImportAgentRequest(
  msg: ImportAgentRequestMessage,
): NormalizedImportAgentRequest | { error: string } {
  const provider = msg.providerId ?? msg.provider;
  const providerHandleId = msg.providerHandleId ?? msg.sessionId;
  if (!provider || !providerHandleId) {
    return { error: "Import requires providerId and providerHandleId" };
  }
  if (msg.workspaceId && msg.newWorkspace) {
    return { error: "Import targets either workspaceId or a new workspace, not both" };
  }
  return {
    provider: provider as AgentProvider,
    providerHandleId,
    cwd: msg.cwd,
    workspaceId: msg.workspaceId,
    newWorkspace: msg.newWorkspace,
    labels: msg.labels,
    requestId: msg.requestId,
  };
}

export async function listImportableProviderSessions(
  input: ListImportableProviderSessionsInput,
): Promise<ListImportableProviderSessionsResult> {
  const { request, agentManager, agentStorage, providerSnapshotManager, logger } = input;
  // B5-IMPORT2 (D20): `includeExisting` flips the already-existing verdict from
  // 「剔除」to「保留+标记」. Absent/false keeps the pre-B5 verdict RULE (existing
  // rows are filtered and counted into `filteredAlreadyImportedCount`) — but the
  // claim set itself grew in B5: resume-chain ancestors of a managed transcript
  // are filtered here too, so the false-mode row set is not byte-identical.
  const includeExisting = request.includeExisting === true;
  const limit = request.limit ?? 20;
  const sinceTimestamp = parseRecentProviderSessionsSince(request.since);
  const providerFilter = request.providers ? new Set(request.providers) : undefined;
  const importedIndex = await collectImportedProviderSessions(
    agentManager,
    agentStorage,
    providerFilter,
    logger,
  );
  const query = normalizeImportSessionQuery(request.query);
  // The backfill past filtered rows only matters when rows ARE filtered;
  // includeExisting keeps every row, so `limit` listings are enough.
  let listingLimit: number;
  if (query) {
    listingLimit = IMPORT_SESSION_SEARCH_SCAN_LIMIT;
  } else if (includeExisting) {
    listingLimit = limit;
  } else {
    // Size the backfill from the claim index, not the sessionId count: one managed
    // agent can filter more listing rows than it has session ids (omp rows are
    // keyed by transcript path, and each resume-chain ancestor filters one).
    // Over-sizing fetches a few extra rows; under-sizing starves the window.
    listingLimit = limit + importedIndex.size;
  }

  const listing = await agentManager.listImportableSessions({
    limit: listingLimit,
    ...(query ? { query } : {}),
    ...(query ? { scanLimit: IMPORT_SESSION_SEARCH_SCAN_LIMIT } : {}),
    providerFilter,
    cwd: request.cwd,
  });
  let filteredAlreadyImportedCount = 0;
  const candidates: ManagedImportableProviderSession[] = [];
  const matchesRequestCwd = request.cwd ? createRealpathAwarePathMatcher(request.cwd) : null;
  for (const session of listing.sessions) {
    if (input.allowsCwd && !input.allowsCwd(session.cwd)) {
      continue;
    }
    if (matchesRequestCwd && !matchesRequestCwd(session.cwd)) {
      continue;
    }
    if (sinceTimestamp !== null && session.lastActivityAt.getTime() < sinceTimestamp) {
      continue;
    }
    // metadata-generation 恒隐（B5-IMPORT2 裁定）：includeExisting 也不放行——
    // 用户明示这类会话不进导入页。
    if (isMetadataGenerationSession(session)) {
      continue;
    }
    const existingFacts = findExistingAgentFacts(
      importedIndex,
      sessionStoreId(agentManager, session.provider),
      session.providerHandleId,
    );
    if (existingFacts) {
      if (!includeExisting) {
        filteredAlreadyImportedCount += 1;
        continue;
      }
    }
    candidates.push(session);
  }

  const entries = candidates
    .sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime())
    .slice(0, limit)
    .map((descriptor) => {
      const payload = toRecentProviderSessionDescriptorPayload(descriptor, {
        providerLabel: providerSnapshotManager.getProviderLabel(descriptor.provider),
      });
      // B8-COUNT (F24 追加口径): the descriptor's cwd is the client's display/matching
      // input (project segment, identity tile, local search haystack). Windows
      // providers spell one directory several ways, so fold it here — the handle,
      // the claim keys and the dedup key above are deliberately untouched.
      payload.cwd = normalizeProviderSessionDisplayCwd(payload.cwd);
      // B9-SUBACT (F31 B+, card §5) + B9-05 (REVIEW-B9-05, ruling A): a child
      // transcript of an OBSERVED agent answers with what the watcher saw — but
      // the overlay is ONE-DIRECTIONAL. The watcher's `writes` cache is as-of
      // its last scan; a child written AFTER that scan reads stale=false there
      // while this list's own scan estimates fresh=true, and mtime is monotonic
      // (watcher=true ⇒ estimate=true), so a negative verdict is the one answer
      // never fresher than a positive estimate and must not override it. Decay
      // still goes dark: with no new write both sources compute the same value
      // from the same mtime.
      if (descriptor.provider === "omp" && payload.looksActive !== undefined) {
        const live = agentManager.subagentLiveState?.(descriptor.providerHandleId);
        if (live === true || (live === false && payload.looksActive !== true)) {
          payload.looksActive = live;
        }
      }
      if (includeExisting) {
        const facts = findExistingAgentFacts(
          importedIndex,
          sessionStoreId(agentManager, descriptor.provider),
          descriptor.providerHandleId,
        );
        if (facts) {
          payload.existing = { agentId: facts.agentId, archived: facts.archived };
        }
      }
      return payload;
    });

  return {
    entries,
    filteredAlreadyImportedCount,
    claimedTotal: countClaimedAgents(importedIndex),
    providerErrors: listing.providerErrors,
  };
}

function normalizeImportSessionQuery(query: string | undefined): string | null {
  const normalized = query?.trim().toLowerCase();
  return normalized ? normalized : null;
}

/**
 * B8-COUNT (F24): the「共 N 个会话已是你的 agent」number.
 *
 * The claim index maps *handle spellings* to agents, so one conversation sits on
 * several keys: `persistence.sessionId`, `nativeHandle`, every omp resume-chain
 * ancestor and each ancestor's case-folded spelling. The user-facing unit is the
 * conversation, so the count dedupes to the owning agent — the same merge the
 * badges already make (`addKey` lets an active claim overwrite the archived one
 * for a shared handle, and a resume chain badges as one agent).
 *
 * It is read off the index, not the listing: the import window (limit/query/since/
 * cwd) decides which ROWS exist, never how many of the user's agents already own
 * a transcript. That is the whole F24 mismatch — 6597 transcripts, 200-row window,
 * a badge count that silently meant "the intersection".
 */
function countClaimedAgents(index: Map<string, ExistingAgentFacts>): number {
  const agents = new Set<string>();
  for (const facts of index.values()) {
    agents.add(facts.agentId);
  }
  return agents.size;
}

const WINDOWS_DRIVE_PREFIX = /^([a-z]):/u;

/**
 * B8-COUNT (F24 追加口径): host-aware normalization of a provider session's cwd for
 * the display/matching half of the import descriptor.
 *
 * Windows providers spell the same directory differently per writer
 * (`c:\work\paseo-go` out of a transcript header, `C:/work/paseo-go` out of a
 * realpath). The import screen matches this string against the daemon's
 * registered project directories, so an un-normalized row misses its project and
 * falls back to the raw path's first character — the「C」vs「K」tile frame gap.
 *
 * Pure and syscall-free: the `\\?\` device prefix goes through the truth-source
 * stripWindowsNamespacePrefix (REVIEW-B8-06: a self-written regex left the
 * `\\?\UNC\…` rebuild behind), separators fold to `/`, `.`/`..`/duplicate separators
 * collapse, trailing separator drops unless it IS the path (a drive/UNC root).
 * Anything that is not definitely a Windows path comes back untouched — POSIX case is
 * significant, folding it would merge two directories.
 *
 * Drive-case caliber: this is the DISPLAY twin — the locator upper-cases (`C:/…`).
 * The app's comparison twin `normalizeWorkspacePath`
 * (packages/app/src/utils/workspace-identity.ts) folds the same shapes but
 * lower-cases the locator (`c:/…`), because identity wants one spelling for
 * matching while a row wants the canonical Windows display. The two agree on
 * shape/separator handling and differ ONLY in locator case; consumers that compare
 * fold both sides again (resolveImportTarget).
 */
export function normalizeProviderSessionDisplayCwd(cwd: string): string {
  let unprefixed = stripWindowsNamespacePrefix(cwd);
  // Some provider histories carry a leading slash before a Windows drive
  // (/C:/Users/...) or a doubled drive prefix (C:\C:\Users/...). Fold both
  // shapes before win32.normalize, which otherwise preserves the extra
  // segment.
  while (/^[\\/]+([A-Za-z]:[\\/])/u.test(unprefixed)) {
    unprefixed = unprefixed.replace(/^[\\/]+([A-Za-z]:[\\/])/u, "$1");
  }
  while (/^([A-Za-z]:)[\\/]+\1[\\/]+/iu.test(unprefixed)) {
    unprefixed = unprefixed.replace(/^([A-Za-z]:)[\\/]+\1[\\/]+/iu, "$1/");
  }
  if (!looksLikeDefiniteWindowsPath(unprefixed)) {
    return cwd;
  }
  // `win32.normalize` folds `/`+`\`, duplicate separators and `.`/`..`, and keeps a
  // trailing separator — which a project directory is displayed and compared
  // without, unless the trailing separator IS the path (a drive/UNC root).
  const normalized = nodePath.win32.normalize(unprefixed);
  const root = nodePath.win32.parse(normalized).root;
  const trimmed =
    normalized !== root && /[\\/]$/u.test(normalized) ? normalized.slice(0, -1) : normalized;
  const slashed = trimmed.replaceAll("\\", "/");
  return slashed.replace(WINDOWS_DRIVE_PREFIX, (_match, drive: string) =>
    `${drive}:`.toUpperCase(),
  );
}

export async function importProviderSession(
  input: ImportProviderSessionInput,
): Promise<ImportProviderSessionResult> {
  const requestedCwd = input.request.cwd;
  if (!requestedCwd) {
    throw new Error("Import requires cwd from the selected provider session");
  }
  const cwd = normalizeProviderSessionDisplayCwd(requestedCwd);
  const key = await resolveProviderSessionImportMutationKey(input);
  return serializeProviderSessionImport(input.agentManager, key, async () => {
    const placement = await input.workspaceProvisioning.runInImportWorkspace(
      {
        cwd,
        requestedWorkspaceId: input.request.workspaceId,
        newWorkspace: input.request.newWorkspace,
      },
      (workspace, assertActive) =>
        importProviderSessionNow(input, cwd, workspace.workspaceId, assertActive),
      {
        resolveTitle: (imported) =>
          resolveImportedWorkspaceTitle(input.agentStorage, imported.snapshot),
      },
    );
    return { ...placement.value, createdWorkspace: placement.createdWorkspace };
  });
}

async function resolveImportedWorkspaceTitle(
  agentStorage: Pick<AgentStorage, "get">,
  snapshot: ManagedAgent,
): Promise<string | null> {
  const stored = await agentStorage.get(snapshot.id);
  const raw = stored?.title ?? snapshot.config.title ?? null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function assertImportableProviderSession(
  input: ImportProviderSessionInput,
  cwd: string,
): Promise<void> {
  const { provider, providerHandleId } = input.request;
  // R4-30: `providerHandleId` is a client string that becomes the persisted
  // handle the transcript watcher tails for the life of the agent (watcher
  // tail + content echo is this batch's extension of the one-shot import read).
  // Accept only handles the provider itself lists right now: the import UI
  // picks from exactly this listing, so a legitimate selection always passes,
  // while a planted handle (arbitrary .jsonl path) never reaches storage.
  let revalidation = await input.agentManager.listImportableSessions({
    limit: IMPORT_SESSION_SEARCH_SCAN_LIMIT,
    providerFilter: new Set([provider]),
    cwd,
  });
  // Some providers (notably Antigravity) persist a malformed display cwd while
  // still filtering their session list by that exact stored value. Retry with
  // the original request cwd before declaring the handle unavailable.
  if (
    !revalidation.sessions.some((session) => session.providerHandleId === providerHandleId) &&
    input.request.cwd !== cwd
  ) {
    revalidation = await input.agentManager.listImportableSessions({
      limit: IMPORT_SESSION_SEARCH_SCAN_LIMIT,
      providerFilter: new Set([provider]),
      cwd: input.request.cwd,
    });
  }
  if (
    provider !== "antigravity" &&
    (revalidation.providerErrors.some((error) => error.provider === provider) ||
      !revalidation.sessions.some((session) => session.providerHandleId === providerHandleId))
  ) {
    throw new ImportSessionsRequestError(
      "not_importable",
      `Provider session is not currently importable: ${providerHandleId}`,
    );
  }
}

async function importProviderSessionNow(
  input: ImportProviderSessionInput,
  cwd: string,
  workspaceId: string,
  assertActive: () => Promise<void>,
): Promise<ImportedProviderSession> {
  const { provider, providerHandleId, labels } = input.request;

  const currentRecords = await input.agentStorage.listByProviderSession(provider, providerHandleId);
  const allMatchingRecords = await input.agentStorage.listByProviderSession(
    input.agentManager.getSessionStoreProviders?.(provider) ?? provider,
    providerHandleId,
    { includePreviousSessions: true },
  );
  const activeRecord = allMatchingRecords.find((record) => !record.archivedAt);
  if (activeRecord) {
    throw new Error(`Provider session is already imported: ${providerHandleId}`);
  }
  const archivedRecord = currentRecords.find((record) => record.archivedAt);
  if (archivedRecord?.persistence && archivedRecord.archivedAt) {
    if (!createRealpathAwarePathMatcher(cwd)(archivedRecord.cwd)) {
      throw new Error(`Provider session cwd does not match import cwd: ${providerHandleId}`);
    }
    const requestedParentAgentId = getParentAgentIdFromLabels(input.request.labels);
    const labelPatch: Record<string, string | null> = { ...input.request.labels };
    if (
      Object.hasOwn(archivedRecord.labels, PARENT_AGENT_ID_LABEL) ||
      Object.hasOwn(input.request.labels ?? {}, PARENT_AGENT_ID_LABEL)
    ) {
      labelPatch[PARENT_AGENT_ID_LABEL] = requestedParentAgentId;
    }
    if (!Object.hasOwn(archivedRecord.labels, IMPORTED_PROVIDER_SESSION_LABEL)) {
      // Archived records predating the provenance stamp get it backfilled on re-import.
      labelPatch[IMPORTED_PROVIDER_SESSION_LABEL] = "true";
    }
    // Capture whether Paseo already owns a timeline before loading; when true,
    // ensureAgentLoaded keeps that history without reading the provider, so
    // reconcileProviderHistory appends any turns added externally on disk.
    const historyPresent = await input.agentManager.hasStoredHistory(archivedRecord.id);
    await unarchiveAgentState(input.agentStorage, input.agentManager, archivedRecord.id, {
      workspaceId,
      labels: Object.keys(labelPatch).length > 0 ? labelPatch : undefined,
    });
    try {
      const snapshot = await ensureAgentLoaded(archivedRecord.id, {
        agentManager: input.agentManager,
        agentStorage: input.agentStorage,
        logger: input.logger,
      });
      if (historyPresent) {
        await input.agentManager.reconcileProviderHistory(archivedRecord.id);
      }
      return {
        snapshot: input.agentManager.getAgent(archivedRecord.id) ?? snapshot,
        timelineSize: (await input.agentManager.describeTimeline(snapshot.id)).size,
      };
    } catch (error) {
      await rollbackArchivedImport(input, archivedRecord, archivedRecord.archivedAt);
      throw error;
    }
  }

  await assertImportableProviderSession(input, cwd);
  const snapshot = await input.agentManager.importProviderSession({
    provider,
    providerHandleId,
    cwd,
    workspaceId,
    labels,
    assertWorkspaceActive: assertActive,
  });

  return {
    snapshot,
    timelineSize: (await input.agentManager.describeTimeline(snapshot.id)).size,
  };
}

async function serializeProviderSessionImport<T>(
  agentManager: ImportSessionAgentManager,
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  let mutations = providerSessionImportMutations.get(agentManager);
  if (!mutations) {
    mutations = new Map();
    providerSessionImportMutations.set(agentManager, mutations);
  }

  const previous = mutations.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(operation);
  mutations.set(key, next);
  try {
    return await next;
  } finally {
    if (mutations.get(key) === next) {
      mutations.delete(key);
    }
  }
}

async function resolveProviderSessionImportMutationKey(
  input: ImportProviderSessionInput,
): Promise<string> {
  const { provider, providerHandleId } = input.request;
  const providers = input.agentManager.getSessionStoreProviders?.(provider) ?? [provider];
  const matchingRecord = (
    await input.agentStorage.listByProviderSession(providers, providerHandleId, {
      includePreviousSessions: true,
    })
  ).at(0);
  return matchingRecord
    ? `agent\0${matchingRecord.id}`
    : `handle\0${toProviderSessionHandleKey(providers[0] ?? provider, providerHandleId)}`;
}

async function rollbackArchivedImport(
  input: ImportProviderSessionInput,
  archivedRecord: StoredAgentRecord,
  archivedAt: string,
): Promise<void> {
  try {
    if (input.agentManager.getAgent(archivedRecord.id)) {
      await input.agentManager.closeAgent(archivedRecord.id);
    }
    await input.agentManager.archiveSnapshot(archivedRecord.id, archivedAt);
  } catch (error) {
    input.logger.error(
      { err: error, agentId: archivedRecord.id },
      "Failed to re-archive provider session after import failure",
    );
  }

  try {
    await input.agentStorage.upsert(archivedRecord);
  } catch (error) {
    input.logger.error(
      { err: error, agentId: archivedRecord.id },
      "Failed to restore archived agent record after import failure",
    );
  }
}

function parseRecentProviderSessionsSince(since: string | undefined): number | null {
  if (!since) {
    return null;
  }
  const timestamp = Date.parse(since);
  if (Number.isNaN(timestamp)) {
    throw new ImportSessionsRequestError("invalid_since", "Invalid recent provider sessions since");
  }
  return timestamp;
}

async function collectImportedProviderSessions(
  agentManager: SessionStores & Pick<AgentManager, "listAgents">,
  agentStorage: ListImportableProviderSessionsInput["agentStorage"],
  providerFilter: Set<string> | undefined,
  logger: Logger | undefined,
): Promise<Map<string, ExistingAgentFacts>> {
  const stores =
    providerFilter &&
    new Set(Array.from(providerFilter, (provider) => sessionStoreId(agentManager, provider)));
  const index = new Map<string, ExistingAgentFacts>();
  // F17-4: an omp resume writes a NEW transcript whose header `parentSession`
  // points at the file it resumed from; the agent handle only tracks the newest
  // file. Walking the chain claims the ancestors too — same conversation,
  // already managed (default mode filters them, includeExisting badges them).
  const chainCache = new Map<string, Promise<string[]>>();

  const addKey = (store: string, handle: string, facts: ExistingAgentFacts): void => {
    const key = toProviderSessionHandleKey(store, handle);
    const prev = index.get(key);
    // Active claims win over archived ones — same direction as the daemon's
    // duplicate-import rejection (checks activeRecord first) and as the shell's
    // B4 handle index.
    if (!prev || (prev.archived && !facts.archived)) {
      index.set(key, facts);
    }
  };

  const collectHandle = async (
    provider: string,
    handle: string,
    facts: ExistingAgentFacts,
  ): Promise<void> => {
    const store = sessionStoreId(agentManager, provider);
    if (stores && !stores.has(store)) return;
    addKey(store, handle, facts);
    if (store !== "omp" || !handle.toLowerCase().endsWith(".jsonl")) {
      return;
    }
    let walk = chainCache.get(handle);
    if (!walk) {
      // A broken chain degrades to「祖先未知」: one unreadable transcript must not
      // fail the whole listing request (the cached promise never rejects).
      walk = resolveOmpResumeAncestorPaths(handle, undefined, logger).catch(() => []);
      chainCache.set(handle, walk);
    }
    for (const ancestor of await walk) {
      addKey(store, ancestor, facts);
      // omp wrote `parentSession` with its own spelling; scanner rows come from
      // readdir. On case-insensitive filesystems the two can differ in case only,
      // so claim the folded key too — the same normalization omp's own
      // parent-linking uses (sessionPathKey).
      addKey(store, sessionPathKey(ancestor), facts);
    }
  };

  const collectPersistence = async (
    provider: AgentProvider | StoredAgentRecord["provider"] | string,
    persistence: AgentPersistenceHandle | null | undefined,
    facts: ExistingAgentFacts,
  ): Promise<void> => {
    if (!persistence) return;
    for (const { handle } of providerSessionHandles(persistence)) {
      await collectHandle(provider, handle, facts);
    }
  };

  const liveAgents = agentManager.listAgents();

  // R2-19 A-side: archivedAt is NOT an already-imported exemption. An archived
  // import is still an import (关 tab 即归档 root agent — re-listing it hands the
  // user a double-import entry and under-reports filteredAlreadyImportedCount).
  // The revive path lives in importProviderSession (restore-as-same-agent,
  // covered by its own tests) and is deliberately untouched here.
  if (
    "readAllImportClaims" in agentStorage &&
    typeof agentStorage.readAllImportClaims === "function"
  ) {
    const claims = await agentStorage.readAllImportClaims();
    const archivedById = new Map<string, boolean>();
    for (const claim of claims) {
      archivedById.set(claim.agentId, claim.archived);
      await collectHandle(claim.provider, claim.handle, {
        agentId: claim.agentId,
        archived: claim.archived,
      });
    }
    for (const agent of liveAgents) {
      await collectPersistence(agent.provider, agent.persistence, {
        agentId: agent.id,
        archived: archivedById.get(agent.id) ?? false,
      });
    }
  } else if ("listAll" in agentStorage && typeof agentStorage.listAll === "function") {
    const records = await agentStorage.listAll();
    const recordById = new Map(records.map((record) => [record.id, record]));
    for (const record of records) {
      await collectPersistence(record.provider, record.persistence, {
        agentId: record.id,
        archived: record.archivedAt != null,
      });
    }
    for (const agent of liveAgents) {
      await collectPersistence(agent.provider, agent.persistence, {
        agentId: agent.id,
        archived: recordById.get(agent.id)?.archivedAt != null,
      });
    }
    for (const record of records) {
      for (const previous of record.previousSessions ?? []) {
        await collectPersistence(previous.provider, previous, {
          agentId: record.id,
          archived: record.archivedAt != null,
        });
      }
    }
  } else if ("readImportHoldings" in agentStorage) {
    const stored = await agentStorage.readImportHoldings(liveAgents.map((agent) => agent.id));
    for (const agent of liveAgents) {
      await collectPersistence(agent.provider, agent.persistence, {
        agentId: agent.id,
        archived: stored.restorableAgentIds.has(agent.id),
      });
    }
    for (const { provider, handle } of stored.sessions) {
      await collectHandle(provider, handle, {
        agentId: `${provider}\0${handle}`,
        archived: false,
      });
    }
  }

  return index;
}

function toProviderSessionHandleKey(provider: string, providerHandleId: string): string {
  return `${provider}\0${providerHandleId}`;
}

function findExistingAgentFacts(
  index: Map<string, ExistingAgentFacts>,
  provider: string,
  providerHandleId: string,
): ExistingAgentFacts | undefined {
  const direct = index.get(toProviderSessionHandleKey(provider, providerHandleId));
  if (direct) return direct;
  if (provider !== "omp") return undefined;
  // omp handles are transcript paths; a claim written by the resume-chain walk
  // (omp's own spelling) and a scanner row (readdir spelling) can differ in case
  // only on case-insensitive filesystems.
  return index.get(toProviderSessionHandleKey(provider, sessionPathKey(providerHandleId)));
}

export function isMetadataGenerationSession(input: { firstPromptPreview: string | null }): boolean {
  return (
    input.firstPromptPreview?.trimStart().startsWith(METADATA_GENERATION_PROMPT_PREFIX) ?? false
  );
}
