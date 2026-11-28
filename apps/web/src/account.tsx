import { createContext, useContext } from "react";
import type { Account } from "./api";
import { requestTarget } from "./connection";

export const AccountContext = createContext<Account | null>(null);
export function useAccount() {
  return useContext(AccountContext);
}
export function accountStorageKey(userId: string, area: string) {
  return `consensus:account:v1:${requestTarget("/api/")}:${userId}:${area}`;
}
export function accountInitial(username: string) {
  return (
    new Intl.Segmenter(undefined, { granularity: "grapheme" })
      .segment(username)
      [Symbol.iterator]()
      .next()
      .value?.segment.toLocaleUpperCase() ?? ""
  );
}
