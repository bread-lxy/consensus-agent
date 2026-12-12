import { MIMEType } from "node:util";
import { JSDOM } from "jsdom";
import { Readability } from "@mozilla/readability";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import type { ParseRequest, ParsedSource, PageImage } from "./parse.js";

const MAX_TEXT = 2_000_000;

async function parse(request: ParseRequest): Promise<ParsedSource | PageImage> {
  const mediaType = request.contentType.split(";")[0]!.trim().toLowerCase();
  const header = new TextDecoder().decode(request.bytes.slice(0, 5));
  if (mediaType === "application/pdf" || header === "%PDF-") {
    const { PDFParse } = await import("pdf-parse");
    const parser = new PDFParse({ data: request.bytes, isEvalSupported: false, useWorkerFetch: false, maxImageSize: 16_000_000, canvasMaxAreaInBytes: 32 * 1024 * 1024 });
    try {
      const info = await parser.getInfo();
      if (info.total > 500) throw new Error("PDF 超过 500 页，请选择分卷文件。");
      if (request.page !== undefined) {
        if (request.page > info.total) throw new Error(`PDF 只有 ${info.total} 页，请使用有效的物理页码。`);
        const dimensions = (await parser.getInfo({ parsePageInfo: true, partial: [request.page] })).pages[0]!;
        const scale = Math.min(1400 / dimensions.width, 2200 / dimensions.height);
        const result = await parser.getScreenshot({ partial: [request.page], scale, imageDataUrl: false });
        const page = result.pages[0];
        if (!page || page.data.length > 5 * 1024 * 1024) throw new Error("PDF 原页无法生成大小合适的图像。");
        return { data: page.data, width: page.width, height: page.height };
      }
      const result = await parser.getText({ pageJoiner: "", parseHyperlinks: true });
      if (result.text.length > MAX_TEXT) throw new Error("提取正文超过 200 万字符，请选择分卷文件。");
      const emptyPages = result.pages.filter(page => !page.text.trim()).map(page => page.num);
      return {
        title: String(info.info?.Title || new URL(request.url).pathname.split("/").pop() || "PDF 文档").slice(0, 300),
        text: result.pages.map(page => page.text).join("\n"), mediaType: "application/pdf", method: "pdf-parse",
        pages: result.pages.map(page => ({ page: page.num, text: page.text })),
        warnings: ["页码为 PDF 物理页码，从 1 开始。表格文本提取可能改变阅读顺序；关键数值请使用 view_pdf_page 核查。",
          ...(emptyPages.length ? [`以下页面没有可提取文字，可能为扫描件：${emptyPages.slice(0, 30).join(", ")}。请使用 view_pdf_page 阅读原页。`] : [])],
      };
    } finally { await parser.destroy(); }
  }
  if (mediaType === "text/html" || mediaType === "application/xhtml+xml") {
    // 不启用 runScripts 或 resources，网页脚本和子资源不会在解析时执行或加载。
    const dom = new JSDOM(Buffer.from(request.bytes), { url: request.url, contentType: request.contentType });
    try {
      const original = dom.window.document;
      const article = new Readability(original.cloneNode(true) as Document, { maxElemsToParse: 100_000 }).parse();
      const markdown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
      markdown.use(gfm);
      markdown.remove(["script", "style", "noscript", "iframe", "form"]);
      // 保留绝对链接，供 Agent 继续追溯披露、附件和原始出处。
      const body = new JSDOM(article?.content || original.body.innerHTML, { url: request.url });
      let text: string;
      try {
        body.window.document.querySelectorAll("a[href]").forEach(anchor => {
          const href = (anchor as HTMLAnchorElement).href;
          if (/^https?:/.test(href)) anchor.setAttribute("href", href);
          else anchor.removeAttribute("href");
        });
        text = markdown.turndown(body.window.document.body.innerHTML);
      } finally { body.window.close(); }
      if (!text.trim()) throw new Error("网页没有可读取正文，可能依赖脚本、登录或访问验证。");
      if (text.length > MAX_TEXT) throw new Error("网页正文超过 200 万字符，请选择更具体的资料页面。");
      return {
        title: article?.title || original.title || new URL(request.url).hostname,
        text, mediaType: "text/markdown", method: article ? "readability+turndown" : "html-body+turndown",
        author: article?.byline || undefined, publishedAt: article?.publishedTime || undefined,
        warnings: ["静态网页正文，未执行网页脚本。发布时间来自网页元数据，尚未独立核实。",
          ...(!article || text.length < 200 ? ["正文较少或未识别出主要文章，请核查是否为导航、访问验证或动态页面。"] : [])],
      };
    } finally { dom.window.close(); }
  }
  if (mediaType.startsWith("text/") || ["application/json", "application/xml", "application/csv", "application/geo+json"].includes(mediaType)) {
    const charset = new MIMEType(request.contentType).params.get("charset") ?? "utf-8";
    const text = new TextDecoder(charset).decode(request.bytes);
    if (text.length > MAX_TEXT) throw new Error("文本超过 200 万字符，请缩小数据范围。");
    return { title: new URL(request.url).pathname.split("/").pop() || "文本数据", text, mediaType, method: "text", warnings: [] };
  }
  throw new Error("此文件类型暂不支持正文解析。请提供 HTML、PDF、文本、CSV 或 JSON 版本。");
}

process.once("message", async (request: ParseRequest) => {
  try { process.send!({ result: await parse(request) }); }
  catch (error) {
    // 只公开本文件生成的诊断；第三方解析器异常可能包含原文或运行路径。
    const message = error instanceof Error && /^(PDF |提取正文|网页|正文|文本|此文件类型)/.test(error.message)
      ? error.message : "文件无法解析，可能已损坏、加密或格式不受支持。";
    process.send!({ error: message });
  }
});
