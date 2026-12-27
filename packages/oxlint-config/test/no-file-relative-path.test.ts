import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const bin =
  process.env.OXLINT_TEST_BIN ??
  fileURLToPath(new URL("../node_modules/.bin/oxlint", import.meta.url))
const enabledConfig = fileURLToPath(
  new URL("./no-file-relative-path.config.ts", import.meta.url),
)
const defaultConfig = fileURLToPath(
  new URL("../../../oxlint.config.ts", import.meta.url),
)
const code = [
  'import { createRequire, findPackageJSON } from "node:module"',
  'import { dirname, join, resolve } from "node:path"',
  'import { fileURLToPath } from "node:url"',
  'new URL("../migrations", import.meta.url)',
  'join(import.meta.dirname, "./foo")',
  "const base = dirname(fileURLToPath(import.meta.url)) as string",
  'resolve(base!, "migrations")',
  "const packageJsonPath = findPackageJSON(import.meta.url)",
  "if (packageJsonPath === undefined) throw new Error(import.meta.url)",
  'join(dirname(packageJsonPath), "migrations")',
  'resolve(dirname(packageJsonPath), "../../packages/db/migrations")',
  'new URL("https://example.com/foo", import.meta.url)',
  "createRequire(import.meta.url)",
  'import.meta.resolve("./foo")',
  'function shadow(URL: typeof globalThis.URL) { return new URL("foo", import.meta.url) }',
  "shadow(URL)",
  'const { join: joinFromRequire } = require("node:path")',
  "const commonJsBase = __dirname",
  'joinFromRequire(commonJsBase, "assets")',
  'function shadowJoin(join: typeof join) { return join(import.meta.dirname, "foo") }',
  "shadowJoin(join)",
  'function preserveGlobalURL() { type URL = string; return new URL("foo", import.meta.url) }',
  "preserveGlobalURL()",
  'new globalThis["URL"]("foo", (import.meta as ImportMeta).url)',
  'function shadowGlobalThis(globalThis: { URL: typeof URL }) { return new globalThis.URL("foo", import.meta.url) }',
  "shadowGlobalThis(globalThis)",
  'const { win32 } = require("node:path")',
  String.raw`win32.resolve(__dirname, "D:\\shared", "C:migrations")`,
  String.raw`win32.resolve(__dirname, "D:\\shared", "d:migrations")`,
  "export {}",
].join("\n")

it("reports file-relative paths only when enabled in the Oxlint preset", () => {
  const cwd = mkdtempSync(join(tmpdir(), "oxlint-file-relative-path-"))
  try {
    writeFileSync(join(cwd, "fixture.ts"), code)
    const run = (config: string) => {
      const { NODE_PATH: _nodePath, ...env } = process.env
      const result = spawnSync(
        bin,
        ["-c", config, "--format", "json", "fixture.ts"],
        {
          cwd,
          encoding: "utf-8",
          env,
          timeout: 25_000,
        },
      )
      if (result.error) throw result.error
      if (!result.stdout) throw new Error(result.stderr)
      return {
        status: result.status,
        output: JSON.parse(result.stdout) as {
          diagnostics: {
            code: string
            severity: string
            labels: { span: { line: number } }[]
          }[]
          number_of_files: number
        },
      }
    }
    const isRule = ({ code }: { code: string }) =>
      code === "@kurateh(no-file-relative-path)"
    const disabled = run(defaultConfig)
    expect(disabled.output.number_of_files).toBe(1)
    expect(disabled.output.diagnostics.filter(isRule)).toEqual([])

    const enabled = run(enabledConfig)
    expect(enabled.status).toBe(1)
    expect(enabled.output.number_of_files).toBe(1)
    expect(
      enabled.output.diagnostics
        .filter(isRule)
        .map(({ severity, labels }) => [severity, labels[0]?.span.line]),
    ).toEqual([
      ["error", 4],
      ["error", 5],
      ["error", 7],
      ["error", 19],
      ["error", 22],
      ["error", 24],
      ["error", 28],
    ])
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 55_000)
