import type { ScreenAction } from '@midscene/robotics-shared/contracts';

interface ActionErrorBody {
  error?: string | { message?: string };
  code?: string;
}

/** Run one manual gesture on a calibrated screen. */
export async function performScreenAction(
  screenId: string,
  action: ScreenAction,
): Promise<void> {
  const response = await fetch(
    `/api/devices/${encodeURIComponent(screenId)}/actions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
    },
  );
  const value = (await response.json().catch(() => ({}))) as ActionErrorBody;
  if (!response.ok)
    throw Object.assign(
      new Error(
        typeof value.error === 'string'
          ? value.error
          : (value.error?.message ?? `HTTP ${response.status}`),
      ),
      { code: value.code },
    );
}
