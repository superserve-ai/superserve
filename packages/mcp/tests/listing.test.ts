import { spawnSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { afterAll, beforeAll, describe, expect, it } from "vitest"

import {
  buildFallbackCommand,
  buildFindCommand,
  buildLsCommand,
  parseFindOutput,
  parseLsOutput,
  shellQuote,
  validateAbsolutePath,
} from "../src/lib/listing.js"

describe("validateAbsolutePath", () => {
  it("accepts absolute, traversal-free paths", () => {
    expect(() => validateAbsolutePath("/app/main.py")).not.toThrow()
  })
  it("rejects relative paths", () => {
    expect(() => validateAbsolutePath("app/main.py")).toThrow()
  })
  it("rejects .. segments", () => {
    expect(() => validateAbsolutePath("/app/../etc/passwd")).toThrow()
  })
  it("rejects null bytes", () => {
    expect(() => validateAbsolutePath("/app/\0")).toThrow()
  })
})

describe("shellQuote", () => {
  it("single-quotes and escapes embedded quotes", () => {
    expect(shellQuote("/a/b")).toBe("'/a/b'")
    expect(shellQuote("/a'b")).toBe("'/a'\\''b'")
  })
})

describe("buildFindCommand", () => {
  it("emits a -printf find over the quoted path", () => {
    const cmd = buildFindCommand("/app")
    expect(cmd).toContain("find '/app/'")
    expect(cmd).toContain("-printf")
    expect(cmd).toContain("-maxdepth 1")
  })
})

describe("directory operand", () => {
  it.each([
    ["find", buildFindCommand],
    ["ls", buildLsCommand],
  ])("%s gets a path ending in exactly one slash", (_, build) => {
    expect(build("/app")).toContain(" '/app/'")
    expect(build("/app/")).toContain(" '/app/'")
    expect(build("/")).toContain(" '/'")
    expect(build("/a'b")).toContain(" '/a'\\''b/'")
  })
})

describe("listing commands in a real shell", () => {
  const isGnu = (tool: string) =>
    spawnSync(tool, ["--version"], { encoding: "utf8" }).stdout?.includes("GNU")
  const listers = [
    ["find", buildFindCommand, parseFindOutput, isGnu("find")],
    ["ls", buildLsCommand, parseLsOutput, isGnu("ls")],
    ["POSIX loop", buildFallbackCommand, parseFindOutput, true],
  ] as const
  let root: string

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "mcp-listing-"))
    mkdirSync(join(root, "real"))
    mkdirSync(join(root, "empty"))
    writeFileSync(join(root, "real", "a.txt"), "hi")
    symlinkSync("real", join(root, "link"))
    symlinkSync("missing", join(root, "dangling"))
  })
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  for (const [name, build, parse, available] of listers) {
    describe.skipIf(!available)(name, () => {
      const run = (path: string) =>
        spawnSync("/bin/sh", ["-c", build(join(root, path))], {
          encoding: "utf8",
        })

      it.each(["real", "link"])("lists the contents of %s", (path) => {
        const out = run(path)
        expect(out.status).toBe(0)
        expect(parse(out.stdout).map((e) => e.name)).toEqual(["a.txt"])
      })
      it("lists nothing for an empty directory", () => {
        const out = run("empty")
        expect(out.status).toBe(0)
        expect(parse(out.stdout)).toEqual([])
      })
      it.each(["real/a.txt", "dangling"])("fails for %s", (path) => {
        expect(run(path).status).not.toBe(0)
      })
    })
  }
})

describe("buildFallbackCommand", () => {
  it("emits a pure-POSIX cd+loop using printf over the quoted path", () => {
    const cmd = buildFallbackCommand("/app")
    expect(cmd).toContain("cd '/app'")
    expect(cmd).toContain("for f in * .*")
    expect(cmd).toContain("printf")
    // Must not depend on GNU find or echo's non-portable \t handling.
    expect(cmd).not.toContain("-printf")
    expect(cmd).not.toContain("echo")
  })
  it("quotes the path to prevent shell injection", () => {
    expect(buildFallbackCommand("/a'b")).toContain("cd '/a'\\''b'")
  })
})

describe("parseFindOutput", () => {
  it("parses type, size, mtime, and name", () => {
    const out = "f\t123\t1700000000.5\tfile.txt\nd\t4096\t1700000001\tsub\n"
    const entries = parseFindOutput(out)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({
      name: "file.txt",
      type: "file",
      size: 123,
    })
    expect(entries[0].modified).toBe(
      new Date(1700000000.5 * 1000).toISOString(),
    )
    expect(entries[1]).toMatchObject({
      name: "sub",
      type: "directory",
      size: 4096,
    })
  })
  it("skips . and .. and malformed lines", () => {
    const out =
      "d\t4096\t1700000000\t.\nbogus-line\nf\t10\t1700000000\tok.txt\n"
    const entries = parseFindOutput(out)
    expect(entries.map((e) => e.name)).toEqual(["ok.txt"])
  })
  it("parses the POSIX fallback's empty size/mtime fields", () => {
    // buildFallbackCommand emits `type\t\t\tname` (size/mtime unknown).
    const entries = parseFindOutput(
      "d\t\t\tsub\nl\t\t\tlink\nf\t\t\tfile.txt\n",
    )
    expect(entries).toHaveLength(3)
    expect(entries[0]).toMatchObject({
      name: "sub",
      type: "directory",
      size: 0,
    })
    expect(entries[1]).toMatchObject({ name: "link", type: "symlink", size: 0 })
    expect(entries[2]).toMatchObject({
      name: "file.txt",
      type: "file",
      size: 0,
    })
    expect(entries[0].modified).toBeUndefined()
  })
})

describe("parseLsOutput", () => {
  it("parses ls -la --time-style=long-iso output", () => {
    const out = [
      "total 12",
      "drwxr-xr-x 2 user user 4096 2026-06-19 10:00 .",
      "drwxr-xr-x 5 user user 4096 2026-06-19 09:00 ..",
      "-rw-r--r-- 1 user user  123 2026-06-19 10:01 file.txt",
      "drwxr-xr-x 2 user user 4096 2026-06-19 10:02 subdir",
      "lrwxrwxrwx 1 user user    7 2026-06-19 10:03 link -> file.txt",
    ].join("\n")
    const entries = parseLsOutput(out)
    expect(entries.map((e) => e.name)).toEqual(["file.txt", "subdir", "link"])
    expect(entries[0]).toMatchObject({ type: "file", size: 123 })
    expect(entries[1].type).toBe("directory")
    expect(entries[2].type).toBe("symlink")
    expect(entries[0].modified).toBe("2026-06-19T10:01")
  })
})
