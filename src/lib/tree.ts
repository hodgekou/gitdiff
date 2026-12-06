// Build a folder tree from slash-separated names (branch names, file paths).
export interface TreeNode<T> {
  name: string; // segment
  path: string; // full path up to this node
  children: TreeNode<T>[];
  item?: T; // leaf payload
}

export function buildTree<T>(items: T[], getPath: (t: T) => string): TreeNode<T>[] {
  const root: TreeNode<T> = { name: "", path: "", children: [] };
  for (const it of items) {
    const parts = getPath(it).split("/").filter(Boolean);
    let node = root;
    parts.forEach((part, i) => {
      const path = parts.slice(0, i + 1).join("/");
      const isLeaf = i === parts.length - 1;
      // Folders are shared; leaves are always distinct (branch "feat" and folder "feat/" may coexist).
      let child = isLeaf ? undefined : node.children.find((c) => c.name === part && c.item === undefined);
      if (!child) {
        child = { name: part, path, children: [] };
        node.children.push(child);
      }
      if (isLeaf) child.item = it;
      node = child;
    });
  }
  const sort = (nodes: TreeNode<T>[]) => {
    nodes.sort((a, b) => {
      const af = a.item === undefined ? 0 : 1;
      const bf = b.item === undefined ? 0 : 1;
      return af - bf || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    });
    nodes.forEach((n) => sort(n.children));
  };
  sort(root.children);
  return root.children;
}

/** Collapse chains of single-child folders: a/ -> b/ -> c.go  =>  a/b/ -> c.go */
export function compactTree<T>(nodes: TreeNode<T>[]): TreeNode<T>[] {
  return nodes.map((n) => {
    let cur = n;
    while (cur.item === undefined && cur.children.length === 1 && cur.children[0].item === undefined) {
      const c = cur.children[0];
      cur = { ...c, name: `${cur.name}/${c.name}` };
    }
    return { ...cur, children: compactTree(cur.children) };
  });
}

/** Items in the order a (compacted) file tree lists them: depth first, folders before files. */
export function treeOrder<T>(items: readonly T[], getPath: (t: T) => string): T[] {
  const out: T[] = [];
  const walk = (nodes: TreeNode<T>[]) => {
    for (const n of nodes) {
      if (n.item !== undefined) out.push(n.item);
      else walk(n.children);
    }
  };
  walk(compactTree(buildTree([...items], getPath)));
  return out;
}

/** Items grouped by folder (folders sorted by name, items keep their order inside one): the PR / compare lists. */
export function dirGroupOrder<T>(items: readonly T[], getPath: (t: T) => string): T[] {
  const groups = new Map<string, T[]>();
  for (const it of items) {
    const p = getPath(it);
    const k = p.slice(0, p.lastIndexOf("/") + 1).replace(/\/$/, "") || "/";
    const g = groups.get(k);
    if (g) g.push(it);
    else groups.set(k, [it]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).flatMap(([, g]) => g);
}
