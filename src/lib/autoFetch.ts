/** Both Git and PR checks use the configured interval, including after a failed attempt. */
export function remoteCheckDue(last: number | null | undefined, minutes: number, now = Date.now()): boolean {
  return minutes > 0 && (last == null || now - last >= minutes * 60_000);
}

export const lastGitSync = new Map<string, number>();
