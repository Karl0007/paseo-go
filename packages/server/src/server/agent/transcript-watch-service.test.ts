import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import {
  appendFileSync,
  mkdirSync,
  renameSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import type { AgentPersistenceHandle, AgentProvider } from "./agent-sdk-types.js";
import {
  LOOKS_ACTIVE_MTIME_WINDOW_MS,
  type ProviderTranscriptInput,
} from "./provider-transcript.js";
import {
  TranscriptWatchService,
  type TranscriptAttachment,
  type TranscriptChange,
  type TranscriptWatchCandidate,
} from "./transcript-watch-service.js";

// B4-OWNERSHIP (batch-4 F8, R3): the transcript watcher against real files in a
// temp dir — the "user continued the session in their own terminal" scenarios from
// RESEARCH-provider-dual-write.md, observed the way the daemon observes them: bytes
// appended to the provider's own transcript.
//
// Time is driven, not slept: every test either awaits the change the service
// reports (the real signal) or runs with `maxWatchers: 0` so the only possible
// detector is a `sweep()` the test calls itself. The one exception is the watcher
// fast-path test, which exists precisely to prove the OS watcher fires; it awaits
// the callback rather than a duration.

// B6-REVIEW (RevB6 finding 1): the discovery memory set promises that a doomed
// transcript resolution is paid ONCE per queued candidate. From the outside that is
// invisible — `attach()` answers null either way — so resolution is spied on with a
// passthrough (the session.test.ts pattern): behaviour untouched, calls countable.
const resolveAttempts: string[] = [];

vi.mock("./provider-transcript.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./provider-transcript.js")>();
  return {
    ...actual,
    resolveProviderTranscriptPath: async (input: ProviderTranscriptInput) => {
      resolveAttempts.push(input.persistence?.nativeHandle ?? `${input.provider}:<none>`);
      return actual.resolveProviderTranscriptPath(input);
    },
  };
});

/** How many passes tried to locate this candidate's transcript. */
function resolutionAttemptsFor(candidate: TranscriptWatchCandidate): number {
  const handle = candidate.persistence?.nativeHandle;
  if (!handle) {
    return 0;
  }
  return resolveAttempts.filter((attempt) => attempt === handle).length;
}

const OMP_PROVIDER: AgentProvider = "omp";

function ompLine(role: "user" | "assistant", text: string, id: string): string {
  return `${JSON.stringify({
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-09-30T00:00:00.000Z",
    message: { role, content: [{ type: "text", text }] },
  })}\n`;
}

/** omp's session header row; `parentSession` is what `omp resume` writes. */
function ompHeader(id: string, cwd: string, parentSession?: string): string {
  return `${JSON.stringify({
    type: "session",
    id,
    cwd,
    timestamp: "2026-09-30T00:00:00.000Z",
    ...(parentSession ? { parentSession } : {}),
  })}\n`;
}

/** Resolves once `count` changes have arrived; never guesses a duration. */
class ChangeRecorder {
  readonly changes: TranscriptChange[] = [];
  private waiters: { count: number; resolve: () => void }[] = [];

  push = async (change: TranscriptChange): Promise<void> => {
    this.changes.push(change);
    for (const waiter of this.waiters.filter((entry) => entry.count <= this.changes.length)) {
      waiter.resolve();
    }
    this.waiters = this.waiters.filter((entry) => entry.count > this.changes.length);
  };

  waitFor(count: number): Promise<TranscriptChange[]> {
    if (this.changes.length >= count) {
      return Promise.resolve(this.changes);
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push({ count, resolve });
    return promise.then(() => this.changes);
  }
}

let work = "";
const services: TranscriptWatchService[] = [];

beforeEach(() => {
  work = createTempDirSync("transcript-watch-", { cleanup: "manual" });
});

afterEach(() => {
  for (const service of services.splice(0)) {
    service.stop();
  }
  removeTempDirSync(work);
});

interface Harness {
  file: string;
  /** The transcript's own directory: resume children are written next to it. */
  dir: string;
  recorder: ChangeRecorder;
  service: TranscriptWatchService;
  candidate: TranscriptWatchCandidate;
}

function createHarness(
  input: {
    provider?: AgentProvider;
    transcript?: string;
    baselineBytes?: number | null;
    maxWatchers?: number;
    candidates?: () => Promise<TranscriptWatchCandidate[]>;
    onAttached?: (agentId: string, attachment: TranscriptAttachment) => Promise<void>;
    /** B6-OWN-HEAL: discovery batch size; the tests pin the cap explicitly. */
    maxNewAttachmentsPerSweep?: number;
    /**
     * B8-WATCH (F28): resume-chain walk interval. Tests that exercise the migration
     * want it ungated (0); the one test pinning the COST of the walk overrides it
     * with the production default.
     */
    chainFollowIntervalMs?: number;
    /** B9-01: the candidate's last-writer fact; default false = discovery attach. */
    lastWriterSelf?: boolean;
    /** B9-02: the count the caller's projection carries into attach. */
    activeSubagents?: number;
    /** B9-04: a caller whose report handling throws, to pin the retry. */
    onChange?: (change: TranscriptChange) => Promise<void>;
    /** B9-15: stat budget for one child-tree scan. */
    maxSubagentTreeStats?: number;
  } = {},
): Harness {
  const file = join(work, "sessions", "--proj--", "2026-09-30_uuid.jsonl");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, input.transcript ?? ompLine("user", "from paseo", "p1"));

  const provider = input.provider ?? OMP_PROVIDER;
  const persistence: AgentPersistenceHandle = {
    provider,
    sessionId: "uuid",
    nativeHandle: file,
  };
  const candidate: TranscriptWatchCandidate = {
    agentId: "agent-1",
    provider,
    persistence,
    cwd: work,
    baselineBytes: input.baselineBytes ?? null,
    updatedAtMs: Date.now(),
    lastWriterSelf: input.lastWriterSelf ?? false,
    ...(input.activeSubagents !== undefined ? { activeSubagents: input.activeSubagents } : {}),
  };

  const recorder = new ChangeRecorder();
  const service = new TranscriptWatchService({
    logger: createTestLogger(),
    // Long enough that no interval can fire inside a test; sweeps are explicit.
    statPollIntervalMs: 60 * 60 * 1000,
    maxWatchers: input.maxWatchers ?? 8,
    maxNewAttachmentsPerSweep: input.maxNewAttachmentsPerSweep,
    // No inter-attach gap: these tests assert the batch, not the wall clock.
    attachThrottleMs: 0,
    chainFollowIntervalMs: input.chainFollowIntervalMs ?? 0,
    maxSubagentTreeStats: input.maxSubagentTreeStats,
    listCandidates: input.candidates ?? (async () => [candidate]),
    onChange: input.onChange ?? recorder.push,
    onAttached: input.onAttached,
  });
  services.push(service);
  return { file, dir: dirname(file), recorder, service, candidate };
}

