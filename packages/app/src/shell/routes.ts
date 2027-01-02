// All route strings the Paseo Go shell navigates with (DESIGN.md §2.3) — single
// source of truth. Shell screens push SHELL.* within their own group and OFFICIAL.*
// to reuse upstream routes unchanged (D2). DETAIL.* is the root-Stack push stack:
// the C6 preview plus the KI-9 secondary screens (files/import/commands-edit/
// rename) — migrated out of the (shell) Tabs' hidden screens so every one of them
// is a real push with the native slide-in and pop-back (the global pathnames are
// unchanged: expo-router strips the group prefix, `/files/…` `/import` etc.).
//
// R2-12: the group/segment NAMES below are what EVERY route-name comparison in the
// shell consumes (session-header capsule predicate, tablet selection, split
// predicates, focused-tab drill-down), and the SHELL.*/DETAIL.* paths are built
// FROM them — a rename can only ever happen here. routes.test.ts pairs the whole
// set against the real src/app file tree, so a drifted name fails the suite
// instead of silently killing navigation (capsule never shows, tab jumps miss).
import type { Href } from "expo-router";
import type { FilesScreenTab } from "@/shell/files/files-tabs";
import {
  buildHostWorkspaceOpenRoute,
  buildHostWorkspaceRoute,
  buildSettingsHostsRoute,
} from "@/utils/host-routes";

/** Root-stack group names (expo-router directory names, no leading slash). */
export const SHELL_ROOT_ROUTE = "(shell)";
export const DETAIL_ROOT_ROUTE = "(detail)";
/** Official host navigator route (directory `src/app/h/[serverId]`). */
export const HOST_ROOT_ROUTE = "h/[serverId]";
/** Segment of the official workspace-session route under the host navigator. */
export const HOST_WORKSPACE_SEGMENT = "workspace";
/** Files browse screen's segment under the (detail) group (group-stripped:
 * `/files/…` — the split predicates derive the workspace section from it). */
export const FILES_ROUTE_SEGMENT = "files";
// The import screen's route NAME inside the (detail) navigator — the deepest
// focused route a back press sees there (B4-BACK's frontmost identity; the
// group folder itself is a nested-navigator route, never the leaf).
export const IMPORT_ROUTE_NAME = "import";

// Tab screen names for in-navigator jumps (navigation.navigate never pops the root
// stack, unlike a path navigate). Also the source for the tab pathnames below and
// the rail's section keys.
export const SHELL_TAB = {
  chats: "chats",
  workspace: "workspace",
  common: "common",
  me: "me",
} as const;

export const SHELL = {
  root: `/${SHELL_ROOT_ROUTE}`,
  chats: `/${SHELL_ROOT_ROUTE}/${SHELL_TAB.chats}`,
  workspace: `/${SHELL_ROOT_ROUTE}/${SHELL_TAB.workspace}`,
  common: `/${SHELL_ROOT_ROUTE}/${SHELL_TAB.common}`,
  me: `/${SHELL_ROOT_ROUTE}/${SHELL_TAB.me}`,
} as const;

// 详情栈 (C6 ruling, KI-9 completion): every secondary screen lives in this
// top-level group so opening it is a real root-Stack push — hardware/gesture back
// pops it naturally onto whatever screen opened it, unlike a hidden-tab screen
// whose back had to be intercepted in-tab (C5 KI-2 form, retired by KI-9).
export const DETAIL = {
  preview: `/${DETAIL_ROOT_ROUTE}/preview`,
  files: `/${DETAIL_ROOT_ROUTE}/${FILES_ROUTE_SEGMENT}/[serverId]/[workspaceId]`,
  // C10 导入屏: ＋菜单 push 进入。
  import: `/${DETAIL_ROOT_ROUTE}/import`,
  // C7 快捷指令表单屏: 常用 ＋新建/编辑 push 进入。
  commandsEdit: `/${DETAIL_ROOT_ROUTE}/commands/edit`,
  // 内网网页书签表单屏: 常用 ＋添加网页 / 浏览器顶栏收藏 push 进入。
  bookmarkEdit: `/${DETAIL_ROOT_ROUTE}/bookmarks/edit`,
  // 内置 Tailnet WebView 浏览器（单页全屏 + 顶栏）: 从常用或任意书签 push 进入。
  browser: `/${DETAIL_ROOT_ROUTE}/browser`,
  // C33 重命名屏: 行长按菜单与胶囊 ⋯ 的 rename 项 push 进入（菜单本体因此去掉了
  // 输入子页、转回 popover，DESIGN §14.3/§14.4）。
  rename: `/${DETAIL_ROOT_ROUTE}/rename`,
  // 内置 Tailscale（userspace tsnet）配置与诊断页：从「我的」push 进入。
  tailscale: `/${DETAIL_ROOT_ROUTE}/tailscale`,
} as const;

