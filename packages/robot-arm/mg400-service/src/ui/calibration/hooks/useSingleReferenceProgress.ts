import type { SingleReferenceProgress } from '@midscene/robotics-shared/assisted-contracts';
import { useEffect, useState } from 'react';

const POLL_MS = 1000;
const REQUEST_TIMEOUT_MS = 1500;

/**
 * Follows the transient progress of the assisted reference search.
 *
 * The locate request owns the calibration client for its whole run, and the
 * shared screen-request slot belongs to the camera and phone polls, so this is
 * a plain fetch: a missed snapshot only means the search has not started or has
 * already ended.
 */
export function useSingleReferenceProgress(
  screenId: string | undefined,
  active: boolean,
) {
  const [progress, setProgress] = useState<SingleReferenceProgress>();

  useEffect(() => {
    if (!active || !screenId) {
      setProgress(undefined);
      return;
    }
    let disposed = false;
    let timer: number | undefined;
    const poll = async () => {
      try {
        const response = await fetch(
          `/api/reference-progress?screenId=${encodeURIComponent(screenId)}`,
          {
            cache: 'no-store',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
        );
        if (!response.ok) throw new Error('Reference progress unavailable');
        const data = (await response.json()) as {
          progress?: SingleReferenceProgress | null;
        };
        if (disposed) return;
        setProgress(
          data.progress?.screenId === screenId ? data.progress : undefined,
        );
      } catch {
        // Keep the last snapshot; a failed poll is not a calibration failure.
      }
      if (!disposed) timer = window.setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [active, screenId]);

  return active ? progress : undefined;
}
