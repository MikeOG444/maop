import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // agent worktrees (.claude/worktrees) hold full copies of the repo, and MAOP's
    // own state (.maop: workspaces, hubs) holds the projects agents work on
    exclude: [...configDefaults.exclude, '.claude/**', '.maop/**', '**/.maop/**'],
  },
})
