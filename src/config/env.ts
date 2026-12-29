/**
 * Reads a positive integer from the environment with a safe fallback.
 *
 * Used by settings that only tune runtime behaviour (rate limits, timeouts),
 * so a malformed or missing value can never crash startup — the fallback is
 * used and a warning is logged instead.
 *
 * @param environment variable to read.
 * @param fallback value to use when the variable is missing or invalid.
 * @returns a safe positive integer.
 */
export function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  if (!/^\d+$/.test(raw)) {
    console.warn(`Ignoring invalid ${name}; using ${fallback}.`);
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    console.warn(`Ignoring invalid ${name}; using ${fallback}.`);
    return fallback;
  }
  return parsed;
}
