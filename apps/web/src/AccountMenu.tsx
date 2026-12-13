import * as Dropdown from "@radix-ui/react-dropdown-menu";
import { LogOut } from "lucide-react";
import { useAccount } from "./account";
function accountInitial(username: string) {
  return new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(username)[Symbol.iterator]().next().value?.segment.toLocaleUpperCase() ?? "";
}
export function AccountMenu({ logout, pending }: { logout: () => void; pending: boolean }) {
  const account = useAccount();
  if (!account?.username) return null;
  return (
    <Dropdown.Root>
      <Dropdown.Trigger asChild>
        <button
          className="account-avatar icon-button"
          type="button"
          aria-label={`账户：${account.username}`}
          title={account.username}
        >
          {accountInitial(account.username)}
        </button>
      </Dropdown.Trigger>
      <Dropdown.Portal>
        <Dropdown.Content
          className="account-menu"
          align="end"
          sideOffset={8}
          collisionPadding={12}
        >
          <Dropdown.Label className="account-menu-name">
            {account.username}
          </Dropdown.Label>
          <Dropdown.Separator className="account-menu-divider" />
          <Dropdown.Item
            className="account-menu-item"
            disabled={pending}
            onSelect={logout}
          >
            <LogOut size={16} />
            {pending ? "正在退出…" : "退出登录"}
          </Dropdown.Item>
        </Dropdown.Content>
      </Dropdown.Portal>
    </Dropdown.Root>
  );
}
