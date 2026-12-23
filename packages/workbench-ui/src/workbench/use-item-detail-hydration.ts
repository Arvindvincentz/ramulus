import { use, useCallback, useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { TabVisibilityContext } from "../shell/context.ts";

export function useItemDetailHydration(
  itemId: string,
  needsDetail: boolean,
  loadItemDetail?: (itemId: string, signal?: AbortSignal) => Promise<void>,
) {
  const t = useT();
  // Opening a process group may mount dozens of rows. Only active detail
  // readers need to wake up when the user switches tabs.
  const hidden = needsDetail && use(TabVisibilityContext);
  const [loading, setLoading] = useState(false);
  const [settled, setSettled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset hydration status when item changes
  useEffect(() => {
    setLoading(false);
    setSettled(false);
    setError(null);
  }, [itemId]);

  const hasLoader = Boolean(loadItemDetail);
  const loadItemDetailRef = useRef(loadItemDetail);
  loadItemDetailRef.current = loadItemDetail;
  const tRef = useRef(t);
  tRef.current = t;

  // biome-ignore lint/correctness/useExhaustiveDependencies: retrySeq intentionally retriggers on-demand item hydration
  useEffect(() => {
    if (!needsDetail || !hasLoader || hidden) {
      setLoading(false);
      setSettled(false);
      setError(null);
      return;
    }
    const loader = loadItemDetailRef.current;
    if (!loader) return;
    const controller = new AbortController();
    setLoading(true);
    setSettled(false);
    setError(null);
    void loader(itemId, controller.signal)
      .then(() => {
        if (controller.signal.aborted) return;
        setLoading(false);
        setSettled(true);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        const msg = formatUserError(err, tRef.current);
        setError(msg || tRef.current("error.surface"));
        setLoading(false);
        setSettled(true);
      });
    return () => controller.abort();
  }, [hasLoader, hidden, itemId, needsDetail, retrySeq]);

  const retry = useCallback(() => setRetrySeq((n) => n + 1), []);
  const pending = Boolean(needsDetail && loadItemDetail && !error && (loading || !settled));
  return { pending, error, retry };
}
