// Throwaway: the design lab's dev server, with the sibling worktrees unwatched (inotify limit).
import base from './vite.config'
export default { ...base, server: { ...(base as any).server, watch: { ignored: ['**/.wt/**', '**/rd59-wtag/**', '**/wt-*/**'] } } }
