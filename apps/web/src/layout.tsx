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
  const mobile = useMedia("(max-width: 900px)");
  const key = useSizeKey("sidebar");
  const [initialWidth] = useState(() => readSize(key, 228, 192, 320));
  const panel = usePanelRef();
  const desktopWidth = useRef(initialWidth);
  useEffect(() => {
    panel.current?.resize(mobile ? 116 : desktopWidth.current);
  }, [mobile, panel]);
  return (
    <Group
      className="shell-panels"
      orientation={mobile ? "vertical" : "horizontal"}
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
        panelRef={panel}
        className="shell-navigation"
        defaultSize={mobile ? 116 : initialWidth}
        minSize={mobile ? 116 : 192}
        maxSize={mobile ? 116 : 320}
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
      <Panel id="main" minSize={0} className="shell-content">
        {children}
      </Panel>
    </Group>
  );
}

export function ResearchLayout({
  toolbar,
  details,
  children,
  artifact,
}: {
  toolbar: (expanded: boolean, toggle: () => void) => ReactNode;
  details: ReactNode;
  children: ReactNode;
  artifact: ReactNode;
}) {
  const mobile = useMedia("(max-width: 900px)");
  const narrow = useMedia("(max-width: 1049px)");
  const detailsKey = useSizeKey("details-height");
  const splitKey = useSizeKey("conversation-width");
  const [expanded, setExpanded] = useState(false);
  const height = useRef(readSize(detailsKey, 160, 112, 480));
  const [initialSplit] = useState(() => readSize(splitKey, 48, 20, 80));
  const detailsPanel = usePanelRef();
  const conversationPanel = usePanelRef();
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWidth(entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  const overlay = narrow || (width > 0 && width < 780);
  const hasSplit = Boolean(artifact) && !overlay;
  const previousSplit = useRef(hasSplit);
  useEffect(() => {
    if (hasSplit && !previousSplit.current)
      conversationPanel.current?.resize(`${readSize(splitKey, 48, 20, 80)}%`);
    previousSplit.current = hasSplit;
  }, [hasSplit, splitKey, conversationPanel]);
  const toggle = () => {
    if (expanded) detailsPanel.current?.collapse();
    else detailsPanel.current?.resize(height.current);
  };
  return (
    <>
      {toolbar(expanded, toggle)}
      <Group
        orientation="vertical"
        className="research-panels"
        disabled={mobile}
        onLayoutChanged={(_layout, meta) => {
          const size = detailsPanel.current?.getSize().inPixels ?? 0;
          if (size >= 112 && meta.isUserInteraction) {
            height.current = size;
            saveSize(detailsKey, size);
          }
        }}
      >
        <Panel
          id="research-details"
          className="research-details-panel"
          panelRef={detailsPanel}
          collapsible
          collapsedSize={0}
          collapsedThreshold={24}
          minSize={112}
          maxSize="40%"
          defaultSize={0}
          groupResizeBehavior="preserve-pixel-size"
          onResize={(size) => setExpanded(size.inPixels > 1)}
        >
          <section
            id="research-details-content"
            className="research-details-content"
            aria-hidden={!expanded}
          >
            {details}
          </section>
        </Panel>
        <Separator
          disabled={mobile}
          className="resize-handle resize-vertical details-resize"
          aria-label="调整研究详情高度"
          title="向下拖动展开详情；双击折叠"
          onDoubleClick={() => {
            height.current = 160;
            saveSize(detailsKey, 160);
            detailsPanel.current?.collapse();
          }}
        />
        <Panel
          id="research-body"
          minSize={mobile ? 160 : 220}
          className="research-body"
        >
          <Group
            className={`collaboration-workspace ${overlay ? "artifact-overlay" : ""}`}
            elementRef={setElement}
            onLayoutChanged={(_layout, meta) => {
              if (
                hasSplit &&
                meta.isUserInteraction &&
                conversationPanel.current
              )
                saveSize(
                  splitKey,
                  conversationPanel.current.getSize().asPercentage,
                );
            }}
          >
            <Panel
              id="conversation"
              panelRef={conversationPanel}
              className="conversation-region"
              minSize={hasSplit ? 360 : 0}
              defaultSize={hasSplit ? `${initialSplit}%` : "100%"}
            >
              {children}
            </Panel>
            {artifact && (
              <Separator
                disabled={overlay}
                className="resize-handle resize-horizontal artifact-resize"
                aria-label="调整对话与成果宽度"
                title="拖动调整宽度；双击恢复默认"
                onDoubleClick={() => {
                  conversationPanel.current?.resize("48%");
                  saveSize(splitKey, 48);
                }}
              />
            )}
            {artifact && (
              <Panel
                id="artifacts"
                className="artifact-region"
                minSize={overlay ? 0 : 400}
                maxSize={overlay ? 0 : "100%"}
                defaultSize={overlay ? 0 : `${100 - initialSplit}%`}
              >
                {artifact}
              </Panel>
            )}
          </Group>
        </Panel>
      </Group>
    </>
  );
}
