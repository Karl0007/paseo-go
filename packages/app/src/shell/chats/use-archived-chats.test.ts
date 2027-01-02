import { describe, expect, it } from "vitest";
import { archivedEntryToAggregatedAgent, type ArchivedHistoryEntry } from "./use-archived-chats";

describe("archivedEntryToAggregatedAgent", () => {
  it("converts a daemon archived history entry into an AggregatedAgent with archivedAt", () => {
    const entry = {
      agent: {
        id: "agent-42",
        provider: "codex",
        status: "idle",
        cwd: "C:\\work\\CardGame",
        workspaceId: "wks_1",
        title: "已归档测试对话",
        createdAt: "2027-01-01T10:00:00.000Z",
        updatedAt: "2027-01-02T10:00:00.000Z",
        archivedAt: "2027-01-02T10:05:00.000Z",
        pendingPermissions: [],
        requiresAttention: false,
        attentionReason: null,
        attentionTimestamp: null,
        labels: {},
        lastMessagePreview: "上次收尾已完成",
        lastMessageRole: "assistant",
        ownership: "paseo",
        externalLooksActive: false,
        origin: "launch",
      },
      project: null,
    } as unknown as ArchivedHistoryEntry;

    const aggregated = archivedEntryToAggregatedAgent(entry, "srv-1", "LAPTOP");
    expect(aggregated.id).toBe("agent-42");
    expect(aggregated.serverId).toBe("srv-1");
    expect(aggregated.serverLabel).toBe("LAPTOP");
    expect(aggregated.title).toBe("已归档测试对话");
    expect(aggregated.archivedAt).toBeInstanceOf(Date);
    expect(aggregated.archivedAt?.toISOString()).toBe("2027-01-02T10:05:00.000Z");
    expect(aggregated.lastMessagePreview).toBe("上次收尾已完成");
  });
});
