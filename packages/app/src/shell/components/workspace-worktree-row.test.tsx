/**
 * @vitest-environment jsdom
 */
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      options?.count !== undefined ? `${key}:${options.count}` : key,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => {}) }));
vi.mock("expo-haptics", () => ({ selectionAsync: vi.fn(async () => {}) }));
vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ show: vi.fn(), error: vi.fn() }),
}));
vi.mock("@/components/ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ContextMenuItem: ({
    children,
    onSelect,
    testID,
  }: {
    children: React.ReactNode;
    onSelect?: () => void;
    testID?: string;
  }) => (
    <button type="button" data-testid={testID} onClick={onSelect}>
      {children}
    </button>
  ),
  ContextMenuTrigger: ({
    children,
    onPress,
    testID,
    accessibilityLabel,
  }: {
    children: React.ReactNode;
    onPress?: () => void;
    testID?: string;
    accessibilityLabel?: string;
  }) => (
    <button type="button" data-testid={testID} aria-label={accessibilityLabel} onClick={onPress}>
      {children}
    </button>
  ),
}));

import { WorkspaceWorktreeRow } from "@/shell/components/workspace-worktree-row";
import type { ShellWorktreeRow, WorkspaceTreeAgent } from "@/shell/workspace/derive";

const ROW: ShellWorktreeRow<WorkspaceTreeAgent> = {
  key: "h1:w1",
  serverId: "h1",
  projectId: "p1",
  workspaceId: "w1",
  workspaceIds: ["w1"],
  name: "机关算不尽",
  cwd: "C:\\work\\CardGame",
  branch: "main",
  sessions: [],
  activeCount: 1,
  needsInputCount: 0,
  lastUsedAt: 0,
};

beforeEach(() => {
  vi.stubGlobal("React", React);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WorkspaceWorktreeRow interactions", () => {
  it("toggles expand/collapse when tapping the row body or chevron, and opens files only via the right files button", () => {
    const onToggle = vi.fn();
    const onOpenFiles = vi.fn();
    const onArchive = vi.fn();

    render(
      <WorkspaceWorktreeRow
        row={ROW}
        expanded={false}
        dimmed={false}
        onToggle={onToggle}
        onOpenFiles={onOpenFiles}
        onArchive={onArchive}
      />,
    );

    fireEvent.click(screen.getByTestId("shell-workspace-worktree-h1:w1"));
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith(ROW);
    expect(onOpenFiles).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("shell-workspace-worktree-toggle-h1:w1"));
    expect(onToggle).toHaveBeenCalledTimes(2);
    expect(onOpenFiles).not.toHaveBeenCalled();

    const filesButton = screen.getByTestId("shell-workspace-worktree-files-h1:w1");
    expect(filesButton.getAttribute("aria-label")).toBe("workspace.openFiles");
    fireEvent.click(filesButton);
    expect(onOpenFiles).toHaveBeenCalledTimes(1);
    expect(onOpenFiles).toHaveBeenCalledWith(ROW);
    expect(onToggle).toHaveBeenCalledTimes(2);
  });
});
