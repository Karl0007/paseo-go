/**
 * @vitest-environment jsdom
 */
// Regression test for v0.23.3 FilePane crash on `(detail)/preview`:
// `FilePane` -> `useFilePanelChoice` -> `usePaneContext()` threw `Error: Invariant failed`
// whenever a user tapped an HTML/Markdown/Code file in Paseo Go because `preview.tsx`
// mounted `FilePane` outside `PaneProvider` + `PaneFocusProvider`.
import React from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePaneContext, usePaneFocus, usePaneTarget } from "@/panels/pane-context";

vi.mock("@/file-pane/pane", () => ({ FilePane: () => null }));
vi.mock("@/hooks/use-file-download", () => ({ useFileDownload: () => vi.fn() }));
vi.mock("@/shell/files/use-shell-file-actions", () => ({
  useShellFileActions: () => ({
    isFavorite: false,
    toggleFavorite: vi.fn(),
    copyAbsolutePath: vi.fn(),
    addToChat: vi.fn(),
  }),
}));
vi.mock("@/shell/components/file-action-menu", () => ({ ShellFileOverflowMenu: () => null }));

import { ShellPreviewPaneBoundary } from "./preview";

function PaneConsumerProbe() {
  const pane = usePaneContext();
  const target = usePaneTarget();
  const focus = usePaneFocus();
  return (
    <div data-testid="probe">
      {pane.workspace.key}|{pane.host}|{target.kind === "file" ? target.path : "other"}|
      {String(focus.isInteractive)}
    </div>
  );
}

beforeEach(() => {
  vi.stubGlobal("React", React);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ShellPreviewPaneBoundary", () => {
  it("supplies PaneContext, PaneTarget, and PaneFocus so FilePane (HTML/Markdown/etc.) never throws Invariant failed", () => {
    render(
      <ShellPreviewPaneBoundary
        serverId="srv-1"
        workspaceId="wks-1"
        workspaceRoot="C:\\work\\CardGame"
        filePath="index.html"
        onClose={vi.fn()}
      >
        <PaneConsumerProbe />
      </ShellPreviewPaneBoundary>,
    );
    expect(screen.getByTestId("probe").textContent).toBe("srv-1:wks-1|sheet|index.html|true");
  });

  it("still supplies a valid WorkspaceRef fallback when workspaceId is empty (favorite deep link)", () => {
    render(
      <ShellPreviewPaneBoundary
        serverId="srv-1"
        workspaceId=""
        workspaceRoot="C:\\work\\CardGame"
        filePath="docs/demo.html"
        onClose={vi.fn()}
      >
        <PaneConsumerProbe />
      </ShellPreviewPaneBoundary>,
    );
    expect(screen.getByTestId("probe").textContent).toBe("srv-1:preview|sheet|docs/demo.html|true");
  });
});
