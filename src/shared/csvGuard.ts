/** Spreadsheet formula guard: text cells starting with = + - @ tab or CR get a leading apostrophe. No numeric exception. */
export const formulaGuard = (s: string): string => (/^[=+\-@\t\r]/.test(s) ? `'${s}` : s)

/** One CSV cell. Numbers are written as numbers; every string goes through the formula guard. */
export function csvCell(v: unknown): string {
  const s = v === undefined || v === null ? '' : typeof v === 'number' || typeof v === 'bigint' ? String(v) : formulaGuard(String(v))
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
