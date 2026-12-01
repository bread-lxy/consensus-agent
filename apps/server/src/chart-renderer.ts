import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Chart, ChartConfiguration } from "chart.js";
import type { ChartData } from "./domain/chart.js";

/** Chart.js is loaded from the installed package. Every browser network request is blocked. */
export async function renderResearchChart(
  data: ChartData,
  options: { dataDir: string; signal?: AbortSignal },
): Promise<{ png: Buffer; width: number; height: number }> {
  options.signal?.throwIfAborted();
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= join(
    options.dataDir,
    "runtime",
    "browsers",
  );
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, timeout: 30000 });
  const abort = () => {
    void browser.close().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    options.signal?.throwIfAborted();
    const page = await browser.newPage({
      viewport: { width: 1080, height: 900 },
      deviceScaleFactor: 1,
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(30000);
    await page.route("**/*", (route) => route.abort());
    await page.setContent(
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>body{margin:0;background:white;color:#25312b;font:15px/1.65 "Microsoft YaHei","Noto Sans CJK SC",sans-serif}main{padding:32px 36px;width:1008px}h1{font-size:23px;margin:0 0 8px}p{margin:0 0 22px;color:#647168}canvas{display:block}footer{font-size:12px;line-height:1.65;border-top:1px solid #e5e9e5;padding-top:14px;margin-top:20px}ol{padding-left:22px;margin:6px 0}li{overflow-wrap:anywhere}</style></head><body><main id="figure"><h1></h1><p id="caption"></p><canvas width="1008" height="520"></canvas><footer>来源<ol></ol></footer></main></body></html>',
    );
    const require = createRequire(import.meta.url);
    await page.addScriptTag({
      path: join(dirname(require.resolve("chart.js")), "chart.umd.js"),
    });
    const config: ChartConfiguration<"bar" | "line"> = {
      type: data.type,
      data: {
        labels: data.points.map((point) => point.label),
        datasets: [
          {
            label: data.unit,
            data: data.points.map((point) => Number(point.value)),
            backgroundColor: "#32755c",
            borderColor: "#164d3e",
            borderWidth: 2,
            tension: 0,
            pointRadius: 3,
          },
        ],
      },
      options: {
        animation: false,
        responsive: false,
        devicePixelRatio: 1,
        plugins: { legend: { display: false } },
        scales: {
          y: { beginAtZero: true, title: { display: true, text: data.unit } },
          x: { ticks: { maxRotation: 45, autoSkip: false } },
        },
      },
    };
    await page.evaluate(
      ({ chart, config }) => {
        const title = document.querySelector("h1"),
          caption = document.querySelector("#caption"),
          list = document.querySelector("ol"),
          canvas = document.querySelector("canvas");
        if (!title || !caption || !list || !canvas)
          throw new Error("Chart document is incomplete");
        title.textContent = chart.title;
        caption.textContent = `期间：${chart.period} · 单位：${chart.unit}`;
        for (const source of chart.sources) {
          const item = document.createElement("li");
          item.textContent = `${source.publisher || source.title} · ${source.title} · ${source.publishedAt || "发布日期未记录"}`;
          list.append(item);
        }
        const Constructor = (window as unknown as { Chart: typeof Chart })
          .Chart;
        new Constructor(canvas, config as ChartConfiguration<"bar" | "line">);
      },
      { chart: data, config },
    );
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    options.signal?.throwIfAborted();
    const figure = page.locator("#figure"),
      bounds = await figure.boundingBox();
    if (!bounds) throw new Error("图表尺寸无法确定");
    return {
      png: await figure.screenshot({ type: "png" }),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    };
  } finally {
    options.signal?.removeEventListener("abort", abort);
    await browser.close().catch(() => undefined);
  }
}
