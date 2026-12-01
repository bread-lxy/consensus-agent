import type { ResearchBundle } from "@consensus/contracts";
import MarkdownIt from "markdown-it";
import type { FigureExport } from "./domain/chart.js";
import { exportMarkdown } from "./report-markdown.js";

const markdown = new MarkdownIt({
  html: false,
  linkify: false,
  typographer: false,
});
export function reportDocument(
  bundle: ResearchBundle,
  figures: FigureExport[] = [],
): string {
  return (
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>@page{size:A4;margin:20mm}body{font:11pt/1.75 "Microsoft YaHei","Noto Sans CJK SC",sans-serif;color:#182823}h1{font-size:22pt}h2{font-size:16pt;margin-top:1.4em}h3{font-size:13pt}a{color:#256555;overflow-wrap:anywhere}table{border-collapse:collapse;width:100%;font-size:9pt}td,th{border:1px solid #b8c5bf;padding:6px;text-align:left}pre{white-space:pre-wrap}img{max-width:100%}</style></head><body>' +
    markdown.render(exportMarkdown(bundle, figures)) +
    "</body></html>"
  );
}
export async function exportReportPdf(
  bundle: ResearchBundle,
  dataDir: string,
  figures: FigureExport[] = [],
): Promise<Buffer> {
  // Production images provision Chromium at a stable image path. Keep that
  // setting across Render restarts and only use DATA_DIR for local installs.
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= dataDir + "/runtime/browsers";
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    // Export must not fetch URLs embedded in untrusted report content.
    await page.route("**/*", (route) => route.abort());
    await page.setContent(reportDocument(bundle, figures), {
      waitUntil: "domcontentloaded",
    });
    await page.evaluate(() =>
      Promise.all(
        Array.from(document.images, (image) =>
          image.decode().catch(() => undefined),
        ),
      ),
    );
    return await page.pdf({
      format: "A4",
      printBackground: true,
      displayHeaderFooter: true,
      headerTemplate: "<span></span>",
      footerTemplate:
        '<div style="font-size:8px;width:100%;text-align:center;color:#66736c"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    });
  } finally {
    await browser.close();
  }
}
