/**
 * An Unraid `BigInt` value as it arrives on the wire. The API's graphql-scalars
 * `BigInt` sends a JSON number while the value fits in
 * `Number.MAX_SAFE_INTEGER` and a decimal string once it does not.
 */
export type WireBigInt = number | string;

/**
 * Normalizes a wire `BigInt` to its decimal string, so structured output carries
 * one lossless type per field whichever form the API chose.
 *
 * Wire numbers are always safe integers, which `String` renders as plain digits
 * (never exponent notation); wire strings pass through untouched, so values
 * above 2^53 keep every digit.
 *
 * @param value - The `BigInt` as the API sent it.
 * @returns The value as a decimal string.
 * @example
 * bigIntToString(1234); // "1234"
 * bigIntToString("9007199254740993"); // "9007199254740993"
 */
export function bigIntToString(value: WireBigInt): string {
  return String(value);
}

/**
 * Normalizes a nullable wire `BigInt` to its decimal string, keeping absence as null.
 *
 * @param value - The `BigInt` as the API sent it, or null/undefined when absent.
 * @returns The value as a decimal string, or null when absent.
 * @see bigIntToString
 */
export function nullableBigIntToString(value: WireBigInt | null | undefined): string | null {
  if (value == null) {
    return null;
  }
  return bigIntToString(value);
}
