import { joinDirectoryPath, parentDirectory, pathBaseName } from "./options";

export interface DirectoryBrowserEntry {
  name: string;
  path: string;
}

export interface DirectoryBreadcrumb {
  label: string;
  path: string;
}

export interface DirectoryQuickJumpRoot {
  label: string;
  path: string;
  kind: "home" | "drive" | "root" | "recent";
}

export interface RawDirectorySuggestionEntry {
  path: string;
  kind: "file" | "directory";
}

export interface CreatedFolderRecord {
  parentDir: string;
  relativePath: string;
  fullPath: string;
  name: string;
}

const STANDARD_WINDOWS_DRIVES = ["C", "D", "E", "F"] as const;
const MAX_RECENT_QUICK_JUMPS = 5;
const HIDDEN_WINDOWS_ROOT_FOLDERS = new Set(["system volume information"]);

export function isWindowsPath(value: string): boolean {
  const trimmed = value.trim();
  if (/^[A-Za-z]:([\\/]|$)/u.test(trimmed)) return true;
  if (trimmed.startsWith("\\\\")) return true;
  return trimmed.includes("\\") && !trimmed.startsWith("/");
}

export function isWindowsDriveRoot(value: string): boolean {
  return /^[A-Za-z]:\\$/u.test(normalizeBrowsePath(value));
}

export function isAbsoluteDirectoryPath(value: string): boolean {
  const trimmed = value.trim();
  return /^[A-Za-z]:[\\/]/u.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\\\");
}

/**
 * Normalizes a directory path for browsing and display:
 * - `"~"` / `"~/"` / `"~\\"` -> `"~"`
 * - Windows drive bare `"c:"` -> `"C:\\"`, `"c:/work/foo/"` -> `"C:\\work\\foo"`
 * - POSIX `"/home/dev/"` -> `"/home/dev"`, `"/"` -> `"/"`
 */
export function normalizeBrowsePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "~";
  if (trimmed === "~" || trimmed === "~/" || trimmed === "~\\") return "~";
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    const rest = trimmed
      .slice(2)
      .replace(/\\/g, "/")
      .replace(/\/{2,}/g, "/")
      .replace(/\/+$/u, "");
    return rest ? `~/${rest}` : "~";
  }

  const driveMatch = trimmed.match(/^([A-Za-z]):(?:[\\/](.*))?$/u);
  if (driveMatch) {
    const drive = driveMatch[1].toUpperCase();
    const rest = (driveMatch[2] ?? "")
      .replace(/\//g, "\\")
      .replace(/\\{2,}/g, "\\")
      .replace(/^\\+|\\+$/gu, "");
    return rest ? `${drive}:\\${rest}` : `${drive}:\\`;
  }

  if (trimmed.startsWith("\\\\")) {
    const rest = trimmed
      .slice(2)
      .replace(/\//g, "\\")
      .replace(/\\{2,}/g, "\\")
      .replace(/\\+$/gu, "");
    return `\\\\${rest}`;
  }

  if (trimmed.startsWith("/")) {
    const collapsed = trimmed.replace(/\/{2,}/g, "/").replace(/\/+$/u, "");
    return collapsed || "/";
  }

  return trimmed.replace(/[\\/]+$/u, "");
}

/** Case-insensitive comparison key on Windows paths, exact on POSIX paths. */
export function pathComparisonKey(value: string): string {
  const normalized = normalizeBrowsePath(value);
  return isWindowsPath(normalized) ? normalized.toLowerCase() : normalized;
}

/** True when `candidate` is the same folder as `target` or nested anywhere inside `target`. */
export function isPathInsideOrEqual(candidate: string, target: string): boolean {
  const candidateKey = pathComparisonKey(candidate);
  const targetKey = pathComparisonKey(target);
  if (candidateKey === targetKey) return true;
  const separator = isWindowsPath(targetKey) ? "\\" : "/";
  const prefix = targetKey.endsWith(separator) ? targetKey : `${targetKey}${separator}`;
  return candidateKey.startsWith(prefix);
}

export function resolveChildDirectoryPath(currentDir: string, entryPath: string): string {
  const trimmed = entryPath.trim();
  if (isAbsoluteDirectoryPath(trimmed)) {
    return normalizeBrowsePath(trimmed);
  }
  const normalizedCurrent = normalizeBrowsePath(currentDir);
  const cleanedChild = trimmed.replace(/^[\\/]+|[\\/]+$/gu, "");
  if (!cleanedChild || cleanedChild === ".") return normalizedCurrent;
  return normalizeBrowsePath(joinDirectoryPath(normalizedCurrent, cleanedChild));
}

function shouldHideSystemFolder(currentDir: string, name: string): boolean {
  if (!isWindowsDriveRoot(currentDir)) return false;
  return name.startsWith("$") || HIDDEN_WINDOWS_ROOT_FOLDERS.has(name.toLowerCase());
}

export function buildDirectoryBrowserEntries(
  currentDir: string,
  rawEntries: readonly RawDirectorySuggestionEntry[],
): DirectoryBrowserEntry[] {
  const currentKey = pathComparisonKey(currentDir);
  const seen = new Set<string>();
  const result: DirectoryBrowserEntry[] = [];

  for (const entry of rawEntries) {
    if (entry.kind !== "directory") continue;
    const fullPath = resolveChildDirectoryPath(currentDir, entry.path);
    const key = pathComparisonKey(fullPath);
    if (key === currentKey || seen.has(key)) continue;
    seen.add(key);
    const name = pathBaseName(fullPath);
    if (!name || shouldHideSystemFolder(currentDir, name)) continue;
    result.push({ name, path: fullPath });
  }

  return result.sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base", numeric: true }),
  );
}