describe("TranscriptWatchService.attach", () => {
  it("resolves the provider transcript and baselines without reporting history", async () => {
    const harness = createHarness();
    const attached = await harness.service.attach(harness.candidate);

    const ownBytes = Buffer.byteLength(ompLine("user", "from paseo", "p1"));
    expect(attached).toEqual({ transcriptPath: harness.file, baselineBytes: ownBytes });
    // The rows already in the file are paseo's own work — not evidence of a stranger.
    expect(harness.recorder.changes).toEqual([]);
    expect(harness.service.watchedAgentIds).toEqual(["agent-1"]);
  });

  it("never attaches a provider whose transcript it cannot locate", async () => {
    // Card rule: no transcript knowledge ⇒ the provider can never be `external`.
    const harness = createHarness({ provider: "opencode" });
    await expect(harness.service.attach(harness.candidate)).resolves.toBeNull();
    expect(harness.service.watchedAgentIds).toEqual([]);
  });

  it("resumes from the persisted cursor so growth during a restart is still visible", async () => {
    const first = ompLine("user", "one", "1");
    const harness = createHarness({ transcript: first, baselineBytes: Buffer.byteLength(first) });
    // The daemon died; meanwhile the user kept going in their terminal.
    appendFileSync(harness.file, ompLine("assistant", "two", "2"));

    const attached = await harness.service.attach(harness.candidate);
    expect(attached?.baselineBytes).toBe(
      Buffer.byteLength(first + ompLine("assistant", "two", "2")),
    );

    const [change] = await harness.recorder.waitFor(1);
    expect(change.items).toEqual([{ type: "assistant_message", text: "two", messageId: "2" }]);
    expect(change.agentId).toBe("agent-1");
  });
});

describe("external writes on a released session", () => {
  it("reports a continued conversation through the OS watcher", async () => {
    const harness = createHarness();
    await harness.service.attach(harness.candidate);

    // `omp -r` in another terminal: a user turn, then the assistant's reply.
    appendFileSync(harness.file, ompLine("user", "keep going", "u2"));
    appendFileSync(harness.file, ompLine("assistant", "done", "a2"));

    const changes = await harness.recorder.waitFor(1);
    const merged = changes.flatMap((change) => change.items);
    expect(merged).toContainEqual({ type: "user_message", text: "keep going", messageId: "u2" });
    expect(changes.at(-1)?.baselineBytes).toBe(
      Buffer.byteLength(
        ompLine("user", "from paseo", "p1") +
          ompLine("user", "keep going", "u2") +
          ompLine("assistant", "done", "a2"),
      ),
    );
  }, 10_000);

  it("waits for a torn line instead of parsing half a row", async () => {
    const harness = createHarness({ maxWatchers: 0 });
    await harness.service.attach(harness.candidate);
    const whole = ompLine("assistant", "whole", "a10");
    const torn = whole.slice(0, 40);

    appendFileSync(harness.file, torn);
    await harness.service.sweep();
    // Bytes moved, so the caller learns the session is foreign — but a half row is
    // never garbled into a message, and the cursor stays put.
    expect(harness.recorder.changes.flatMap((change) => change.items)).toEqual([]);
    expect(harness.recorder.changes.at(-1)?.baselineBytes).toBe(
      Buffer.byteLength(ompLine("user", "from paseo", "p1")),
    );

    appendFileSync(harness.file, whole.slice(40));
    await harness.service.sweep();
    const changes = await harness.recorder.waitFor(2);
    expect(changes.at(-1)?.items).toEqual([
      { type: "assistant_message", text: "whole", messageId: "a10" },
    ]);
    expect(changes.at(-1)?.baselineBytes).toBe(
      Buffer.byteLength(ompLine("user", "from paseo", "p1") + whole),
    );
  });

  it("catches what the watcher misses through the stat sweep", async () => {
    // maxWatchers: 0 leaves polling as the only detector — the guarantee on network
    // mounts and after a silently-dead Windows watcher.
    const harness = createHarness({ maxWatchers: 0 });
    await harness.service.attach(harness.candidate);

    appendFileSync(harness.file, ompLine("assistant", "via poll", "a3"));
    await harness.service.sweep();

    const [change] = await harness.recorder.waitFor(1);
    expect(change.items).toEqual([
      { type: "assistant_message", text: "via poll", messageId: "a3" },
    ]);
  });

  it("treats a rewritten (shrunk) transcript as foreign work", async () => {
    const harness = createHarness({
      maxWatchers: 0,
      transcript: `${ompLine("user", "one", "1")}${ompLine("assistant", "two", "2")}`,
    });
    await harness.service.attach(harness.candidate);

    // omp/pi self-repair their journal by truncating torn lines and re-appending.
    const rewritten = ompLine("user", "rewritten", "3");
    writeFileSync(harness.file, rewritten);
    await harness.service.sweep();

    const [change] = await harness.recorder.waitFor(1);
    expect(change.items).toEqual([{ type: "user_message", text: "rewritten", messageId: "3" }]);
    expect(change.baselineBytes).toBe(Buffer.byteLength(rewritten));
  });

  it("reports a change even when no row maps to a visible message", async () => {
    const harness = createHarness({ maxWatchers: 0 });
    await harness.service.attach(harness.candidate);

    appendFileSync(harness.file, `${JSON.stringify({ type: "title_change", id: "t" })}\n`);
    await harness.service.sweep();

    const [change] = await harness.recorder.waitFor(1);
    // Bytes moved, nothing to show: the caller still escalates ownership.
    expect(change.items).toEqual([]);
    expect(change.baselineBytes).toBeGreaterThan(0);
  });
});

