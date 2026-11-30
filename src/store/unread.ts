// "Something changed while you were not looking" per open tab.
//
// Two independent signals, set together when a background tab's files change:
// - `unread`: the dot on the tab (and its sidebar row). Cleared the moment the tab is activated.
// - `fresh`: the "working tree has new changes" entry above the graph. It outlives the activation,
//   because a tab is restored to whatever commit was selected before: it stays until the working
//   tree is actually looked at (or the entry is dismissed).
// A changed file says nothing about who changed it or whether they are done, so the wording stays
// "new changes". Kept apart from store/repo.ts so that module can import it without a cycle.
import { create } from "zustand";

interface UnreadState {
  unread: Record<string, true>;
  fresh: Record<string, true>;
}
export const useUnread = create<UnreadState>(() => ({ unread: {}, fresh: {} }));

const without = (m: Record<string, true>, root: string) => {
  if (!(root in m)) return m;
  const { [root]: _gone, ...rest } = m;
  return rest;
};

/** A background tab's files changed. */
export function markUnread(root: string) {
  const s = useUnread.getState();
  if (s.unread[root] && s.fresh[root]) return;
  useUnread.setState({ unread: { ...s.unread, [root]: true }, fresh: { ...s.fresh, [root]: true } });
}
/** The tab was activated: the dot goes, the "new changes" entry stays. */
export function clearUnread(root: string) {
  const s = useUnread.getState();
  if (s.unread[root]) useUnread.setState({ unread: without(s.unread, root) });
}
/** The working tree was looked at (or the entry dismissed). */
export function clearFresh(root: string) {
  const s = useUnread.getState();
  if (s.fresh[root]) useUnread.setState({ fresh: without(s.fresh, root) });
}
/** The tab was closed: nothing watches that worktree any more. */
export function forgetUnread(root: string) {
  const s = useUnread.getState();
  if (s.unread[root] || s.fresh[root]) useUnread.setState({ unread: without(s.unread, root), fresh: without(s.fresh, root) });
}
