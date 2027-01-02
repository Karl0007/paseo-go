import { useCallback, useMemo } from "react";
import {
  parseDateOrNull,
  type FetchAgentHistoryResponseMessage,
} from "@getpaseo/protocol/messages";
import { useQueryClient } from "@tanstack/react-query";
import { useHostQueries } from "@/data/host-query";
import type { AggregatedAgent } from "@/hooks/use-aggregated-agents";
import { useHostFeatureMap } from "@/runtime/host-features";
import type { HostProfile } from "@/types/host-connection";
import { TURN_LIVENESS_IDLE } from "@/timeline/turn-liveness";

export type ArchivedHistoryEntry = FetchAgentHistoryResponseMessage["payload"]["entries"][number];

const ARCHIVED_FETCH_LIMIT = 100;

export function archivedAgentsQueryKey(serverId: string) {
  return ["shell-archived-agents", serverId] as const;
}

/**
 * Converts a `fetch_agent_history_response` entry (daemon archived snapshot) into
 * the same `AggregatedAgent` shape that `ChatsScreenBody` renders for live rows.
 */
export function archivedEntryToAggregatedAgent(
  entry: ArchivedHistoryEntry,
  serverId: string,
  serverLabel: string,
): AggregatedAgent {
  const { agent } = entry;
  const createdAt = parseDateOrNull(agent.createdAt) ?? new Date(0);
  const updatedAt = parseDateOrNull(agent.updatedAt) ?? createdAt;
  const lastActivityAt = updatedAt;
  const archivedAt = agent.archivedAt
    ? (parseDateOrNull(agent.archivedAt) ?? updatedAt)
    : updatedAt;
  const attentionTimestamp = agent.attentionTimestamp
    ? parseDateOrNull(agent.attentionTimestamp)
    : null;

  return {
    id: agent.id,
    serverId,
    serverLabel,
    title: agent.title ?? null,
    status: agent.status,
    backgroundWork: agent.backgroundWork,
    waitingOn: agent.waitingOn,
    turn: TURN_LIVENESS_IDLE,
    lastActivityAt,
    cwd: agent.cwd,
    workspaceId: agent.workspaceId,
    provider: agent.provider,
    pendingPermissionCount: agent.pendingPermissions?.length ?? 0,
    requiresAttention: agent.requiresAttention,
    attentionReason: agent.attentionReason,
    attentionTimestamp,
    archivedAt,
    createdAt,
    labels: agent.labels ?? {},
    projectPlacement: entry.project ?? undefined,
    lastMessagePreview: agent.lastMessagePreview ?? null,
    lastMessageRole: agent.lastMessageRole ?? null,
    ownership: agent.ownership ?? null,
    externalLooksActive: agent.externalLooksActive ?? null,
    origin: agent.origin,
    activeSubagents: agent.activeSubagents,
  };
}

/**
 * Loads server-archived chats across every connected host that supports
 * `archivedAgentsFilter` (`>= v0.21.0`). Active agents live in `session.agents`;
 * archived agents are deliberately excluded from the active directory and must be
 * fetched from `fetch_agent_history_request` with `archivedOnly: true`.
 */
export function useShellArchivedAgents(hosts: readonly HostProfile[]): {
  serverArchivedAgents: AggregatedAgent[];
  refetchArchived: () => void;
} {
  const queryClient = useQueryClient();
  const hostIds = useMemo(() => hosts.map((host) => host.serverId), [hosts]);
  const supportsFilter = useHostFeatureMap(hostIds, "archivedAgentsFilter");

  const queries = useHostQueries(
    useMemo(
      () =>
        hosts.map((host) => ({
          serverId: host.serverId,
          queryKey: archivedAgentsQueryKey(host.serverId),
          read: async (client) => {
            const payload = await client.fetchAgentHistory({
              filter: {
                archivedOnly: true,
                excludeSubagents: true,
              },
              sort: [{ key: "archived_at", direction: "desc" }],
              page: { limit: ARCHIVED_FETCH_LIMIT },
            });
            return payload.entries.map((entry) =>
              archivedEntryToAggregatedAgent(entry, host.serverId, host.label),
            );
          },
          enabled: supportsFilter.get(host.serverId) === true,
          dataShape: "list" as const,
          retry: false,
          staleTimeMs: 30_000,
        })),
      [hosts, supportsFilter],
    ),
  );

  const serverArchivedAgents = useMemo(() => {
    const merged: AggregatedAgent[] = [];
    for (const query of queries) {
      if (query.data) merged.push(...query.data);
    }
    return merged;
  }, [queries]);

  const refetchArchived = useCallback(() => {
    for (const serverId of hostIds) {
      void queryClient.invalidateQueries({ queryKey: archivedAgentsQueryKey(serverId) });
    }
  }, [hostIds, queryClient]);

  return { serverArchivedAgents, refetchArchived };
}
