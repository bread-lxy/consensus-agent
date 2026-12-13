import { useState } from "react";
import { accountStorageKey, useAccount } from "./account";

/** 输入变更时保存；读取失败或浏览器禁用存储时，表单仍然可以使用。 */
export function useDraft<T extends Record<string, string>>(name: string, initial: T) {
  const key = accountStorageKey(useAccount()?.id ?? "anonymous", `draft:${import.meta.env.VITE_API_ORIGIN ?? window.location.origin}:${name}`);
  const [value, setValue] = useState<T>(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
      if (saved && typeof saved === "object") return Object.fromEntries(Object.entries(initial).map(([name, fallback]) => [name,
        typeof (saved as Record<string, unknown>)[name] === "string" ? (saved as Record<string, string>)[name] : fallback])) as T;
    } catch { /* 浏览器存储不可用。 */ }
    return initial;
  });
  const update = (next: T) => { setValue(next); try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* 保留内存中的输入。 */ } };
  const clear = () => { setValue(initial); try { localStorage.removeItem(key); } catch { /* 无需阻止页面跳转。 */ } };
  return [value, update, clear] as const;
}
