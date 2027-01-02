import { describe, expect, it } from "vitest";
import {
  browserParentDirectory,
  buildBreadcrumbs,
  buildDirectoryBrowserEntries,
  buildQuickJumpRoots,
  detectHostWindowsStyle,
  filterDirectoryBrowserEntries,
  formatRecentRootLabel,
  isDirectPathInput,
  isPathInsideOrEqual,
  normalizeBrowsePath,
  pathComparisonKey,
  resolveChildDirectoryPath,
} from "./directory-browser-model";

describe("normalizeBrowsePath", () => {
  it("normalizes Windows drive roots, slashes, and bare drive letters", () => {
    expect(normalizeBrowsePath("c:")).toBe("C:\\");
    expect(normalizeBrowsePath("C:\\")).toBe("C:\\");
    expect(normalizeBrowsePath("c:/work/paseo-go/")).toBe("C:\\work\\paseo-go");
    expect(normalizeBrowsePath("D:\\Games\\\\CardGame\\")).toBe("D:\\Games\\CardGame");
  });

  it("normalizes POSIX and tilde paths", () => {
    expect(normalizeBrowsePath("")).toBe("~");
    expect(normalizeBrowsePath("~/")).toBe("~");
    expect(normalizeBrowsePath("~/dev/paseo/")).toBe("~/dev/paseo");
    expect(normalizeBrowsePath("/")).toBe("/");
    expect(normalizeBrowsePath("/home/dev//repo/")).toBe("/home/dev/repo");
  });
});

describe("resolveChildDirectoryPath & buildDirectoryBrowserEntries", () => {
  it("joins relative child paths returned by workspace directory suggestions and preserves absolute ones", () => {
    expect(resolveChildDirectoryPath("C:\\work", "paseo-go")).toBe("C:\\work\\paseo-go");
    expect(resolveChildDirectoryPath("C:\\", "Users")).toBe("C:\\Users");
    expect(resolveChildDirectoryPath("/home/dev", "app")).toBe("/home/dev/app");
    expect(resolveChildDirectoryPath("~", "Work")).toBe("~/Work");
    expect(resolveChildDirectoryPath("C:\\work", "C:\\work\\CardGame")).toBe("C:\\work\\CardGame");
  });

  it("filters out files, self entries, duplicates across Windows case, and sorts alphabetically", () => {
    const entries = buildDirectoryBrowserEntries("C:\\work", [
      { path: "README.md", kind: "file" },
      { path: ".", kind: "directory" },
      { path: "C:\\work", kind: "directory" },
      { path: "zeta", kind: "directory" },
      { path: "Alpha", kind: "directory" },
      { path: "c:\\work\\alpha", kind: "directory" },
      { path: "beta", kind: "directory" },
    ]);
    expect(entries).toEqual([
      { name: "Alpha", path: "C:\\work\\Alpha" },
      { name: "beta", path: "C:\\work\\beta" },
      { name: "zeta", path: "C:\\work\\zeta" },
    ]);
  });

  it("hides Windows $ metadata folders and System Volume Information at drive roots only", () => {
    const rootEntries = buildDirectoryBrowserEntries("C:\\", [
      { path: "$Recycle.Bin", kind: "directory" },
      { path: "$SysReset", kind: "directory" },
      { path: "System Volume Information", kind: "directory" },
      { path: "work", kind: "directory" },
      { path: "Users", kind: "directory" },
    ]);
    expect(rootEntries).toEqual([
      { name: "Users", path: "C:\\Users" },
      { name: "work", path: "C:\\work" },
    ]);

    // Inside a non-root folder, user folders starting with $ are not hidden.
    const nestedEntries = buildDirectoryBrowserEntries("C:\\work", [
      { path: "$special", kind: "directory" },
    ]);
    expect(nestedEntries).toEqual([{ name: "$special", path: "C:\\work\\$special" }]);
  });
});

