/** Export dates are UTC calendar days; the end day is exclusive. */
const DAY_MS = 86_400_000;

function utcDay(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value ? ms : null;
}

/** Both dates or neither for reports; both required for audit. Backend policy remains authoritative. */
export function exportWindowError(from: unknown, to: unknown, maxDays: unknown, required: boolean, now = Date.now()): string | null {
  if (typeof maxDays !== 'number' || !Number.isInteger(maxDays) || maxDays < 1 || maxDays > 31) return 'The export date limit could not be confirmed.';
  if (!required && from === undefined && to === undefined) return null;
  if (from === undefined || to === undefined || from === '' || to === '') return 'Enter both a start and an end date.';
  const a = utcDay(from), b = utcDay(to);
  if (a === null || b === null) return 'Enter valid calendar dates.';
  if (b <= a) return 'The end date must be after the start date (end date is exclusive).';
  if (!Number.isFinite(now) || b > (Math.floor(now / DAY_MS) + 1) * DAY_MS) return 'The end date cannot be later than tomorrow (UTC).';
  if ((b - a) / DAY_MS > maxDays) return `The date range cannot exceed ${maxDays} days.`;
  return null;
}
