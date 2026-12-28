export const fileSortOptions = {
  name: "Name (A–Z)",
  nameDesc: "Name (Z–A)",
  newest: "Modified (newest first)",
  oldest: "Modified (oldest first)",
  largest: "Size (largest first)",
  smallest: "Size (smallest first)",
};

export type FileSort = keyof typeof fileSortOptions;
type Entry = { name: string; type?: string; size?: number; modifiedAt?: string };

const names = new Intl.Collator(undefined, { numeric: true });

/** Sort a single directory without mutating the entries cached by the file tree. */
export function orderEntries<T extends Entry>(entries: T[], sort: FileSort): T[] {
  const byDate = sort === "newest" || sort === "oldest";
  const bySize = sort === "largest" || sort === "smallest";
  const direction = sort === "oldest" || sort === "smallest" ? 1 : -1;
  return [...entries].sort((a, b) => {
    const folder = a.type === "directory";
    if (folder !== (b.type === "directory")) return folder ? -1 : 1;
    if (byDate || (bySize && !folder)) {
      const left = byDate ? Date.parse(a.modifiedAt ?? "") : a.size ?? NaN;
      const right = byDate ? Date.parse(b.modifiedAt ?? "") : b.size ?? NaN;
      // A missing timestamp or size belongs at the end in either direction.
      if (Number.isFinite(left) !== Number.isFinite(right)) return Number.isFinite(left) ? -1 : 1;
      if (Number.isFinite(left) && left !== right) return direction * (left - right);
    }
    return names.compare(a.name, b.name) * (sort === "nameDesc" ? -1 : 1);
  });
}

export function directoryContents<T extends Entry>(entries: T[], query: string, sort: FileSort) {
  const needle = query.trim().toLowerCase();
  const matches = needle ? entries.filter(item => item.name.toLowerCase().includes(needle)) : entries;
  const ordered = orderEntries(matches, sort);
  const folders = ordered.filter(item => item.type === "directory");
  return { ordered, folders, files: ordered.slice(folders.length) };
}
