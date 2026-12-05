const DAY_MS = 86_400_000;

export function getUtcWeekStartUtcMs(date: number | Date = Date.now()): number {
  const t = typeof date === 'number' ? date : date.getTime();
  const d = new Date(t);
  const dow = (d.getUTCDay() + 6) % 7;
  const dayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  return dayMs - dow * DAY_MS;
}
