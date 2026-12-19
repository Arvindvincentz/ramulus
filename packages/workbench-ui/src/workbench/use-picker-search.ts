import { type RefObject, useCallback, useState } from "react";

/** Keep a bottom-anchored picker's search field still as the results shrink.
 * Measure the unfiltered list once. Its normal CSS max-height and flex shrink
 * still apply when the keyboard appears or the viewport changes. */
export function usePickerSearch(
  listRef: RefObject<HTMLDivElement | null>,
  searchRef: RefObject<HTMLInputElement | null>,
  initialQuery = "",
) {
  const [query, setQuery] = useState(initialQuery);
  const [listHeight, setListHeight] = useState<number>();

  const changeQuery = useCallback(
    (next: string) => {
      if (!next) setListHeight(undefined);
      else if (!query) setListHeight(listRef.current?.offsetHeight || undefined);
      setQuery(next);
    },
    [listRef, query],
  );

  const clearSearch = () => {
    changeQuery("");
    searchRef.current?.focus({ preventScroll: true });
  };

  return { query, changeQuery, clearSearch, listHeight };
}
