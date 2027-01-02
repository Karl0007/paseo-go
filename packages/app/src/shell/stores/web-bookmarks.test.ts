import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => {
  const storage = new Map<string, string>();
  return {
    default: {
      getItem: vi.fn((key: string) => Promise.resolve(storage.get(key) ?? null)),
      setItem: vi.fn((key: string, value: string) => {
        storage.set(key, value);
        return Promise.resolve();
      }),
      removeItem: vi.fn((key: string) => {
        storage.delete(key);
        return Promise.resolve();
      }),
    },
  };
});

import {
  deriveWebBookmarkTitle,
  findWebBookmarkByUrl,
  normalizeWebBookmarkUrl,
  sortWebBookmarks,
  usePaseoGoWebBookmarksStore,
} from "./web-bookmarks";

describe("web-bookmarks store", () => {
  beforeEach(() => {
    usePaseoGoWebBookmarksStore.getState().clearAll();
  });

  it("normalizes bare intranet addresses to http and rejects unsafe schemes", () => {
    expect(normalizeWebBookmarkUrl("100.79.101.62:3000")).toBe("http://100.79.101.62:3000/");
    expect(normalizeWebBookmarkUrl("https://proxmox.tail07ded5.ts.net:8006/#v1")).toBe(
      "https://proxmox.tail07ded5.ts.net:8006/#v1",
    );
    expect(normalizeWebBookmarkUrl("desktop-qhargh6:8080/ui")).toBe(
      "http://desktop-qhargh6:8080/ui",
    );
    expect(normalizeWebBookmarkUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeWebBookmarkUrl("file:///etc/passwd")).toBeNull();
    expect(normalizeWebBookmarkUrl("   ")).toBeNull();
  });

  it("derives host fallback title and sorts pinned before recently visited", () => {
    expect(deriveWebBookmarkTitle("http://100.89.111.70:6767/")).toBe("100.89.111.70:6767");

    const store = usePaseoGoWebBookmarksStore.getState();
    const idA = store.addBookmark({ url: "100.79.101.62:3000" }, 100);
    const idB = store.addBookmark(
      { title: "Proxmox", url: "https://100.79.101.62:8006", pinned: true },
      50,
    );
    expect(idA).not.toBeNull();
    expect(idB).not.toBeNull();

    usePaseoGoWebBookmarksStore.getState().touchVisited(idA!, 200);
    const sorted = sortWebBookmarks(usePaseoGoWebBookmarksStore.getState().items);
    expect(sorted.map((b) => b.title)).toEqual(["Proxmox", "100.79.101.62:3000"]);
    expect(findWebBookmarkByUrl(sorted, "100.79.101.62:3000")?.id).toBe(idA);
  });
});
