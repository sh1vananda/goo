export type EnrichedEntry = {
  watched_at?: string | null;
  raw_title: string;
  cleaned_title: string;
  release_year?: number | null;
  movie?: {
    id: number;
    title: string;
    original_title?: string | null;
    overview?: string | null;
    release_date?: string | null;
    poster_path?: string | null;
  } | null;
  tmdb_url?: string | null;
  poster_url?: string | null;
};

export function releaseYear(value?: string | null) {
  const year = value?.slice(0, 4);
  return year && /^\d{4}$/.test(year) ? year : null;
}

export function entryKey(entry: EnrichedEntry, year: number | string | null = entry.release_year ?? null) {
  return `${entry.cleaned_title.trim().toLowerCase()}|${year ?? ""}`;
}

export function groupHistory(entries: EnrichedEntry[]) {
  const groups = new Map<string, { key: string; entry: EnrichedEntry; watchedAt: string | null }>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const key = entryKey(entry, entry.release_year ?? releaseYear(entry.movie?.release_date));
    const watchedAt = entry.watched_at ?? null;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { key, entry, watchedAt });
    } else if (watchedAt) {
      const current = Date.parse(group.watchedAt ?? "");
      const candidate = Date.parse(watchedAt);
      if (!group.watchedAt || (!Number.isNaN(candidate) && (Number.isNaN(current) || candidate > current))) {
        group.watchedAt = watchedAt;
      }
    }
  }
  return Array.from(groups.values());
}
