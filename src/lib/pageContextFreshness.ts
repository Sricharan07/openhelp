/** Unknown timestamps retain compatibility with legacy manual captures. */
export function isPageContextFresh(
  text: unknown,
  capturedAt: number | null,
  automatic: boolean,
  now = Date.now(),
): boolean {
  if (typeof text !== 'string' || !text.trim()) return false;
  if (capturedAt === null) return true;
  return Number.isFinite(capturedAt) && now - capturedAt <= (automatic ? 15_000 : 90_000);
}
