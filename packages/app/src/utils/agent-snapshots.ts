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
  if (activeTurn) {
    return { phase: "open", ...activeTurn, cancellationRequestId: null };
  }
  if (snapshot.nextTurnPending) {
    return { phase: "pending_next", cancellationRequestId: null };
  }
  return TURN_LIVENESS_IDLE;
}

function projectActiveTurn(
  agent: Agent,
): Pick<AgentSnapshotPayload, "activeTurn" | "nextTurnPending"> {
  if (agent.turn.phase === "idle") return { activeTurn: null };
  if (agent.turn.phase === "pending_next") return { activeTurn: null, nextTurnPending: true };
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

function projectPaseoGoAgentFields(agent: Agent): Partial<AgentSnapshotPayload> {
  // COMPAT(agentOwnership)/COMPAT(agentOrigin)/COMPAT(subagentActivity): Paseo Go
  // B8-CACHE / B9-SUBACT — projected back out so replica-cache round-trips and
  // directory reconciliation keep ownership/origin/activeSubagents inputs.
  return {
    ...(agent.ownership !== undefined ? { ownership: agent.ownership } : {}),
    ...(agent.externalLooksActive !== undefined
      ? { externalLooksActive: agent.externalLooksActive }
      : {}),
    ...(agent.origin !== undefined ? { origin: agent.origin } : {}),
    ...(agent.activeSubagents !== undefined ? { activeSubagents: agent.activeSubagents } : {}),
  };
}

function parseOptionalIsoDate(value: string | null | undefined): Date | null {
  return value ? new Date(value) : null;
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
    waitingOn: agent.waitingOn,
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
    ...projectPaseoGoAgentFields(agent),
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
  const lastUserMessageAt = parseOptionalIsoDate(snapshot.lastUserMessageAt);
  const attentionTimestamp = parseOptionalIsoDate(snapshot.attentionTimestamp);
  const archivedAt = parseOptionalIsoDate(snapshot.archivedAt);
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
    waitingOn: snapshot.waitingOn,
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
