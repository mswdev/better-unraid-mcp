import { describe, expect, it } from "vitest";
import { bigIntToString, nullableBigIntToString } from "./big-int.js";

/** One more than Number.MAX_SAFE_INTEGER: the API sends values this large as strings. */
const ABOVE_SAFE_INTEGER = "9007199254740993";

describe("bigIntToString", () => {
  it("renders a wire number as plain decimal digits", () => {
    expect(bigIntToString(1234)).toBe("1234");
    expect(bigIntToString(Number.MAX_SAFE_INTEGER)).toBe("9007199254740991");
  });

  it("passes a wire string through without losing digits", () => {
    expect(bigIntToString(ABOVE_SAFE_INTEGER)).toBe(ABOVE_SAFE_INTEGER);
  });
});

describe("nullableBigIntToString", () => {
  it("keeps an absent value as null", () => {
    expect(nullableBigIntToString(null)).toBeNull();
    expect(nullableBigIntToString(undefined)).toBeNull();
  });

  it("normalizes a present value to its decimal string", () => {
    expect(nullableBigIntToString(0)).toBe("0");
    expect(nullableBigIntToString(ABOVE_SAFE_INTEGER)).toBe(ABOVE_SAFE_INTEGER);
  });
});
