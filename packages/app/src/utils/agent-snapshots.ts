import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { getParentAddressFromLabels } from "@getpaseo/protocol/agent-labels";
import {
  TURN_LIVENESS_IDLE,
  type ActiveTurnIdentity,
  type TurnLiveness,
} from "@/timeline/turn-liveness";
import type { Agent } from "@/stores/session-store";

function normalizeActiveTurn(
  snapshot: AgentSnapshotPayload,
  lastUserMessageAt: Date | null,
): ActiveTurnIdentity | null {
  if (snapshot.activeTurn === null) return null;
  if (snapshot.activeTurn) {
    return {
      turnId: snapshot.activeTurn.turnId,
      startedAt: snapshot.activeTurn.startedAt ? new Date(snapshot.activeTurn.startedAt) : null,
    };
  }
  return snapshot.status === "running" ? { turnId: null, startedAt: lastUserMessageAt } : null;
}

function normalizeTurn(
  snapshot: AgentSnapshotPayload,
  lastUserMessageAt: Date | null,
): TurnLiveness {
  const activeTurn = normalizeActiveTurn(snapshot, lastUserMessageAt);
  return activeTurn
    ? { phase: "open", ...activeTurn, cancellationRequestId: null }
    : TURN_LIVENESS_IDLE;
}

function projectActiveTurn(agent: Agent): Pick<AgentSnapshotPayload, "activeTurn"> {
  if (agent.turn.phase === "idle") return { activeTurn: null };
  if (agent.turn.turnId === null) return {};
  return {
    activeTurn: {
      turnId: agent.turn.turnId,
      startedAt: agent.turn.startedAt?.toISOString() ?? null,
    },
  };
}

export function derivePendingPermissionKey(
  agentId: string,
  request: AgentPermissionRequest,
): string {
  const fallbackId =
    request.id ||
    (typeof request.metadata?.id === "string" ? request.metadata.id : undefined) ||
    request.name ||
    request.title ||
    `${request.kind}:${JSON.stringify(request.input ?? request.metadata ?? {})}`;

  return `${agentId}:${fallbackId}`;
}

export function projectAgentSnapshot(agent: Agent): AgentSnapshotPayload {
  return {
    id: agent.id,
    provider: agent.provider,
    cwd: agent.cwd,
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    model: agent.model,
    ...(agent.options ? { options: agent.options } : {}),
    ...(agent.controls ? { controls: agent.controls } : {}),
    thinkingOptionId: agent.thinkingOptionId ?? null,
    createdAt: agent.createdAt.toISOString(),
    updatedAt: agent.updatedAt.toISOString(),
    lastUserMessageAt: agent.lastUserMessageAt?.toISOString() ?? null,
    status: agent.status,
    backgroundWork: agent.backgroundWork,
    ...projectActiveTurn(agent),
    capabilities: agent.capabilities,
    currentModeId: agent.currentModeId,
    availableModes: agent.availableModes,
    pendingPermissions: agent.pendingPermissions,
    persistence: agent.persistence,
    ...(agent.runtimeInfo ? { runtimeInfo: agent.runtimeInfo } : {}),
    ...(agent.usageScopeKey ? { usageScopeKey: agent.usageScopeKey } : {}),
    ...(agent.lastUsage ? { lastUsage: agent.lastUsage } : {}),
    ...(agent.sessionMetrics ? { sessionMetrics: agent.sessionMetrics } : {}),
    ...(agent.lastError ? { lastError: agent.lastError } : {}),
    title: agent.title,
    labels: agent.labels,
    // COMPAT(agentOwnership)/COMPAT(agentOrigin): Paseo Go B8-CACHE (batch-8 F25) —
    // the ownership pair and the birth axis are projected back out so a replica-cache
    // round-trip (and the directory reconciliation that consumes this projection)
    // keeps the pill's inputs instead of stripping them to 未知. `!== undefined`
    // rather than truthiness: `externalLooksActive: false` is a real state.
    ...(agent.ownership !== undefined ? { ownership: agent.ownership } : {}),
    ...(agent.externalLooksActive !== undefined
      ? { externalLooksActive: agent.externalLooksActive }
      : {}),
    ...(agent.origin !== undefined ? { origin: agent.origin } : {}),
    // COMPAT(subagentActivity): Paseo Go B9-SUBACT — projected back out so the
    // directory replica's local entry matches the daemon's snapshot (fetch_agents
    // entries carry the full AgentSnapshotPayload), and carried through the
    // replica cache's StoredAgentSnapshotSchema on the B8-CACHE posture: the
    // checkpoint consumes THIS projection, so a cache that stripped the field
    // while the checkpoint kept it would suppress the catch-up upsert and the
    // 「子任务×N」 badge would die across every cold start.
    ...(agent.activeSubagents !== undefined ? { activeSubagents: agent.activeSubagents } : {}),
    ...(agent.metadata ? { metadata: agent.metadata } : {}),
    requiresAttention: agent.requiresAttention ?? false,
    attentionReason: agent.attentionReason ?? null,
    attentionTimestamp: agent.attentionTimestamp?.toISOString() ?? null,
    archivedAt: agent.archivedAt?.toISOString() ?? null,
    ...(agent.background ? { background: true } : {}),
  };
}

