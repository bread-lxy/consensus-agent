// @vitest-environment jsdom
import "./test/setup";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { AccountContext, accountInitial, accountStorageKey } from "./account";
import { useDraftKey, useStoredDraft } from "./conversation";

function Draft() {
  const key = useDraftKey();
  const [value] = useStoredDraft(key("task", "composer"), "");
  return <input aria-label="草稿" readOnly value={value} />;
}
beforeEach(() => localStorage.clear());
describe("account browser state", () => {
  it("uses the first complete character for Chinese and combining sequences", () => {
    expect(accountInitial("𠮷田研究员")).toBe("𠮷");
    expect(accountInitial("e\u0301mile")).toBe("E\u0301");
  });
  it("inherits old drafts only for the migrated account and saves the new account key", () => {
    localStorage.setItem(
      "consensus:conversation:v1:/api/:task:composer",
      JSON.stringify("原账号草稿"),
    );
    const view = render(
      <AccountContext.Provider
        value={{ id: "new", username: "新研究员", legacy: false }}
      >
        <Draft />
      </AccountContext.Provider>,
    );
    expect(screen.getByLabelText("草稿")).toHaveValue("");
    view.rerender(
      <AccountContext.Provider
        value={{ id: "original", username: "原研究员", legacy: true }}
      >
        <Draft />
      </AccountContext.Provider>,
    );
    expect(screen.getByLabelText("草稿")).toHaveValue("原账号草稿");
    expect(
      localStorage.getItem(
        accountStorageKey("original", "conversation:task:composer"),
      ),
    ).toBe(JSON.stringify("原账号草稿"));
    view.rerender(
      <AccountContext.Provider
        value={{ id: "new", username: "新研究员", legacy: false }}
      >
        <Draft />
      </AccountContext.Provider>,
    );
    expect(screen.getByLabelText("草稿")).toHaveValue("");
  });
});