describe("sweep lifecycle", () => {
  it("discovers agents the manager reports and drops the ones that leave", async () => {
    let candidates: TranscriptWatchCandidate[] = [];
    const harness = createHarness({ candidates: async () => candidates });
    harness.service.start();
    candidates = [harness.candidate];

    await harness.service.sweep();
    expect(harness.service.watchedAgentIds).toEqual(["agent-1"]);

    candidates = [];
    await harness.service.sweep();
    expect(harness.service.watchedAgentIds).toEqual([]);
  });

  it("reports nothing once detached — paseo took the session back", async () => {
    const harness = createHarness({ maxWatchers: 0, candidates: async () => [] });
    await harness.service.attach(harness.candidate);
    harness.service.detach("agent-1");

    appendFileSync(harness.file, ompLine("user", "mine now", "u4"));
    await harness.service.sweep();
    expect(harness.recorder.changes).toEqual([]);
    expect(harness.service.watchedAgentIds).toEqual([]);
  });

  it("stops after shutdown so no write lands past the snapshot flush", async () => {
    const harness = createHarness({ maxWatchers: 0 });
    await harness.service.attach(harness.candidate);
    harness.service.stop();

    expect(harness.service.isStopped).toBe(true);
    appendFileSync(harness.file, ompLine("user", "too late", "u5"));
    await harness.service.sweep();
    expect(harness.recorder.changes).toEqual([]);
    await expect(
      harness.service.attach({ ...harness.candidate, agentId: "agent-2" }),
    ).resolves.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// B6-OWN-HEAL (batch-6 F19/D22): the startup discovery batch. A daemon restart
// leaves every stored agent unobserved, and the pill used to sit on 「未知」 until
// the first interval tick (60s) — or forever, for agents nobody ever opened. The
// batch is what makes the list answer by itself: immediate, capped, throttled,
// and never fatal (B5-REVIEW S2: a read failure may not cost anything else).
// ---------------------------------------------------------------------------

describe("startup discovery batch (B6-OWN-HEAL)", () => {
  /** A stored agent with its own transcript on disk, at the given activity time. */
  function storedAgent(
    agentId: string,
    updatedAtMs: number,
    provider: AgentProvider = OMP_PROVIDER,
  ): TranscriptWatchCandidate {
    const file = join(work, "sessions", `${agentId}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, ompLine("user", `born in ${agentId}`, agentId));
    return {
      agentId,
      provider,
      persistence: { provider, sessionId: agentId, nativeHandle: file },
      cwd: work,
      baselineBytes: null,
      updatedAtMs,
      lastWriterSelf: false,
    };
  }

  it("discovers the stored agents at start(), not one stat interval later", async () => {
    // The harness interval is an hour, so anything observed here came from `start()`.
    const handed: string[] = [];
    const { promise, resolve } = Promise.withResolvers<void>();
    const harness = createHarness({
      onAttached: async (agentId) => {
        handed.push(agentId);
        resolve();
      },
    });
    harness.service.start();
    await promise;
    expect(handed).toEqual(["agent-1"]);
  });

  it("attaches this pass's cap newest-first and finishes the rest on the next pass", async () => {
    const older = storedAgent("agent-old", Date.now() - 60_000);
    const middle = storedAgent("agent-mid", Date.now() - 30_000);
    const newest = storedAgent("agent-new", Date.now());
    const harness = createHarness({
      candidates: async () => [older, middle, newest],
      maxNewAttachmentsPerSweep: 2,
    });

    await harness.service.sweep();
    // The rows the user is looking at heal first; the batch stays bounded.
    expect(harness.service.watchedAgentIds).toEqual(["agent-new", "agent-mid"]);

    await harness.service.sweep();
    expect(harness.service.watchedAgentIds).toEqual(["agent-new", "agent-mid", "agent-old"]);
  });

  it("skips a candidate whose transcript it cannot locate and still watches the rest", async () => {
    const blind = storedAgent("agent-blind", Date.now(), "opencode");
    const observable = storedAgent("agent-seen", Date.now() - 1_000);
    const harness = createHarness({ candidates: async () => [blind, observable] });

    await harness.service.sweep();
    expect(harness.service.watchedAgentIds).toEqual(["agent-seen"]);
  });

  it("does not let unresolvable candidates starve the sessions behind them", async () => {
    // RevB6 finding 1: the cap counted *attempts*, so a wall of candidates whose
    // transcript cannot be resolved (opencode has no transcript file by design, a
    // deleted claude worktree, a stale omp handle) retook the newest-N window on
    // every pass and the observable rows behind them were never watched — the
    // live-writer axis stayed dead for exactly the sessions this batch heals.
    const blind = Array.from({ length: 5 }, (_, index) =>
      storedAgent(`agent-blind-${index}`, Date.now() - index, "opencode"),
    );
    const observable = [
      storedAgent("agent-seen-A", Date.now() - 1_000),
      storedAgent("agent-seen-B", Date.now() - 2_000),
    ];
    const harness = createHarness({
      candidates: async () => [...blind, ...observable],
      maxNewAttachmentsPerSweep: 2,
    });

    for (let pass = 0; pass < 4; pass += 1) {
      await harness.service.sweep();
    }
    expect(harness.service.watchedAgentIds).toEqual(["agent-seen-A", "agent-seen-B"]);
  });

  it("pays a doomed transcript resolution once instead of every pass", async () => {
    const blind = storedAgent("agent-blind-once", Date.now(), "opencode");
    const harness = createHarness({ candidates: async () => [blind] });

    await harness.service.sweep();
    expect(resolutionAttemptsFor(blind)).toBe(1);

    // Pre-fix every pass re-resolved the same doomed batch — ~775ms of attach
    // throttle per minute, forever, for candidates that can never resolve.
    await harness.service.sweep();
    await harness.service.sweep();
    expect(resolutionAttemptsFor(blind)).toBe(1);
  });

  it("bounds one pass's scan even when nothing resolves", async () => {
    const blind = Array.from({ length: 10 }, (_, index) =>
      storedAgent(`agent-blind-cap-${index}`, Date.now() - index, "opencode"),
    );
    const harness = createHarness({
      candidates: async () => blind,
      maxNewAttachmentsPerSweep: 2,
    });

    // Success budget 2 ⇒ attempt budget 4 (2×): a pass may not walk the whole store
    // hunting for winners, yet it still advances, because every doomed row is tried
    // exactly once ever. Three passes cover ten.
    const before = resolveAttempts.length;
    await harness.service.sweep();
    expect(resolveAttempts.length - before).toBe(4);

    for (let pass = 0; pass < 3; pass += 1) {
      await harness.service.sweep();
    }
    expect(resolveAttempts.length - before).toBe(10);
  });

  it("forgets a candidate that left the queue — its transcript may exist by now", async () => {
    let listed = true;
    const blind = storedAgent("agent-blind-return", Date.now(), "opencode");
    const harness = createHarness({ candidates: async () => (listed ? [blind] : []) });

    await harness.service.sweep();
    expect(resolutionAttemptsFor(blind)).toBe(1);

    // Out of the store (or out of the retention window) ⇒ the negative answer is
    // dropped, so a session resumed later gets a fresh discovery attempt.
    listed = false;
    await harness.service.sweep();
    listed = true;
    await harness.service.sweep();
    expect(resolutionAttemptsFor(blind)).toBe(2);
  });

  it("forgets a candidate on detach", async () => {
    const blind = storedAgent("agent-blind-detach", Date.now(), "opencode");
    const harness = createHarness({ candidates: async () => [blind] });

    await harness.service.sweep();
    expect(resolutionAttemptsFor(blind)).toBe(1);

    // Detaching forgets the negative answer — the path may exist by the next pass.
    harness.service.detach("agent-blind-detach");
    await harness.service.sweep();
    expect(resolutionAttemptsFor(blind)).toBe(2);

    // ...and the fresh answer is remembered again, not retried every pass.
    await harness.service.sweep();
    expect(resolutionAttemptsFor(blind)).toBe(2);
  });

  it("survives one candidate's failed handoff instead of aborting the batch", async () => {
    const failing = storedAgent("agent-a", Date.now());
    const healthy = storedAgent("agent-b", Date.now() - 1_000);
    const harness = createHarness({
      candidates: async () => [failing, healthy],
      onAttached: async (agentId) => {
        if (agentId === "agent-a") {
          throw new Error("storage write failed");
        }
      },
    });

    // Pre-fix the throw escaped the loop and the whole sweep — including every
    // later candidate and every stat check — was skipped for that tick.
    await expect(harness.service.sweep()).resolves.toBeUndefined();
    expect(harness.service.watchedAgentIds).toEqual(["agent-a", "agent-b"]);
    expect(harness.recorder.changes).toEqual([]);
  });
});

describe("discovery attach baseline handoff (R4-03)", () => {
  it("hands the sweep's freshly established baseline to the caller for persistence", async () => {
    const first = ompLine("user", "one", "1");
    const handed: { agentId: string; baselineBytes: number | null }[] = [];
    const harness = createHarness({
      transcript: first,
      onAttached: async (agentId, attachment) => {
        handed.push({ agentId, baselineBytes: attachment.baselineBytes });
      },
    });
    // Discovery attach with no persisted cursor: the baseline it establishes
    // must reach the caller — dropped on the floor, every restart would
    // re-baseline over the bytes written while the daemon was down.
    await harness.service.sweep();
    expect(handed).toEqual([{ agentId: "agent-1", baselineBytes: Buffer.byteLength(first) }]);

    // Already-tracked entries do not re-hand on every sweep.
    handed.length = 0;
    await harness.service.sweep();
    expect(handed).toEqual([]);
  });

  it("does not fire for a direct attach — the release path persists what it learned", async () => {
    const handed: string[] = [];
    const harness = createHarness({
      onAttached: async (agentId) => {
        handed.push(agentId);
      },
    });
    await harness.service.attach(harness.candidate);
    expect(handed).toEqual([]);
  });
});

describe("watcher slot fairness (R4-22)", () => {
  it("gives the slot to a fresh release and keeps the demoted entry on the sweep", async () => {
    const harness = createHarness({ maxWatchers: 1 });
    const fileB = join(work, "sessions", "b.jsonl");
    writeFileSync(fileB, ompLine("user", "second session", "s0"));
    await harness.service.attach(harness.candidate);
    expect(harness.service.fastPathAgentIds).toEqual(["agent-1"]);

    await harness.service.attach({
      ...harness.candidate,
      agentId: "agent-2",
      persistence: { provider: OMP_PROVIDER, sessionId: "b", nativeHandle: fileB },
    });
    // Insertion order used to mean the NEWEST release starves on the 60s slow
    // path forever once the cap is full. LRU: the newcomer (most recent
    // activity by definition) takes the slot; the older holder steps down to
    // the stat sweep with its entry and cursor intact.
    expect(harness.service.fastPathAgentIds).toEqual(["agent-2"]);
    expect(harness.service.watchedAgentIds).toEqual(["agent-1", "agent-2"]);

    appendFileSync(harness.file, ompLine("assistant", "still detected", "s2"));
    await harness.service.sweep();
    const [change] = await harness.recorder.waitFor(1);
    expect(change.agentId).toBe("agent-1");
    expect(change.items).toEqual([
      { type: "assistant_message", text: "still detected", messageId: "s2" },
    ]);
  });
});

describe("tail read bound (R4-23)", () => {
  it("digests a burst beyond the cap across checks instead of one unbounded read", async () => {
    const base = ompLine("user", "from paseo", "p1");
    const harness = createHarness({
      maxWatchers: 0,
      baselineBytes: Buffer.byteLength(base),
    });
    const line = (index: number) =>
      ompLine("user", `burst ${index} ${"x".repeat(2048)}`, `b${index}`);
    const count = 2_200; // ≈ 4.7 MB appended at once — past the 4 MiB cap
    const burst = Array.from({ length: count }, (_, index) => line(index)).join("");
    expect(Buffer.byteLength(burst)).toBeGreaterThan(4 * 1024 * 1024);
    const baseBytes = Buffer.byteLength(base);
    appendFileSync(harness.file, burst);

    await harness.service.sweep();
    // Pre-fix the whole 4.7 MB burst came back as ONE change with ONE buffer
    // read. Now every reported cursor step stays under the cap...
    let previous = baseBytes;
    for (const change of harness.recorder.changes) {
      expect(change.baselineBytes - previous).toBeLessThanOrEqual(4 * 1024 * 1024);
      previous = change.baselineBytes;
    }
    expect(harness.recorder.changes[0].items.length).toBeLessThan(count);
    // ...and the digest across checks loses nothing.
    const total = harness.recorder.changes.reduce((sum, change) => sum + change.items.length, 0);
    expect(total).toBe(count);
    await harness.service.sweep();
    expect(harness.recorder.changes.reduce((sum, change) => sum + change.items.length, 0)).toBe(
      count,
    );
  }, 20_000);
});

// ---------------------------------------------------------------------------
// B8-WATCH (batch-8 F28): the watcher follows the resume chain FORWARD.
// `omp resume` never appends to the transcript it resumes from — it forks the
// conversation into a newer file in the same directory whose header names the old
// one. Tailing the file the persistence handle points at is what left a session the
// user was actively continuing looking dead: no 「外部」, no preview movement.
// ---------------------------------------------------------------------------

/** A resume child, written where omp writes it: next to its parent. */
function resumeChild(harness: Harness, name: string, parent: string, rows: string): string {
  const file = join(harness.dir, name);
  writeFileSync(file, `${ompHeader(name, work, parent)}${rows}`);
  return file;
}

const PARENT = `${ompHeader("2026-09-30_uuid.jsonl", work)}${ompLine("user", "from paseo", "p1")}`;

describe("resume chain migration (B8-WATCH, F28)", () => {
  it("follows an external resume into the child transcript and reports its rows", async () => {
    const harness = createHarness({ maxWatchers: 0, transcript: PARENT });
    await harness.service.attach(harness.candidate);
    expect(harness.recorder.changes).toEqual([]);

    const rows = `${ompLine("user", "continued", "u2")}${ompLine("assistant", "still going", "a2")}`;
    const child = resumeChild(harness, "2026-10-01_child.jsonl", harness.file, rows);

    await harness.service.sweep();

    const [change] = await harness.recorder.waitFor(1);
    expect(change.transcriptPath).toBe(child);
    expect(change.items).toEqual([
      { type: "user_message", text: "continued", messageId: "u2" },
      { type: "assistant_message", text: "still going", messageId: "a2" },
    ]);
    // The resumed file is foreign work end to end: paseo wrote nothing to it, so
    // the cursor is the parent's size plus the child's, not a fresh baseline.
    expect(change.baselineBytes).toBe(Buffer.byteLength(PARENT) + statSync(child).size);
  });

  it("keeps one cumulative baseline across the migration instead of re-baselining", async () => {
    const harness = createHarness({ maxWatchers: 0, transcript: PARENT });
    await harness.service.attach(harness.candidate);
    const child = resumeChild(
      harness,
      "2026-10-01_child.jsonl",
      harness.file,
      ompLine("user", "continued", "u2"),
    );
    await harness.service.sweep();
    const [migrated] = await harness.recorder.waitFor(1);

    // The terminal keeps writing after the migration.
    const next = ompLine("assistant", "and again", "a3");
    appendFileSync(child, next);
    await harness.service.sweep();

    const [change] = harness.recorder.changes.slice(1);
    // Continuity, both directions: the parent's bytes are not replayed, and the
    // child's already-reported rows are not swallowed by a reset baseline — the
    // cursor moved by exactly the new row.
    expect(change.items).toEqual([
      { type: "assistant_message", text: "and again", messageId: "a3" },
    ]);
    expect(change.baselineBytes - migrated.baselineBytes).toBe(Buffer.byteLength(next));
  });

  it("moves the OS watcher onto the child so later rows arrive without a sweep", async () => {
    const harness = createHarness({ transcript: PARENT });
    await harness.service.attach(harness.candidate);
    const child = resumeChild(
      harness,
      "2026-10-01_child.jsonl",
      harness.file,
      ompLine("user", "continued", "u2"),
    );
    await harness.service.sweep();
    await harness.recorder.waitFor(1);

    appendFileSync(child, ompLine("assistant", "fast path", "a8"));

    const changes = await harness.recorder.waitFor(2);
    expect(changes.at(-1)?.transcriptPath).toBe(child);
    expect(changes.at(-1)?.items).toEqual([
      { type: "assistant_message", text: "fast path", messageId: "a8" },
    ]);
  }, 10_000);

  it("tails the chain leaf after a daemon restart without replaying it", async () => {
    const harness = createHarness({ maxWatchers: 0, transcript: PARENT });
    const child = resumeChild(
      harness,
      "2026-10-01_child.jsonl",
      harness.file,
      ompLine("user", "continued", "u2"),
    );

    // What the previous daemon life persisted is a CUMULATIVE chain count, and the
    // handle still names the parent: the restart must land on the leaf and treat
    // everything up to it as already digested.
    const attached = await harness.service.attach({
      ...harness.candidate,
      baselineBytes: Buffer.byteLength(PARENT) + statSync(child).size,
    });
    expect(attached?.transcriptPath).toBe(child);
    expect(attached?.baselineBytes).toBe(Buffer.byteLength(PARENT) + statSync(child).size);
    expect(harness.recorder.changes).toEqual([]);

    appendFileSync(child, ompLine("assistant", "after restart", "a4"));
    await harness.service.sweep();
    const [change] = await harness.recorder.waitFor(1);
    expect(change.items).toEqual([
      { type: "assistant_message", text: "after restart", messageId: "a4" },
    ]);
  });

  it("does not swallow a resume that landed while no daemon was watching", async () => {
    const harness = createHarness({
      maxWatchers: 0,
      transcript: PARENT,
      // The cursor the pre-restart life left behind, for the PARENT file.
      baselineBytes: Buffer.byteLength(PARENT),
    });
    const child = resumeChild(
      harness,
      "2026-10-01_child.jsonl",
      harness.file,
      ompLine("user", "wrote while down", "u5"),
    );

    const attached = await harness.service.attach(harness.candidate);
    expect(attached?.transcriptPath).toBe(child);
    const [change] = await harness.recorder.waitFor(1);
    expect(change.items).toEqual([
      { type: "user_message", text: "wrote while down", messageId: "u5" },
    ]);
  });

  it("leaves the observation alone when nothing resumes from it", async () => {
    const harness = createHarness({ maxWatchers: 0, transcript: PARENT });
    await harness.service.attach(harness.candidate);
    // Same directory, no `parentSession`: a different conversation, not a fork.
    writeFileSync(
      join(harness.dir, "2026-10-01_sibling.jsonl"),
      `${ompHeader("2026-10-01_sibling.jsonl", work)}${ompLine("user", "different session", "d1")}`,
    );

    await harness.service.sweep();
    expect(harness.recorder.changes).toEqual([]);

    appendFileSync(harness.file, ompLine("assistant", "still mine", "a6"));
    await harness.service.sweep();
    const [change] = await harness.recorder.waitFor(1);
    expect(change.transcriptPath).toBe(harness.file);
    expect(change.items).toEqual([
      { type: "assistant_message", text: "still mine", messageId: "a6" },
    ]);
  });

  it("gates the chain walk instead of scanning the directory every check", async () => {
    // The walk costs a readdir plus bounded header reads, so it is earned, not
    // paid per tick: even for an entry whose writer just went quiet, the chase
    // cadence keeps two walks apart, and nothing about the observation breaks.
    const harness = createHarness({
      maxWatchers: 0,
      transcript: PARENT,
      chainFollowIntervalMs: 5 * 60_000,
    });
    await harness.service.attach(harness.candidate);
    appendFileSync(harness.file, ompLine("user", "external turn", "u7"));
    await harness.service.sweep();
    await harness.recorder.waitFor(1);

    resumeChild(
      harness,
      "2026-10-01_child.jsonl",
      harness.file,
      ompLine("assistant", "elsewhere", "a7"),
    );
    await harness.service.sweep();
    await harness.service.sweep();

    expect(harness.recorder.changes).toHaveLength(1);
    expect(harness.recorder.changes[0].transcriptPath).toBe(harness.file);
  });

  it("keeps chasing a fork after an empty walk instead of waiting out the interval", async () => {
    // The cadence bug this pins: a walk that finds no child must not spend the
    // whole re-check interval. `omp resume` lands seconds-to-minutes after the
    // parent goes quiet, so an entry that was written inside the freshness window
    // keeps re-walking at the chase cadence — otherwise the F28 case is followed up
    // to five minutes late, which is indistinguishable from not followed at all.
    vi.useFakeTimers();
    try {
      const harness = createHarness({
        maxWatchers: 0,
        transcript: PARENT,
        chainFollowIntervalMs: 5 * 60_000,
      });
      await harness.service.attach(harness.candidate);
      appendFileSync(harness.file, ompLine("user", "external turn", "u8"));
      await harness.service.sweep();
      expect(harness.recorder.changes).toHaveLength(1);

      vi.advanceTimersByTime(31_000);
      await harness.service.sweep();
      expect(harness.recorder.changes).toHaveLength(1);

      resumeChild(
        harness,
        "2026-10-01_child.jsonl",
        harness.file,
        ompLine("assistant", "late fork", "a9"),
      );
      vi.advanceTimersByTime(31_000);
      await harness.service.sweep();

      expect(harness.recorder.changes).toHaveLength(2);
      expect(harness.recorder.changes[1].items).toEqual([
        { type: "assistant_message", text: "late fork", messageId: "a9" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// B9-WATCH3 (F28-KI1 follow-up): the chase must survive a FLOODED transcript
// directory. The production shape: the user resumes the session, then dozens of
// subagent / new-session transcripts land next to it, all NEWER than the resumed
// child. With the 24-header window the child sat outside every chase tick and the
// observation stayed on the corpse. Fix: the window is 200 with stop-on-hit, and
// the entry's tailed path doubles as the chain-tail memory — once a hit lands,
// the next chase considers only siblings newer than the remembered tail, so the
// flood growing further cannot drop the chain.
// ---------------------------------------------------------------------------

describe("resume chain chase in a flooded directory (B9-WATCH3)", () => {
  /** An unrelated session in the same directory: pure window pressure. */
  function floodTranscript(harness: Harness, index: number, mtimeMs: number): string {
    const name = `2026-10-01_flood-${String(index).padStart(3, "0")}.jsonl`;
    const file = join(harness.dir, name);
    writeFileSync(
      file,
      `${ompHeader(name, work)}${ompLine("user", "different session", `f${index}`)}`,
    );
    utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
    return file;
  }

  it("follows the real child through 30 newer unrelated transcripts, then keeps following the chain", async () => {
    const harness = createHarness({ maxWatchers: 0, transcript: PARENT });
    await harness.service.attach(harness.candidate);

    // Deterministic mtime order: parent < child < flood #1 < grandchild < flood #2.
    const base = Date.now() - 60 * 60_000;
    utimesSync(harness.file, new Date(base), new Date(base));
    const child = resumeChild(
      harness,
      "2026-10-01_child.jsonl",
      harness.file,
      ompLine("user", "continued", "u11"),
    );
    utimesSync(child, new Date(base + 60_000), new Date(base + 60_000));
    for (let index = 0; index < 30; index += 1) {
      floodTranscript(harness, index, base + 120_000 + index * 1_000);
    }

    await harness.service.sweep();
    const [migration] = await harness.recorder.waitFor(1);
    expect(migration.transcriptPath).toBe(child);
    expect(migration.items).toEqual([
      { type: "user_message", text: "continued", messageId: "u11" },
    ]);

    // The entry now remembers `child` as the chain tail. The flood keeps growing
    // and a grandchild resumes from the child — the chase follows to the
    // grandchild instead of dropping off the chain.
    const grand = resumeChild(
      harness,
      "2026-10-01_grand.jsonl",
      child,
      ompLine("assistant", "third link", "a11"),
    );
    utimesSync(grand, new Date(base + 30 * 60_000), new Date(base + 30 * 60_000));
    for (let index = 30; index < 60; index += 1) {
      floodTranscript(harness, index, base + 40 * 60_000 + index * 1_000);
    }

    await harness.service.sweep();
    const changes = await harness.recorder.waitFor(2);
    expect(changes.at(-1)?.transcriptPath).toBe(grand);
    expect(changes.at(-1)?.items).toEqual([
      { type: "assistant_message", text: "third link", messageId: "a11" },
    ]);
  });
});

// ---------------------------------------------------------------------------
// B9-SUBACT (F31 ruling B+): tree observation. omp spawns its subagents'
// transcripts into a DIRECTORY named after the parent session
// (`<parentStem>/<AgentName>.jsonl`) — bytes the chain cursor can never see. The
// entry stats that tree on the chase cadence: a child appearing is foreign work
// running under the session (contagion: `activeSubagents` + an alive signal with
// the cursor frozen), the window passing must decay the count back to 0, and
// NOTHING outside the child directory may move it — not the parent's own rows,
// not the flooded neighbours B9-WATCH2 measured in production.
// ---------------------------------------------------------------------------

describe("subagent tree observation (B9-SUBACT)", () => {
  /** Where omp writes this session's children: `<parentStem>/`. */
  function childDirOf(harness: Harness): string {
    return harness.file.slice(0, -".jsonl".length);
  }

  function childTranscript(harness: Harness, name: string, mtimeMs?: number): string {
    mkdirSync(childDirOf(harness), { recursive: true });
    const file = join(childDirOf(harness), name);
    writeFileSync(file, ompLine("assistant", `${name} work`, name));
    if (mtimeMs !== undefined) {
      utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
    }
    return file;
  }

  it("reports fresh children as a live tree without moving the cursor", async () => {
    const harness = createHarness({ maxWatchers: 0 });
    const attached = await harness.service.attach(harness.candidate);
    // A session that never spawned: the attach-time scan sees no directory and
    // says nothing (undefined → 0 is not an observable move).
    expect(harness.recorder.changes).toEqual([]);

    childTranscript(harness, "Explore.jsonl");
    childTranscript(harness, "Worker.jsonl");
    await harness.service.sweep();

    const [change] = await harness.recorder.waitFor(1);
    expect(change.agentId).toBe("agent-1");
    // Children are not the parent's rows: the report carries no items and the
    // byte cursor stays exactly where attach baselined it.
    expect(change.items).toEqual([]);
    expect(change.baselineBytes).toBe(attached?.baselineBytes);
    expect(change.activeSubagents).toBe(2);
    // Contagion (card §2): daemon not writing, subtree growing = external, running.
    expect(change.externalLooksActive).toBe(true);
  });

  it("decays the count to 0 once the window passes, exactly once", async () => {
    const harness = createHarness({ maxWatchers: 0 });
    await harness.service.attach(harness.candidate);
    const child = childTranscript(harness, "Explore.jsonl");
    await harness.service.sweep();
    await harness.recorder.waitFor(1);

    // The subagent finished; the parent transcript is equally old, so the
    // decayed report's probe (freshness on POSIX, the handle answer on Windows)
    // settles to idle on every platform.
    const stale = Date.now() - LOOKS_ACTIVE_MTIME_WINDOW_MS - 60_000;
    utimesSync(child, new Date(stale), new Date(stale));
    utimesSync(harness.file, new Date(stale), new Date(stale));
    await harness.service.sweep();

    const decay = harness.recorder.changes.at(-1);
    expect(decay?.activeSubagents).toBe(0);
    expect(decay?.externalLooksActive).toBe(false);
    expect(decay?.items).toEqual([]);

    // A quiet tree stays quiet: the decay is one report, not a per-sweep loop.
    const settled = harness.recorder.changes.length;
    await harness.service.sweep();
    await harness.service.sweep();
    expect(harness.recorder.changes).toHaveLength(settled);
  });

  it("counts only the child directory — never the parent's rows or its neighbours", async () => {
    const harness = createHarness({ maxWatchers: 0 });
    await harness.service.attach(harness.candidate);

    // The production flood shape: fresh transcripts NEXT TO the parent are other
    // sessions, not this one's subagents; and the parent growing on its own is
    // the ordinary F28 observation, which must carry the (zero) tree count
    // instead of producing a second, subagent-only change.
    writeFileSync(join(harness.dir, "neighbour.jsonl"), ompLine("user", "other session", "n1"));
    appendFileSync(harness.file, ompLine("assistant", "parent grew", "a5"));
    await harness.service.sweep();

    await harness.recorder.waitFor(1);
    expect(harness.recorder.changes).toHaveLength(1);
    const [observation] = harness.recorder.changes;
    expect(observation.items).toEqual([
      { type: "assistant_message", text: "parent grew", messageId: "a5" },
    ]);
    expect(observation.activeSubagents).toBe(0);

    // The real child moves the count — and only it does.
    childTranscript(harness, "Explore.jsonl");
    await harness.service.sweep();
    const changes = await harness.recorder.waitFor(2);
    expect(changes.at(-1)?.activeSubagents).toBe(1);
    expect(changes.at(-1)?.items).toEqual([]);
  });

  it("keeps the axis absent for a provider without the child layout", async () => {
    // pi shares omp's transcript resolution but spawns nothing: the same
    // on-disk shape must not read as a tree.
    const harness = createHarness({ maxWatchers: 0, provider: "pi" });
    await harness.service.attach(harness.candidate);
    const dir = harness.file.slice(0, -".jsonl".length);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Explore.jsonl"), ompLine("assistant", "not a pi child", "c1"));
    await harness.service.sweep();

    expect(harness.recorder.changes).toEqual([]);
    expect(harness.service.subagentLiveState(join(dir, "Explore.jsonl"))).toBeNull();
  });

  it("answers the import overlay for scanned children of observed agents only", async () => {
    const harness = createHarness({ maxWatchers: 0 });
    await harness.service.attach(harness.candidate);
    const live = childTranscript(harness, "Explore.jsonl");
    const quiet = childTranscript(
      harness,
      "Old.jsonl",
      Date.now() - LOOKS_ACTIVE_MTIME_WINDOW_MS - 60_000,
    );
    await harness.service.sweep();

    expect(harness.service.subagentLiveState(live)).toBe(true);
    expect(harness.service.subagentLiveState(quiet)).toBe(false);
    // Outside any observed child directory: no live answer, the scan's mtime
    // estimate stands (card §5's unobserved posture).
    expect(harness.service.subagentLiveState(join(harness.dir, "neighbour.jsonl"))).toBeNull();
    // Landed after the last scan: the scan has not seen it, so it cannot answer.
    const late = childTranscript(harness, "Late.jsonl");
    expect(harness.service.subagentLiveState(late)).toBeNull();
  });

  it("follows the tree onto the resume child's directory when the chain migrates", async () => {
    // The F28 migration moves the OBSERVATION unit — and omp spawns the resumed
    // session's children under the NEW id. Children of the old leaf are history;
    // the change emitted for the migration must carry the new tree's count.
    const harness = createHarness({ maxWatchers: 0, transcript: PARENT });
    await harness.service.attach(harness.candidate);
    const oldDir = harness.file.slice(0, -".jsonl".length);
    // 2 children under the OLD id, 1 under the new — the migration's count can
    // only be 1 if the tree was re-observed on the new leaf, not carried over.
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(oldDir, "Explore.jsonl"), ompLine("assistant", "old child", "o1"));
    writeFileSync(join(oldDir, "Extra.jsonl"), ompLine("assistant", "old child 2", "o2"));

    const child = resumeChild(
      harness,
      "2026-10-01_child.jsonl",
      harness.file,
      ompLine("user", "continued", "u12"),
    );
    const newDir = child.slice(0, -".jsonl".length);
    mkdirSync(newDir, { recursive: true });
    writeFileSync(join(newDir, "Worker.jsonl"), ompLine("assistant", "new child", "w1"));
    await harness.service.sweep();

    const [migration] = await harness.recorder.waitFor(1);
    expect(migration.transcriptPath).toBe(child);
    // The new leaf holds exactly one child — the old tree's two are not carried
    // across, and the new tree's is counted from the migration itself.
    expect(migration.activeSubagents).toBe(1);
    expect(harness.service.subagentLiveState(join(newDir, "Worker.jsonl"))).toBe(true);
    expect(harness.service.subagentLiveState(join(oldDir, "Explore.jsonl"))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// B9-REVIEW-G1 (batch-9 review, cards 01/02/04/15): the tree channel's attach
// baseline, the cross-entry count seed, the pending-report debt, and the nested
// level. The card shapes: a daemon that ran its own subagents must NOT be told
// it hosts a stranger (01); a caller that said 3 must hear 3 → 0 (02); a move
// observed under a failed leaf stat must still be delivered exactly once (04);
// and `<parentStem>/<Child>/Grand.jsonl` must count, to a depth and stat budget
// (15).
// ---------------------------------------------------------------------------

describe("subagent tree attach baseline, seed and pending reports (B9-01/02/04)", () => {
  /** Where omp writes this session's children: `<parentStem>/`. */
  function childDirOf(harness: Harness): string {
    return harness.file.slice(0, -".jsonl".length);
  }

  function childTranscript(harness: Harness, name: string, mtimeMs?: number): string {
    mkdirSync(childDirOf(harness), { recursive: true });
    const file = join(childDirOf(harness), name);
    writeFileSync(file, ompLine("assistant", `${name} work`, name));
    if (mtimeMs !== undefined) {
      utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
    }
    return file;
  }

  it("seeds a self-written session's fresh tree silently; only post-floor moves report (B9-01)", async () => {
    const harness = createHarness({ maxWatchers: 0, lastWriterSelf: true });
    // The turn this daemon just ran spawned this child: fresh at attach, the
    // exact false-positive trigger of the card. The 2s-past mtime keeps it
    // unambiguously under the attach floor whatever the clock granularity.
    const own = childTranscript(harness, "Explore.jsonl", Date.now() - 2_000);
    await harness.service.attach(harness.candidate);
    expect(harness.recorder.changes).toEqual([]);
    await harness.service.sweep();
    expect(harness.recorder.changes).toEqual([]);

    // Its decay is equally silent: it was never in the count.
    const stale = Date.now() - LOOKS_ACTIVE_MTIME_WINDOW_MS - 60_000;
    utimesSync(own, new Date(stale), new Date(stale));
    await harness.service.sweep();
    expect(harness.recorder.changes).toEqual([]);

    // A stranger spawning AFTER the floor is foreign evidence. The utimes puts
    // the write past the attach moment without sleeping on the wall clock.
    const foreign = childTranscript(harness, "Worker.jsonl");
    const past = new Date(Date.now() + 10_000);
    utimesSync(foreign, past, past);
    await harness.service.sweep();
    const [change] = await harness.recorder.waitFor(1);
    expect(change.items).toEqual([]);
    expect(change.activeSubagents).toBe(1);
    expect(change.externalLooksActive).toBe(true);
  });

  it("keeps a discovery attach's live-evidence posture for the same fresh tree (B9-01)", async () => {
    // The restart case the card says must NOT regress: nobody this daemon knows
    // wrote the transcript, so an active tree is somebody else running.
    const harness = createHarness({ maxWatchers: 0 });
    childTranscript(harness, "Explore.jsonl");
    await harness.service.attach(harness.candidate);
    const [change] = await harness.recorder.waitFor(1);
    expect(change.activeSubagents).toBe(1);
    expect(change.externalLooksActive).toBe(true);
  });

  it("seeds the caller's count so a decayed tree speaks 3 → 0 at attach (B9-02)", async () => {
    const harness = createHarness({ maxWatchers: 0, activeSubagents: 3 });
    const stale = Date.now() - LOOKS_ACTIVE_MTIME_WINDOW_MS - 60_000;
    for (const name of ["A.jsonl", "B.jsonl", "C.jsonl"]) {
      childTranscript(harness, name, stale);
    }
    // The parent equally stale: the decayed report's probe (freshness on POSIX,
    // the handle answer on Windows) must settle idle on every platform.
    utimesSync(harness.file, new Date(stale), new Date(stale));

    await harness.service.attach(harness.candidate);
    const [decay] = await harness.recorder.waitFor(1);
    expect(decay.items).toEqual([]);
    expect(decay.activeSubagents).toBe(0);
    expect(decay.externalLooksActive).toBe(false);

    // One report, not a per-sweep loop.
    await harness.service.sweep();
    await harness.service.sweep();
    expect(harness.recorder.changes).toHaveLength(1);
  });

  it("stays silent when the seeded count still matches the live tree (B9-02)", async () => {
    // The caller already projected 2; re-attaching onto the same live tree must
    // not re-report it — that would double-speak across every entry churn.
    const harness = createHarness({ maxWatchers: 0, activeSubagents: 2 });
    childTranscript(harness, "A.jsonl");
    childTranscript(harness, "B.jsonl");
    await harness.service.attach(harness.candidate);
    expect(harness.recorder.changes).toEqual([]);
  });

  it("keeps the zero-report posture for a legacy caller with a stale tree (B9-02)", async () => {
    // No seed (a pre-B9 record) + a quiet tree: `undefined → 0` still says nothing.
    const harness = createHarness({ maxWatchers: 0 });
    const stale = Date.now() - LOOKS_ACTIVE_MTIME_WINDOW_MS - 60_000;
    childTranscript(harness, "A.jsonl", stale);
    await harness.service.attach(harness.candidate);
    expect(harness.recorder.changes).toEqual([]);
  });

  it("pays a tree move swallowed by a leaf stat failure on the next tick, once (B9-04)", async () => {
    const harness = createHarness({ maxWatchers: 0 });
    await harness.service.attach(harness.candidate);
    childTranscript(harness, "Explore.jsonl");
    // The same tick loses the leaf: the scan already consumed its gate, and the
    // pre-fix `return` dropped the move it had just computed.
    renameSync(harness.file, `${harness.file}.gone`);
    await harness.service.sweep();
    expect(harness.recorder.changes).toEqual([]);

    renameSync(`${harness.file}.gone`, harness.file);
    await harness.service.sweep();
    const changes = await harness.recorder.waitFor(1);
    expect(changes).toHaveLength(1);
    expect(changes[0]?.activeSubagents).toBe(1);
    expect(changes[0]?.items).toEqual([]);

    // Delivered, not double-delivered.
    await harness.service.sweep();
    await harness.service.sweep();
    expect(harness.recorder.changes).toHaveLength(1);
  });

  it("retries a tree report the caller threw at, exactly once when it lands (B9-04)", async () => {
    const delivered: TranscriptChange[] = [];
    let rejectNext = true;
    const harness = createHarness({
      maxWatchers: 0,
      onChange: async (change) => {
        if (rejectNext) {
          rejectNext = false;
          throw new Error("caller storage down");
        }
        delivered.push(change);
      },
    });
    await harness.service.attach(harness.candidate);
    childTranscript(harness, "Explore.jsonl");
    await harness.service.sweep();
    expect(delivered).toEqual([]); // the throw swallowed nothing permanently
    await harness.service.sweep();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.activeSubagents).toBe(1);
    await harness.service.sweep();
    expect(delivered).toHaveLength(1);
  });
});

describe("nested subagent tree (B9-15)", () => {
  function childDirOf(harness: Harness): string {
    return harness.file.slice(0, -".jsonl".length);
  }

  it("counts grandchildren one level down, capped at depth 2", async () => {
    const harness = createHarness({ maxWatchers: 0 });
    await harness.service.attach(harness.candidate);
    // The spawn shape history-mapper.test.ts pins: <parentStem>/<Child>/Grand.jsonl.
    const nested = join(childDirOf(harness), "Explore");
    mkdirSync(join(nested, "Deeper"), { recursive: true });
    writeFileSync(join(nested, "Nested.jsonl"), ompLine("assistant", "grandchild", "g1"));
    writeFileSync(join(nested, "Deeper", "Deep.jsonl"), ompLine("assistant", "depth 3", "g2"));
    await harness.service.sweep();

    const changes = harness.recorder.changes;
    expect(changes).toHaveLength(1);
    // The grandchild counts; the depth-3 file under it does not — depth 2 is
    // the cap, and deeper falls back to the import screen's mtime estimate.
    expect(changes[0]?.activeSubagents).toBe(1);
    expect(changes[0]?.externalLooksActive).toBe(true);
    expect(harness.service.subagentLiveState(join(nested, "Nested.jsonl"))).toBe(true);
    expect(harness.service.subagentLiveState(join(nested, "Deeper", "Deep.jsonl"))).toBeNull();
  });

  it("bounds one scan by the stat budget", async () => {
    const harness = createHarness({ maxWatchers: 0, maxSubagentTreeStats: 4 });
    await harness.service.attach(harness.candidate);
    const dir = childDirOf(harness);
    mkdirSync(dir, { recursive: true });
    for (let index = 0; index < 10; index += 1) {
      writeFileSync(
        join(dir, `C${index}.jsonl`),
        ompLine("assistant", `child ${index}`, `c${index}`),
      );
    }
    await harness.service.sweep();

    const changes = harness.recorder.changes;
    expect(changes).toHaveLength(1);
    // Every stat'd child is fresh, so the count is exactly the budget whatever
    // order readdir returns — and the scan stopped there.
    expect(changes[0]?.activeSubagents).toBe(4);
    let answered = 0;
    for (let index = 0; index < 10; index += 1) {
      if (harness.service.subagentLiveState(join(dir, `C${index}.jsonl`)) !== null) {
        answered += 1;
      }
    }
    expect(answered).toBe(4);
  });
});
