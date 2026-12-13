import { type ReactNode, useEffect, useRef, useState } from "react";
import { Group, Panel, Separator, usePanelRef } from "react-resizable-panels";
import { accountStorageKey, useAccount } from "./account";

function readSize(key: string, fallback: number, min: number, max: number) {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    return typeof value === "number" && Number.isFinite(value)
      ? Math.min(max, Math.max(min, value))
      : fallback;
  } catch {
    return fallback;
  }
}
function saveSize(key: string, value: number) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Layout remains usable without storage. */
  }
}
function useSizeKey(area: string) {
  return accountStorageKey(useAccount()?.id ?? "anonymous", `layout:${area}`);
}
export function ResearchLayout({ conversation, result, open }: { conversation: ReactNode; result: ReactNode; open: boolean }) {
  const mobile = useMedia("screen and (max-width: 1100px)"), key = useSizeKey("research");
  const panel = usePanelRef();
  const [initial] = useState(() => readSize(key, 52, 30, 75));
  if (mobile) return <div className="pi-research-workspace"><div className="pi-conversation">{conversation}</div>{open && <aside className="pi-result-overlay pi-output">{result}</aside>}</div>;
  return <Group orientation="horizontal" className="pi-research-workspace" onLayoutChanged={(_layout, meta) => { if (meta.isUserInteraction && panel.current) saveSize(key, panel.current.getSize().asPercentage); }}>
    <Panel id="conversation" panelRef={panel} className="pi-conversation" defaultSize={`${initial}%`} minSize="30%">{conversation}</Panel>
    {open && <><Separator className="resize-handle resize-horizontal" aria-label="调整对话和结果宽度" title="拖动调整宽度；双击恢复默认" onDoubleClick={() => { panel.current?.resize("52%"); saveSize(key, 52); }} /><Panel id="results" minSize="25%" className="pi-output">{result}</Panel></>}
  </Group>;
}
export function useMedia(query: string) {
  const [matches, setMatches] = useState(
    () => window.matchMedia?.(query).matches ?? false,
  );
  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return;
    const change = () => setMatches(media.matches);
    change();
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, [query]);
  return matches;
}

export function ShellLayout({
  sidebar,
  children,
}: {
  sidebar: ReactNode;
  children: ReactNode;
}) {
  const mobile = useMedia("screen and (max-width: 900px)");
  const key = useSizeKey("sidebar");
  const [initialWidth] = useState(() => readSize(key, 228, 192, 320));
  const panel = usePanelRef();
  const desktopWidth = useRef(initialWidth);
  useEffect(() => {
    if (!mobile) panel.current?.resize(desktopWidth.current);
  }, [mobile, panel]);
  return (
    <Group
      className={`shell-panels ${mobile ? "shell-mobile" : ""}`}
      style={{ height: "100dvh" }}
      orientation="horizontal"
      disabled={mobile}
      onLayoutChanged={(_layout, meta) => {
        if (!mobile && meta.isUserInteraction && panel.current) {
          desktopWidth.current = panel.current.getSize().inPixels;
          saveSize(key, desktopWidth.current);
        }
      }}
    >
      <Panel
        id="navigation"
        data-shell-panel="navigation"
        panelRef={panel}
        className="shell-navigation"
        defaultSize={desktopWidth.current}
        minSize={mobile ? 0 : 192}
        maxSize={mobile ? "100%" : 320}
        groupResizeBehavior="preserve-pixel-size"
      >
        {sidebar}
      </Panel>
      <Separator
        className="resize-handle resize-horizontal sidebar-resize"
        disabled={mobile}
        aria-label="调整导航宽度"
        title="拖动调整导航宽度；双击恢复默认"
        onDoubleClick={() => {
          desktopWidth.current = 228;
          panel.current?.resize(228);
          saveSize(key, 228);
        }}
      />
      <Panel
        id="main"
        data-shell-panel="main"
        minSize={0}
        className="shell-content"
      >
        {children}
      </Panel>
    </Group>
  );
}
