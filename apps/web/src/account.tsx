import { createContext, useContext } from "react";
import type { Account } from "@consensus/web-client";
export const AccountContext = createContext<Account | null>(null);
export const useAccount = () => useContext(AccountContext);
export const accountStorageKey = (id: string, name: string) => `consensus:${import.meta.env.BASE_URL}:${id}:${name}`;
