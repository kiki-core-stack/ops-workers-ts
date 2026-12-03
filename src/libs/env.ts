/**
 * Returns `defaultValue` when unset; any other non-positive-integer value fails startup instead of being ignored.
 */
export function getPositiveIntegerEnv(key: string, defaultValue: number) {
    const value = process.env[key];
    if (!value) return defaultValue;
    const parsedValue = Number(value);
    if (!Number.isSafeInteger(parsedValue) || parsedValue < 1) throw new Error(`${key} must be a positive integer, got: ${value}`);
    return parsedValue;
}