export function normalizeAgentSnapshot(snapshot: AgentSnapshotPayload, serverId: string) {
  const createdAt = new Date(snapshot.createdAt);
  const updatedAt = new Date(snapshot.updatedAt);
  const lastUserMessageAt = snapshot.lastUserMessageAt
    ? new Date(snapshot.lastUserMessageAt)
    : null;
  const attentionTimestamp = snapshot.attentionTimestamp
    ? new Date(snapshot.attentionTimestamp)
    : null;
  const archivedAt = snapshot.archivedAt ? new Date(snapshot.archivedAt) : null;
  const parent = getParentAddressFromLabels(snapshot.labels, serverId);
  const parentAgentId = parent?.serverId === serverId ? parent.agentId : null;
  // COMPAT(agentTurnIdentity): added in v0.2.6, remove after 2027-01-31 once daemon floor >= v0.2.6.
  // Old daemons expose only status. Normalize that legacy signal once so the rest
  // of the app consumes one activity shape.
  const turn = normalizeTurn(snapshot, lastUserMessageAt);

  return {
    serverId,
    id: snapshot.id,
    provider: snapshot.provider,
    status: snapshot.status,
    backgroundWork: snapshot.backgroundWork,
    turn,
    createdAt,
    updatedAt,
    lastUserMessageAt,
    lastActivityAt: updatedAt,
    capabilities: snapshot.capabilities,
    currentModeId: snapshot.currentModeId,
    availableModes: snapshot.availableModes ?? [],
    pendingPermissions: snapshot.pendingPermissions ?? [],
    persistence: snapshot.persistence ?? null,
    runtimeInfo: snapshot.runtimeInfo,
    usageScopeKey: snapshot.usageScopeKey,
    lastUsage: snapshot.lastUsage,
    sessionMetrics: snapshot.sessionMetrics,
    lastError: snapshot.lastError ?? null,
    title: snapshot.title ?? null,
    cwd: snapshot.cwd,
    workspaceId: snapshot.workspaceId,
    model: snapshot.model ?? null,
    options: snapshot.options,
    controls: snapshot.controls,
    thinkingOptionId: snapshot.thinkingOptionId ?? null,
    requiresAttention: snapshot.requiresAttention ?? false,
    attentionReason: snapshot.attentionReason ?? null,
    attentionTimestamp,
    archivedAt,
    background: snapshot.background === true,
    parentAgentId,
    labels: snapshot.labels,
    // COMPAT(agentLastMessagePreview): Paseo Go B4-PREVIEW pure-add; old daemons
    // omit the pair, which normalizes to null = "no preview" (never a crash).
    // Deliberately NOT projected back out by projectAgentSnapshot: the replica
    // cache's strict StoredAgentSnapshotSchema does not carry it, so a cold cache
    // restore shows no preview until the directory re-syncs.
    lastMessagePreview: snapshot.lastMessagePreview ?? null,
    lastMessageRole: snapshot.lastMessageRole ?? null,
    // COMPAT(agentOwnership): Paseo Go B4-OWNERSHIP pure-add; old daemons omit the
    // pair and consumers read that as `none`/`false`. B8-CACHE (batch-8 F25) closed the
    // one remaining leak: projectAgentSnapshot projects the pair and the replica
    // cache's StoredAgentSnapshotSchema carries it, so a cold cache restore keeps the
    // badge instead of dropping a live session back to 未知 until the directory
    // re-syncs. A pre-B4 cache row simply misses the keys → `null` (unknown), never a
    // throw.
    ownership: snapshot.ownership ?? null,
    externalLooksActive: snapshot.externalLooksActive ?? null,
    // COMPAT(agentOrigin): Paseo Go B6-OWN-HEAL pure-add birth axis; a daemon older
    // than the build omits it and the pill keeps its 未知 state. Cache-preserved on the
    // same posture as the ownership pair above.
    origin: snapshot.origin ?? null,
    // COMPAT(subagentActivity): Paseo Go B9-SUBACT pure-add badge input; a daemon
    // older than the build (or an agent the watcher never scanned) omits it and
    // the row shows no badge. Cache-preserved like the axes above: the directory
    // checkpoint consumes projectAgentSnapshot, so a cache that stripped this key
    // while the checkpoint carried it would suppress the catch-up upsert and keep
    // the badge dead across cold starts (B8-CACHE F25 posture).
    activeSubagents: snapshot.activeSubagents ?? null,
    metadata: snapshot.metadata,
  };
}
