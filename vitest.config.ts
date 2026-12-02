import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
    // reference/ holds site code to read, not to run: its tests import site modules that aren't here.
    exclude: [...configDefaults.exclude, 'reference/**'],
  },
})