export function buildBreadcrumbs(dir: string): DirectoryBreadcrumb[] {
  const normalized = normalizeBrowsePath(dir);
  if (normalized === "~") {
    return [{ label: "~", path: "~" }];
  }
  if (normalized.startsWith("~/")) {
    const parts = normalized.slice(2).split("/").filter(Boolean);
    const crumbs: DirectoryBreadcrumb[] = [{ label: "~", path: "~" }];
    let acc = "~";
    for (const part of parts) {
      acc = `${acc}/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  const driveMatch = normalized.match(/^([A-Za-z]):\\(.*)$/u);
  if (driveMatch) {
    const root = `${driveMatch[1]}:\\`;
    const parts = driveMatch[2].split("\\").filter(Boolean);
    const crumbs: DirectoryBreadcrumb[] = [{ label: root, path: root }];
    let acc = root;
    for (const part of parts) {
      acc = joinDirectoryPath(acc, part);
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  if (normalized.startsWith("\\\\")) {
    const parts = normalized.slice(2).split("\\").filter(Boolean);
    if (parts.length < 2) {
      return [{ label: normalized, path: normalized }];
    }
    const shareRoot = `\\\\${parts[0]}\\${parts[1]}`;
    const crumbs: DirectoryBreadcrumb[] = [{ label: shareRoot, path: shareRoot }];
    let acc = shareRoot;
    for (const part of parts.slice(2)) {
      acc = `${acc}\\${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  if (normalized.startsWith("/")) {
    const parts = normalized.slice(1).split("/").filter(Boolean);
    const crumbs: DirectoryBreadcrumb[] = [{ label: "/", path: "/" }];
    let acc = "";
    for (const part of parts) {
      acc = `${acc}/${part}`;
      crumbs.push({ label: part, path: acc });
    }
    return crumbs;
  }

  return [{ label: normalized, path: normalized }];
}

export function browserParentDirectory(dir: string, homeDir: string | null): string | null {
  const normalized = normalizeBrowsePath(dir);
  if (normalized === "~") {
    return homeDir ? parentDirectory(normalizeBrowsePath(homeDir)) : null;
  }
  return parentDirectory(normalized);
}

export function detectHostWindowsStyle(
  currentDir: string,
  homeDir: string | null,
  recommendedPaths: readonly string[],
): boolean {
  if (isWindowsPath(currentDir)) return true;
  if (homeDir && isWindowsPath(homeDir)) return true;
  return recommendedPaths.some((item) => isWindowsPath(item));
}

/**
 * Formats a recent project parent path for a quick-jump chip so it stays readable
 * and unambiguous (e.g. `C:\work`, `~\AppData\Local`, `dev/projects`).
 */
export function formatRecentRootLabel(dirPath: string, homeDir: string | null): string {
  const normalized = normalizeBrowsePath(dirPath);
  if (homeDir) {
    const normalizedHome = normalizeBrowsePath(homeDir);
    if (
      isPathInsideOrEqual(normalized, normalizedHome) &&
      pathComparisonKey(normalized) !== pathComparisonKey(normalizedHome)
    ) {
      const separator = isWindowsPath(normalized) ? "\\" : "/";
      const rel = normalized.slice(normalizedHome.length).replace(/^[\\/]+/u, "");
      const relParts = rel.split(/[\\/]+/u).filter(Boolean);
      if (relParts.length <= 2) return `~${separator}${relParts.join(separator)}`;
      return `~${separator}...${separator}${relParts.slice(-2).join(separator)}`;
    }
  }

  const driveMatch = normalized.match(/^([A-Za-z]):\\(.*)$/u);
  if (driveMatch) {
    const parts = driveMatch[2].split("\\").filter(Boolean);
    if (parts.length <= 1) return normalized;
    return parts.slice(-2).join("\\");
  }

  if (normalized.startsWith("/")) {
    const parts = normalized.slice(1).split("/").filter(Boolean);
    if (parts.length <= 1) return normalized;
    return parts.slice(-2).join("/");
  }

  return pathBaseName(normalized) || normalized;
}

export function buildQuickJumpRoots(input: {
  currentDir: string;
  homeDir: string | null;
  recommendedPaths: readonly string[];
  isWindows: boolean;
}): DirectoryQuickJumpRoot[] {
  const roots: DirectoryQuickJumpRoot[] = [];
  const seen = new Set<string>();

  const pushRoot = (item: DirectoryQuickJumpRoot) => {
    const normalizedPath = normalizeBrowsePath(item.path);
    const key = pathComparisonKey(normalizedPath);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ ...item, path: normalizedPath });
  };

  const homePath = input.homeDir ? normalizeBrowsePath(input.homeDir) : "~";
  pushRoot({ label: "Home", path: homePath, kind: "home" });

  if (input.isWindows) {
    const drives = new Set<string>(STANDARD_WINDOWS_DRIVES);
    for (const candidate of [input.currentDir, input.homeDir ?? "", ...input.recommendedPaths]) {
      const match = candidate.trim().match(/^([A-Za-z]):/u);
      if (match) drives.add(match[1].toUpperCase());
    }
    for (const letter of [...drives].sort()) {
      pushRoot({ label: `${letter}:\\`, path: `${letter}:\\`, kind: "drive" });
    }
  } else {
    pushRoot({ label: "/", path: "/", kind: "root" });
  }

  let recentAdded = 0;
  for (const projectPath of input.recommendedPaths) {
    if (recentAdded >= MAX_RECENT_QUICK_JUMPS) break;
    const parent = parentDirectory(projectPath);
    if (!parent) continue;
    const normalizedParent = normalizeBrowsePath(parent);
    const key = pathComparisonKey(normalizedParent);
    if (seen.has(key)) continue;
    pushRoot({
      label: formatRecentRootLabel(normalizedParent, input.homeDir),
      path: normalizedParent,
      kind: "recent",
    });
    recentAdded += 1;
  }

  return roots;
}

export function isDirectPathInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  return (
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[A-Za-z]:/u.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  );
}

export function filterDirectoryBrowserEntries(
  entries: readonly DirectoryBrowserEntry[],
  filterText: string,
): DirectoryBrowserEntry[] {
  const query = filterText.trim().toLowerCase();
  if (!query) return [...entries];
  return entries.filter(
    (entry) => entry.name.toLowerCase().includes(query) || entry.path.toLowerCase().includes(query),
  );
}
