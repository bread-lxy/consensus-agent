import { useMutation, useQueryClient } from "@tanstack/react-query";
import { LogOut, Settings } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { accountInitial, useAccount } from "./account";
import { api, type Session } from "./api";
import { ModelSettings } from "./ModelSettings";
import { messageOf } from "./model";
import { DropdownMenu as Dropdown } from "./components/ui/dropdown-menu";
import { IconButton } from "./components/ui/button";

export function AccountMenu() {
  const account = useAccount();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const client = useQueryClient();
  const logout = useMutation({
    mutationFn: api.logout,
    onSuccess: async () => {
      await client.cancelQueries();
      client.setQueryData<Session>(["session"], {
        authenticated: false,
        setupRequired: false,
        user: null,
      });
      client.removeQueries({
        predicate: (query) => query.queryKey[0] !== "session",
      });
    },
    onError: (error) => toast.error(messageOf(error)),
  });
  if (!account?.username) return null;
  return (
    <Dropdown.Root>
      <Dropdown.Trigger asChild>
        <IconButton
          className="account-avatar icon-button"
          type="button"
          aria-label={`账户：${account.username}`}
          title={account.username}
        >
          {accountInitial(account.username)}
        </IconButton>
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
            onSelect={() => setSettingsOpen(true)}
          >
            <Settings size={16} />
            模型设置
          </Dropdown.Item>
          <Dropdown.Item
            className="account-menu-item"
            disabled={logout.isPending}
            onSelect={() => logout.mutate()}
          >
            <LogOut size={16} />
            {logout.isPending ? "正在退出…" : "退出登录"}
          </Dropdown.Item>
        </Dropdown.Content>
      </Dropdown.Portal>
      <ModelSettings open={settingsOpen} onOpenChange={setSettingsOpen} />
    </Dropdown.Root>
  );
}
