import { describe, expect, test } from "bun:test"

import { parseInteger } from "../src/args"

describe("parseInteger", () => {
  test.each([
    ["0", 0],
    ["5", 5],
    ["-3", -3],
    ["+4", 4],
    [" 7 ", 7],
  ])("accepts decimal integer %j", (input, expected) => {
    expect(parseInteger(input, "--n")).toBe(expected)
  })

  test("enforces min and max", () => {
    expect(parseInteger("5", "--n", { min: 5, max: 5 })).toBe(5)
    expect(() => parseInteger("0", "--n", { min: 1 })).toThrow(
      "--n must be ≥ 1.",
    )
    expect(() => parseInteger("201", "--n", { max: 200 })).toThrow(
      "--n must be ≤ 200.",
    )
  })

  test.each([
    "",
    "   ",
    "0x10",
    "0b11",
    "0o10",
    "1e3",
    "1.5",
    "1_0",
    "+",
    "Infinity",
    "NaN",
  ])("rejects %j", (input) => {
    expect(() => parseInteger(input, "--n")).toThrow("--n must be an integer.")
  })

  test("a blank value does not slip past a min of 0", () => {
    expect(() => parseInteger("", "--offset", { min: 0 })).toThrow(
      "--offset must be an integer.",
    )
  })
})
