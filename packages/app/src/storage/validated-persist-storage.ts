import { z } from "zod";
import type { PersistStorage, StateStorage, StorageValue } from "zustand/middleware";

export function createValidatedPersistStorage<State>(
  backingStorage: StateStorage,
  stateSchema: z.ZodType<State>,
  // Opt in only when callers preserve state references until values change.
  options: { skipUnchanged?: boolean } = {},
): PersistStorage<State> {
  const envelopeSchema = z.strictObject({
    state: stateSchema,
    version: z.number().int().nonnegative().optional(),
  });

  const accepted = new Map<string, StorageValue<State>>();
  const reading = new Set<string>();

  async function read(name: string): Promise<StorageValue<State> | null> {
    const raw = await backingStorage.getItem(name);
    if (raw === null) return null;

    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      // R2-13: an unparseable envelope is NOT removed. Falsy here means "nothing
      // persisted" to zustand's hydrate (it truthiness-checks the value), so the
      // store boots from its initial state while the bytes stay for diagnosis —
      // and the first accepted write replaces them. The old removeItem turned a
      // one-off corruption into permanent, silent whole-store loss.
      console.warn("[validatedPersistStorage] getItem: unparseable JSON; kept, not hydrated", {
        name,
      });
      return null;
    }

    const result = envelopeSchema.safeParse(decoded);
    if (!result.success) {
      console.warn("[validatedPersistStorage] getItem: rejected by schema; kept, not hydrated", {
        name,
        issues: result.error.issues.map((issue) => issue.path.join(".") + ": " + issue.code),
      });
      return null;
    }
    return result.data;
  }

  return {
    getItem: async (name) => {
      accepted.delete(name);
      reading.add(name);
      try {
        return await read(name);
      } finally {
        reading.delete(name);
      }
    },
    setItem: async (name, value) => {
      // A store that changes before hydration settles writes the defaults it started with.
      // Hydration then merges the stored state in memory without writing it back, so that
      // write would replace the stored state until the next change.
      if (reading.has(name)) return;
      const previous = accepted.get(name);
      if (
        options.skipUnchanged &&
        previous &&
        previous.state === value.state &&
        previous.version === value.version
      )
        return;
      const result = envelopeSchema.safeParse(value);
      if (!result.success) {
        // R2-13: a poisoned write is skipped, the previously accepted copy stays
        // (removeItem here is what evicted whole stores when R2-14's NaN reached
        // the schema — the panel-store schema tombstones are that damage). The
        // live in-memory state is untouched either way; only this persist loses.
        console.warn("[validatedPersistStorage] setItem rejected by schema; previous copy kept", {
          name,
          issues: result.error.issues.map((issue) => issue.path.join(".") + ": " + issue.code),
        });
        return;
      }
      if (options.skipUnchanged) accepted.set(name, value);
      try {
        await backingStorage.setItem(name, JSON.stringify(result.data));
      } catch (error) {
        if (accepted.get(name) === value) accepted.delete(name);
        throw error;
      }
    },
    removeItem: (name) => {
      accepted.delete(name);
      return backingStorage.removeItem(name);
    },
  };
}