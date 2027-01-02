// 内网网页/控制台书签 store (`paseoGo.webBookmarks`): zustand + AsyncStorage
// persist, validated with zod like favorites/commands. Stores Tailnet console URLs
// (Proxmox, Portainer, Grafana, Synology, OpenWrt, self-hosted apps) along with
// per-site Desktop UA preference and pin ordering.
import AsyncStorage from "@react-native-async-storage/async-storage";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { z } from "zod";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

const ShellWebBookmarkSchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  url: z.string().min(1),
  note: z.string().optional(),
  desktopMode: z.boolean().default(false),
  pinned: z.boolean().default(false),
  addedAt: z.number().int().nonnegative(),
  lastVisitedAt: z.number().int().nonnegative().optional(),
});

export type ShellWebBookmark = z.infer<typeof ShellWebBookmarkSchema>;

export interface ShellWebBookmarkInput {
  title?: string;
  url: string;
  note?: string;
  desktopMode?: boolean;
  pinned?: boolean;
}

const PaseoGoWebBookmarksPersistedSchema = z.strictObject({
  items: z.array(ShellWebBookmarkSchema),
});

const UNSAFE_SCHEME_RE = /^(javascript|data|file|vbscript|about):/i;
const HAS_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/**
 * Normalizes user-entered intranet/web URLs into a valid `http:` or `https:` URL.
 * Bare host/IP inputs like `100.79.101.62:3000` or `desktop-qhargh6:8080/ui`
 * default to `http://`. Rejects empty input and non-HTTP(S) schemes.
 */
export function normalizeWebBookmarkUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || UNSAFE_SCHEME_RE.test(trimmed)) return null;
  const candidate = HAS_SCHEME_RE.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  return parsed.toString();
}

/** Derives a readable fallback title (host[:port]) when the user leaves title empty. */
export function deriveWebBookmarkTitle(normalizedUrl: string): string {
  try {
    const parsed = new URL(normalizedUrl);
    return parsed.host || normalizedUrl;
  } catch {
    return normalizedUrl;
  }
}

function createBookmarkId(): string {
  const value =
    typeof globalThis.crypto?.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `web-${value}`;
}

export function sortWebBookmarks(items: readonly ShellWebBookmark[]): ShellWebBookmark[] {
  return [...items].sort((left, right) => {
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
    const leftAt = left.lastVisitedAt ?? left.addedAt;
    const rightAt = right.lastVisitedAt ?? right.addedAt;
    return rightAt - leftAt;
  });
}

interface PaseoGoWebBookmarksState {
  items: ShellWebBookmark[];
  addBookmark: (input: ShellWebBookmarkInput, at?: number) => string | null;
  updateBookmark: (id: string, patch: ShellWebBookmarkInput) => boolean;
  removeBookmark: (id: string) => void;
  togglePinned: (id: string) => void;
  touchVisited: (id: string, at?: number) => void;
  clearAll: () => void;
}

export const usePaseoGoWebBookmarksStore = create<PaseoGoWebBookmarksState>()(
  persist<PaseoGoWebBookmarksState, [], [], z.infer<typeof PaseoGoWebBookmarksPersistedSchema>>(
    (set) => ({
      items: [],

      addBookmark: (input, at) => {
        const normalizedUrl = normalizeWebBookmarkUrl(input.url);
        if (!normalizedUrl) return null;
        const id = createBookmarkId();
        const title = input.title?.trim() || deriveWebBookmarkTitle(normalizedUrl);
        const note = input.note?.trim() || undefined;
        const entry: ShellWebBookmark = {
          id,
          title,
          url: normalizedUrl,
          ...(note ? { note } : {}),
          desktopMode: Boolean(input.desktopMode),
          pinned: Boolean(input.pinned),
          addedAt: at ?? Date.now(),
        };
        set((state) => ({ items: [entry, ...state.items] }));
        return id;
      },

      updateBookmark: (id, patch) => {
        const normalizedUrl = normalizeWebBookmarkUrl(patch.url);
        if (!normalizedUrl) return false;
        const title = patch.title?.trim() || deriveWebBookmarkTitle(normalizedUrl);
        const note = patch.note?.trim() || undefined;
        set((state) => ({
          items: state.items.map((item) =>
            item.id === id
              ? {
                  id: item.id,
                  title,
                  url: normalizedUrl,
                  ...(note ? { note } : {}),
                  desktopMode: Boolean(patch.desktopMode),
                  pinned: Boolean(patch.pinned),
                  addedAt: item.addedAt,
                  ...(item.lastVisitedAt !== undefined
                    ? { lastVisitedAt: item.lastVisitedAt }
                    : {}),
                }
              : item,
          ),
        }));
        return true;
      },

      removeBookmark: (id) =>
        set((state) => ({
          items: state.items.filter((item) => item.id !== id),
        })),

      togglePinned: (id) =>
        set((state) => ({
          items: state.items.map((item) =>
            item.id === id ? { ...item, pinned: !item.pinned } : item,
          ),
        })),

      touchVisited: (id, at) =>
        set((state) => ({
          items: state.items.map((item) =>
            item.id === id ? { ...item, lastVisitedAt: at ?? Date.now() } : item,
          ),
        })),

      clearAll: () => set({ items: [] }),
    }),
    {
      name: "paseoGo.webBookmarks",
      storage: createValidatedPersistStorage(AsyncStorage, PaseoGoWebBookmarksPersistedSchema),
      partialize: (state) => ({ items: state.items }),
    },
  ),
);

export function findWebBookmarkByUrl(
  items: readonly ShellWebBookmark[],
  rawUrl: string,
): ShellWebBookmark | null {
  const normalized = normalizeWebBookmarkUrl(rawUrl);
  if (!normalized) return null;
  return items.find((item) => item.url === normalized) ?? null;
}
