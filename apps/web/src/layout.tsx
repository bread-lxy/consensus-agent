import { ChevronDown } from "lucide-react";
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
    if (!mobile) panel.current?.resize(desktopWidth.current);
  }, [mobile, panel]);
  if (mobile) {
    return (
      <div className="shell-panels shell-mobile">
        <div className="shell-navigation">{sidebar}</div>
        <div className="shell-content">{children}</div>
      </div>
    );
  }
  return (
    <Group
      className="shell-panels"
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
        panelRef={panel}
        className="shell-navigation"
        defaultSize={desktopWidth.current}
        minSize={192}
        maxSize={320}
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
  toolbar: (details: ReactNode) => ReactNode;
  details: ReactNode;
  children: ReactNode;
  artifact: ReactNode;
}) {
  const narrow = useMedia("(max-width: 1049px)");
  const splitKey = useSizeKey("conversation-width");
  const compactHeader = useMedia("(max-width: 900px), (max-height: 760px)");
  const [expanded, setExpanded] = useState(!compactHeader);
  useEffect(() => setExpanded(!compactHeader), [compactHeader]);
  const [initialSplit] = useState(() => readSize(splitKey, 48, 20, 80));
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
  const detailsSection = (
    <section className="research-details-section">
      <button
        type="button"
        className="research-details-toggle"
        aria-expanded={expanded}
        aria-controls="research-details-content"
        onClick={() => setExpanded((value) => !value)}
      >
        <ChevronDown
          size={17}
          aria-hidden="true"
          className={expanded ? "chevron-expanded" : ""}
        />
        <span>研究详情</span>
        <span className="research-details-summary" aria-hidden="true">
          研究问题 · 截止时间 · 研究策略
        </span>
      </button>
      <div
        id="research-details-content"
        className="research-details-content"
        aria-hidden={!expanded}
        hidden={!expanded}
      >
        {details}
      </div>
    </section>
  );
  return (
    <>
      {toolbar(detailsSection)}
      <div className="research-body">
        <Group
          className={`collaboration-workspace ${overlay ? "artifact-overlay" : ""}`}
          elementRef={setElement}
          onLayoutChanged={(_layout, meta) => {
            if (hasSplit && meta.isUserInteraction && conversationPanel.current)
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
      </div>
    </>
  );
}
