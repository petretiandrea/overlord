import { useEffect, useState } from "react";

/** The selected tab lives in `?tab=` so a link, a reload and the back button all land on the same tab. */
export function useTabParam<T extends string>(allowed: readonly T[]): [T, (next: T) => void] {
  const read = () => {
    const value = new URLSearchParams(location.search).get("tab");
    return allowed.find((tab) => tab === value) ?? allowed[0];
  };
  const [tab, setTab] = useState<T>(read);
  useEffect(() => {
    const pop = () => setTab(read());
    addEventListener("popstate", pop);
    return () => removeEventListener("popstate", pop);
  }, []);
  return [
    tab,
    (next) => {
      const url = new URL(location.href);
      url.searchParams.set("tab", next);
      history.pushState(null, "", url.pathname + url.search);
      setTab(next);
    },
  ];
}
