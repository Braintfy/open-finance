// PURPOSE: Serialize writes for one mounted layout. A failed request keeps the latest edit available for retry.
export type LayoutWriteStatus = 'idle' | 'saving' | 'resetting' | 'save-error' | 'reset-error';

export function createLayoutWriter<T>({ put, reset, status }: {
  put: (value: T) => Promise<boolean>;
  reset: () => Promise<boolean>;
  status: (value: LayoutWriteStatus) => void;
}) {
  // Use identity even for equal values. A new edit can arrive before an earlier PUT resolves.
  let pending: { value: T } | null = null;
  let running: Promise<void> | null = null;
  let requested = false;
  let resetting = false;

  function drain(): Promise<void> {
    if (running) return running;
    const edit = pending;
    const deleting = resetting;
    if (!deleting && (!edit || !requested)) return Promise.resolve();
    requested = false;
    if (!deleting) status('saving');
    const send = async () => {
      try {
        return deleting ? await reset() : await put(edit!.value);
      } catch {
        return false;
      }
    };
    running = send().then((ok) => {
      running = null;
      if (deleting) {
        resetting = false;
        if (ok) pending = null;
        status(ok ? 'idle' : 'reset-error');
        return;
      }
      if (pending === edit) {
        // Repeated flushes during this request must not submit the same snapshot twice.
        requested = false;
        if (ok) pending = null;
      }
      if (resetting || requested) return drain();
      status(ok ? 'idle' : 'save-error');
    });
    return running;
  }

  return {
    stage(value: T) {
      if (!resetting) pending = { value };
    },
    flush() {
      if (pending && !resetting) requested = true;
      return drain();
    },
    reset() {
      // The confirmation dialog remains modal until the reset finishes.
      if (!resetting) {
        resetting = true;
        requested = false;
        status('resetting');
      }
      return drain();
    },
    isResetting: () => resetting,
  };
}