describe("buildBreadcrumbs & browserParentDirectory", () => {
  it("builds Windows drive breadcrumbs and steps up cleanly to the drive root", () => {
    expect(buildBreadcrumbs("C:\\work\\paseo-go")).toEqual([
      { label: "C:\\", path: "C:\\" },
      { label: "work", path: "C:\\work" },
      { label: "paseo-go", path: "C:\\work\\paseo-go" },
    ]);
    expect(browserParentDirectory("C:\\work\\paseo-go", null)).toBe("C:\\work");
    expect(browserParentDirectory("C:\\work", null)).toBe("C:\\");
    expect(browserParentDirectory("C:\\", null)).toBeNull();
  });

  it("builds POSIX and tilde breadcrumbs and uses resolved homeDir to step up from ~", () => {
    expect(buildBreadcrumbs("/home/dev/app")).toEqual([
      { label: "/", path: "/" },
      { label: "home", path: "/home" },
      { label: "dev", path: "/home/dev" },
      { label: "app", path: "/home/dev/app" },
    ]);
    expect(browserParentDirectory("~", "C:\\Users\\K")).toBe("C:\\Users");
    expect(browserParentDirectory("~", null)).toBeNull();
  });
});

describe("buildQuickJumpRoots, recent labels, & helpers", () => {
  it("formats recent parent labels cleanly without ambiguous lone leaf names", () => {
    expect(formatRecentRootLabel("C:\\work", "C:\\Users\\K")).toBe("C:\\work");
    expect(formatRecentRootLabel("C:\\Users\\K\\AppData\\Local", "C:\\Users\\K")).toBe(
      "~\\AppData\\Local",
    );
    expect(formatRecentRootLabel("C:\\Users\\K\\AppData\\Local", null)).toBe("AppData\\Local");
    expect(formatRecentRootLabel("C:\\Users\\K\\Work\\Game\\temp", "C:\\Users\\K")).toBe(
      "~\\...\\Game\\temp",
    );
    expect(formatRecentRootLabel("/srv/apps/web", "/home/dev")).toBe("apps/web");
  });

  it("deduplicates Windows roots case-insensitively and adds drive roots + recent parents", () => {
    const isWindows = detectHostWindowsStyle("C:\\work", "C:\\Users\\K", [
      "C:\\work\\paseo-go",
      "c:\\work\\CardGame",
      "C:\\Users\\K\\AppData\\Local\\Temp",
      "G:\\Projects\\Demo",
    ]);
    expect(isWindows).toBe(true);
    const roots = buildQuickJumpRoots({
      currentDir: "C:\\work",
      homeDir: "C:\\Users\\K",
      recommendedPaths: [
        "C:\\work\\paseo-go",
        "c:\\work\\CardGame",
        "C:\\Users\\K\\AppData\\Local\\Temp",
        "G:\\Projects\\Demo",
      ],
      isWindows,
    });
    expect(roots.map((item) => ({ label: item.label, path: item.path }))).toEqual([
      { label: "Home", path: "C:\\Users\\K" },
      { label: "C:\\", path: "C:\\" },
      { label: "D:\\", path: "D:\\" },
      { label: "E:\\", path: "E:\\" },
      { label: "F:\\", path: "F:\\" },
      { label: "G:\\", path: "G:\\" },
      { label: "C:\\work", path: "C:\\work" },
      { label: "~\\AppData\\Local", path: "C:\\Users\\K\\AppData\\Local" },
      { label: "G:\\Projects", path: "G:\\Projects" },
    ]);
    expect(pathComparisonKey("C:\\work")).toBe(pathComparisonKey("c:\\work\\"));
  });

  it("detects path containment for undo navigation", () => {
    expect(isPathInsideOrEqual("C:\\work\\demo", "C:\\work\\demo")).toBe(true);
    expect(isPathInsideOrEqual("c:\\work\\demo\\sub", "C:\\work\\demo")).toBe(true);
    expect(isPathInsideOrEqual("C:\\work\\demo2", "C:\\work\\demo")).toBe(false);
    expect(isPathInsideOrEqual("/home/dev/demo/sub", "/home/dev/demo")).toBe(true);
    expect(isPathInsideOrEqual("/home/dev/demo2", "/home/dev/demo")).toBe(false);
  });

  it("detects direct paths vs plain folder filter terms", () => {
    expect(isDirectPathInput("D:\\Games")).toBe(true);
    expect(isDirectPathInput("/var/www")).toBe(true);
    expect(isDirectPathInput("~/dev")).toBe(true);
    expect(isDirectPathInput("paseo")).toBe(false);
    expect(
      filterDirectoryBrowserEntries(
        [
          { name: "CardDemo", path: "C:\\work\\CardDemo" },
          { name: "paseo-go", path: "C:\\work\\paseo-go" },
        ],
        "card",
      ),
    ).toEqual([{ name: "CardDemo", path: "C:\\work\\CardDemo" }]);
  });
});
