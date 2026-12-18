import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Launch the installed Desktop executable as Electron's Node runtime. Point
// these environment variables at your own installation; DSH-launched shells
// normally already provide them. Using the GUI executable directly from
// PowerShell may return before completion, so wait for each child here.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const executable = process.env.DSH_NODE_EXECUTABLE
if (!executable || !process.env.DSH_INSTALL_DIR) {
  console.error('Set DSH_NODE_EXECUTABLE (the installed Desktop executable) and DSH_INSTALL_DIR (the installed @deepseek-ai/dsh package directory).')
  process.exit(1)
}
for (const script of ['test/runtime-integration.mjs', 'test/tools-integration.mjs']) {
  const result = spawnSync(executable, [script], {
    cwd: root,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
    },
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    console.error(`${script} failed with status ${result.status ?? 'unknown'}${result.signal ? ` (${result.signal})` : ''}`)
    process.exit(result.status ?? 1)
  }
}
