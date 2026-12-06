import { useCallback, useEffect, useRef } from "react";
import { useIsFocused } from "@react-navigation/native";
import { useQueryClient, type Query, type QueryKey } from "@tanstack/react-query";

type Interval = number | false;

/**
 * A `refetchInterval` that only polls while this screen is the one in front.
 *
 * Tabs and stacked screens stay mounted after you leave them, and React Query
 * keeps their timers running, so without this every staff tab polls at once
 * and the radio never gets to sleep. Leaving the screen stops its polling;
 * coming back refetches straight away if the data is older than one interval,
 * so returning to a screen never shows data that missed a poll.
 *
 * The app being in the background is handled once for every query in
 * app/_layout.tsx (focusManager).
 */
export function useFocusedPolling<TQuery extends Query<any, any, any, any>>(
  queryKey: QueryKey,
  interval: Interval | ((query: TQuery) => Interval)
): (query: TQuery) => Interval {
  const queryClient = useQueryClient();
  const isFocused = useIsFocused();
  const focusedRef = useRef(isFocused);
  focusedRef.current = isFocused;
  const intervalRef = useRef(interval);
  intervalRef.current = interval;
  const keyRef = useRef(queryKey);
  keyRef.current = queryKey;

  const wasFocused = useRef(isFocused);
  useEffect(() => {
    const regained = isFocused && !wasFocused.current;
    wasFocused.current = isFocused;
    if (!regained) return;
    const query = queryClient.getQueryCache().find({ queryKey: keyRef.current, exact: true });
    if (!query) return;
    const value = intervalRef.current;
    const every = typeof value === "function" ? value(query as TQuery) : value;
    if (every === false) return;
    if (Date.now() - query.state.dataUpdatedAt >= every) {
      void queryClient.refetchQueries({ queryKey: keyRef.current, exact: true, type: "active" });
    }
  }, [isFocused, queryClient]);

  return useCallback((query: TQuery) => {
    if (!focusedRef.current) return false;
    const value = intervalRef.current;
    return typeof value === "function" ? value(query) : value;
  }, []);
}