// Preview params ride the query string: paths carry CJK, spaces, '?' and '%', so
// they go through the object form and expo-router's own encoding — never a
// hand-assembled string (routes.test guards the round-trip).
export interface ShellPreviewParams {
  serverId: string;
  workspaceId: string;
  /** Workspace-relative file path, as the explorer reports it. */
  path: string;
  name: string;
  workspaceRoot?: string;
}

export function shellPreviewHref(params: ShellPreviewParams): Href {
  return { pathname: DETAIL.preview, params: { ...params } } as Href;
}

// The files route is dynamic; push it through this param object so the segment
// names stay in one place and expo-router handles encoding (C5 rows → C6 browse,
// KI-9 single root-stack instance). `tab` is the INITIAL page tab only (KI-9 菜单
// 收敛: 查看项目文件=files / 查看 diff=diff) — the screen consumes it once into
// in-screen state (C27 裁定 4: 不入 persist、不进后续 URL 状态); anything unknown
// falls back to 文件 via resolveFilesScreenTab.
export function shellFilesHref(serverId: string, workspaceId: string, tab?: FilesScreenTab): Href {
  return {
    pathname: DETAIL.files,
    params: { serverId, workspaceId, ...(tab ? { tab } : {}) },
  } as Href;
}

// 快捷指令表单屏: same screen serves 新建 (no id) and 编辑 (?id=) — the id goes
// through the object form so expo-router owns the encoding, like the preview params.
export function shellCommandEditHref(id?: string): Href {
  return (id ? { pathname: DETAIL.commandsEdit, params: { id } } : DETAIL.commandsEdit) as Href;
}

export interface ShellBrowserParams {
  url: string;
  title?: string;
  desktopMode?: boolean;
  bookmarkId?: string;
}

export function shellBrowserHref(params: ShellBrowserParams): Href {
  return {
    pathname: DETAIL.browser,
    params: {
      url: params.url,
      ...(params.title ? { title: params.title } : {}),
      ...(params.desktopMode ? { desktopMode: "1" } : {}),
      ...(params.bookmarkId ? { bookmarkId: params.bookmarkId } : {}),
    },
  } as Href;
}

export interface ShellBookmarkEditParams {
  id?: string;
  url?: string;
  title?: string;
  desktopMode?: boolean;
}

export function shellBookmarkEditHref(params?: ShellBookmarkEditParams): Href {
  if (!params) return DETAIL.bookmarkEdit as Href;
  const query: Record<string, string> = {};
  if (params.id) query.id = params.id;
  if (params.url) query.url = params.url;
  if (params.title) query.title = params.title;
  if (params.desktopMode) query.desktopMode = "1";
  return (
    Object.keys(query).length > 0
      ? { pathname: DETAIL.bookmarkEdit, params: query }
      : DETAIL.bookmarkEdit
  ) as Href;
}

// C33 重命名屏: the target rides the object params (serverId/agentId can carry `/`
// and `:` — expo-router owns the encoding, routes.test pins the round-trip); the
// screen rebuilds the pins-store key `${serverId}:${agentId}` from them.
export interface ShellRenameParams {
  serverId: string;
  agentId: string;
}

export function shellRenameHref(params: ShellRenameParams): Href {
  return { pathname: DETAIL.rename, params: { ...params } } as Href;
}

// Workspace routes wrap the official builders (host-routes) so the shell never
// hand-assembles segments: `agentOpen` is the C4 open-intent target (workspace
// route + `?open=agent:<id>`), the replacement for the old `/h/[sid]/agent/[aid]`
// parse-stub push that flashed a white frame on back (SPIKE A2).
export const OFFICIAL = {
  workspace: (serverId: string, workspaceId: string) =>
    buildHostWorkspaceRoute(serverId, workspaceId),
  agentOpen: (serverId: string, workspaceId: string, agentId: string) =>
    buildHostWorkspaceOpenRoute(serverId, workspaceId, `agent:${agentId}`),
  hostSettings: (serverId: string) => `/h/${serverId}/settings`,
  // 全局设置: the official root-stack settings screen (settings/index route).
  settings: "/settings",
  welcome: "/welcome",
  // C17 新建对话: the official New Workspace screen (app/new.tsx → NewWorkspaceScreen,
  // 项目/主机/Chat 三选择器 + composer). Object form by ruling — real host ids carry
  // `/` and `:` (`.dev/paseo-home@192.168.31.190:6767`), so expo-router owns the query
  // encoding instead of a hand-assembled `?serverId=` string (routes.test pins it).
  newWorkspace: (serverId: string): Href => ({ pathname: "/new", params: { serverId } }) as Href,
  // 连接新主机: the official add-host intent (settings screen + AddHostMethodModal,
  // direct/SSH/pair-link). Works with hosts already present, unlike /welcome which
  // only offers the connect cards on first run.
  addHost: () => buildSettingsHostsRoute(),
} as const;
