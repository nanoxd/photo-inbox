// Saves text fields on their own: shortly after typing stops, and at once when flushed
// (the field loses focus or the page is left). Each field has at most one save in flight;
// text typed meanwhile is saved right after it, so the last text typed is what stays.
// A field's unsaved text (its draft) is kept until a save of exactly that text succeeds,
// so a redraw can show it and a failed save loses nothing.

/**
 * @param {(key: string, value: string, options: { keepalive?: boolean }) => Promise<unknown>} save
 * @param {{ delay?: number, onChange?: (key: string) => void }} [options]
 */
export function autosaver(save, { delay = 800, onChange = () => {} } = {}) {
  /** @type {Map<string, { state: "idle" | "pending" | "saving" | "saved" | "error", error: any, draft?: string, timer?: any, inflight?: Promise<void> | null, again?: object | null }>} */
  const fields = new Map();
  const field = (key) => {
    if (!fields.has(key)) fields.set(key, { state: "idle", error: null });
    return fields.get(key);
  };
  const set = (key, state, error = null) => {
    const f = field(key);
    f.state = state;
    f.error = error;
    onChange(key);
  };

  async function run(key, options = {}) {
    const f = fields.get(key);
    if (!f) return;
    clearTimeout(f.timer);
    if (f.inflight) {
      f.again = options;
      return f.inflight;
    }
    if (f.draft === undefined) return;
    const value = f.draft;
    set(key, "saving");
    f.inflight = save(key, value, options).then(
      () => {
        if (f.draft === value) f.draft = undefined;
        f.state = f.draft === undefined ? "saved" : "pending";
        f.error = null;
      },
      (error) => {
        f.state = "error";
        f.error = error;
      },
    ).then(() => {
      f.inflight = null;
      const again = f.again;
      f.again = null;
      // Every caller waiting on this save must also wait for a newer flushed draft.
      if (again && f.draft !== undefined) return run(key, again);
      onChange(key);
    });
    return f.inflight;
  }

  return {
    /** Records text typed into the field; `current` is the saved value, which needs no save. */
    edit(key, value, current) {
      const f = field(key);
      clearTimeout(f.timer);
      if (value === current && !f.inflight) {
        f.draft = undefined;
        set(key, f.state === "saved" ? "saved" : "idle");
        return;
      }
      f.draft = value;
      if (f.state !== "saving") set(key, "pending");
      f.timer = setTimeout(() => run(key), delay);
    },
    /** Saves the field now, if it has unsaved text. Resolves once it is saved or has failed. */
    flush: (key, options) => run(key, options),
    flushAll: (options) => Promise.all([...fields.keys()].map((key) => run(key, options))),
    /** Text typed but not saved yet, or undefined. */
    draft: (key) => fields.get(key)?.draft,
    status: (key) => {
      const f = fields.get(key);
      return { state: f?.state ?? "idle", error: f?.error ?? null };
    },
    /** Whether any field's last save failed and its text is still unsaved. */
    failed: () => [...fields.values()].some((f) => f.state === "error"),
  };
}
