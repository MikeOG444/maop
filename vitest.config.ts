import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // agent worktrees (.claude/worktrees) hold full copies of the repo
    exclude: [...configDefaults.exclude, '.claude/**'],
  },
})
