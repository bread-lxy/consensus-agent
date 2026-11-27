function fail(message, code) {
  throw Object.assign(new Error(message), { code });
}
function publishedDate(value) {
  if (!value?.trim()) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
function publicationMetadata(document) {
  const candidates = [];
  const add = (field, raw, eligible = true) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    candidates.push({ field, raw, normalized: publishedDate(raw), eligible });
  };
  for (const [attribute, value] of [
    ["property", "article:published_time"],
    ["property", "og:published_time"],
    ["itemprop", "datePublished"],
    ["name", "pubdate"],
    ["name", "publishdate"],
    ["name", "date"],
    ["name", "DC.date.issued"],
    ["name", "DCTERMS.issued"],
    ["name", "citation_publication_date"],
    ["name", "parsely-pub-date"],
  ]) {
    const selector = "meta[" + attribute + '="' + value + '" i]';
    for (const element of document.querySelectorAll(selector))
      add(selector, element.getAttribute("content"));
  }
  let malformedJsonLd = 0;
  let visited = 0;
  const visit = (value, path, depth) => {
    if (
      depth > 16 ||
      ++visited > 5000 ||
      value === null ||
      typeof value !== "object"
    )
      return;
    if (Array.isArray(value)) {
      value.forEach((entry, index) => {
        visit(entry, path + "[" + index + "]", depth + 1);
      });
      return;
    }
    if (typeof value.datePublished === "string") {
      const entityUrl =
        typeof value.url === "string"
          ? value.url
          : typeof value["@id"] === "string"
            ? value["@id"]
            : undefined;
      let sameDocument = true;
      if (entityUrl) {
        try {
          const actual = new URL(entityUrl, document.URL),
            current = new URL(document.URL);
          actual.hash = "";
          current.hash = "";
          sameDocument =
            actual.href.replace(/\/$/, "") === current.href.replace(/\/$/, "");
        } catch {
          sameDocument = false;
        }
      }
      add(path + ".datePublished", value.datePublished, sameDocument);
    }
    for (const [key, child] of Object.entries(value))
      if (key !== "datePublished") visit(child, path + "." + key, depth + 1);
  };
  [...document.querySelectorAll('script[type="application/ld+json"]')].forEach(
    (element, index) => {
      try {
        visit(
          JSON.parse(element.textContent ?? ""),
          "jsonld[" + index + "]",
          0,
        );
      } catch {
        malformedJsonLd += 1;
      }
    },
  );
  for (const element of document.querySelectorAll("time[datetime]")) {
    const explicit =
      element.hasAttribute("pubdate") ||
      element.getAttribute("itemprop") === "datePublished";
    add(
      explicit ? "time[datePublished|pubdate]@datetime" : "time@datetime",
      element.getAttribute("datetime"),
      explicit,
    );
  }
  const dates = candidates.filter(
    (candidate) => candidate.eligible && candidate.normalized,
  );
  const conflict =
    new Set(dates.map((candidate) => candidate.normalized.slice(0, 10))).size >
    1;
  const selected = conflict ? undefined : dates[0];
  return {
    publishedAt: selected?.normalized ?? null,
    publicationDateField: selected?.field ?? null,
    publicationDateRaw: selected?.raw ?? null,
    publicationDateCandidates: candidates,
    publicationDateConflict: conflict,
    publicationDateBasis: {
      method: "publisher-metadata",
      field: selected?.field ?? null,
      raw: selected?.raw ?? null,
      candidates,
      conflictingDates: conflict,
      requiresSemanticReview: true,
    },
    malformedJsonLd,
  };
}

async function parse(source) {
  const bytes = Buffer.from(source.bytes);
  const hostname = new URL(source.url).hostname;
  const mediaType = source.contentType.split(";")[0]?.trim();
  if (mediaType === "application/pdf") {
    if (!bytes.subarray(0, 1024).includes(Buffer.from("%PDF-")))
      fail("来源声明为 PDF，但文件头无效", "INVALID_PDF");
    const { PDFParse } = await import("pdf-parse");
    const parser = new PDFParse({
      data: new Uint8Array(bytes),
      useSystemFonts: false,
      isEvalSupported: false,
    });
    try {
      const result = await parser.getText();
      const content = result.text.trim();
      if (!content) fail("PDF 没有可提取文本，可能需要 OCR", "EMPTY_CONTENT");
      const filename =
        new URL(source.url).pathname.split("/").at(-1) || hostname;
      let title = filename;
      try {
        title = decodeURIComponent(filename);
      } catch {
        /* Preserve the original path for invalid escape sequences. */
      }
      return {
        title,
        publisher: hostname,
        publishedAt: null,
        content,
        kind: "pdf",
        metadata: {
          pages: result.total,
          extraction: "pdf-parse",
          requiresOcr: false,
        },
      };
    } finally {
      await parser.destroy();
    }
  }
  if (
    mediaType === "application/json" ||
    mediaType === "text/json" ||
    mediaType?.endsWith("+json")
  ) {
    let content;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
    } catch {
      fail("JSON 数据必须使用有效的 UTF-8 编码", "INVALID_JSON");
    }
    let value;
    try {
      value = JSON.parse(content);
    } catch {
      fail("来源包含无效 JSON", "INVALID_JSON");
    }
    // Preserve original JSON numeric literals: serializing parsed numbers can round integers above 2^53.
    return {
      title: new URL(source.url).pathname.split("/").at(-1) || hostname,
      publisher: hostname,
      publishedAt: null,
      content,
      kind: "data",
      metadata: {
        extraction: "JSON.parse",
        format: "json",
        jsonType: Array.isArray(value)
          ? "array"
          : value === null
            ? "null"
            : typeof value,
        recordCount: Array.isArray(value) ? value.length : null,
      },
    };
  }
  if (mediaType === "text/csv" || mediaType === "application/csv") {
    const { parse: parseCsv } = await import("csv-parse/sync");
    const charset =
      source.contentType.match(/charset\s*=\s*["']?([^;"'\s]+)/i)?.[1] ??
      "utf8";
    const rows = parseCsv(bytes, {
      bom: true,
      encoding: charset,
      columns: false,
      cast: false,
      skip_empty_lines: true,
      max_record_size: 1024 * 1024,
    });
    if (!rows.length) fail("CSV 没有数据记录", "EMPTY_CONTENT");
    return {
      title: new URL(source.url).pathname.split("/").at(-1) || hostname,
      publisher: hostname,
      publishedAt: null,
      content: JSON.stringify(rows),
      kind: "data",
      metadata: {
        extraction: "csv-parse",
        format: "csv",
        recordCount: rows.length,
        columnCount: rows[0].length,
        valuesRemainStrings: true,
      },
    };
  }

  if (mediaType === "text/plain") {
    const charset =
      source.contentType.match(/charset\s*=\s*["']?([^;"'\s]+)/i)?.[1] ??
      "utf-8";
    let content;
    try {
      content = new TextDecoder(charset).decode(bytes).trim();
    } catch {
      fail("文本使用不受支持的编码", "UNSUPPORTED_CHARSET");
    }
    if (!content) fail("来源没有可提取正文", "EMPTY_CONTENT");
    return {
      title: hostname,
      publisher: hostname,
      publishedAt: null,
      content,
      kind: "web",
      metadata: { extraction: "text", charset },
    };
  }
  // Text and structured-data paths do not need to load the HTML parser.
  const [{ Readability }, { JSDOM }] = await Promise.all([
    import("@mozilla/readability"),
    import("jsdom"),
  ]);
  const dom = new JSDOM(bytes, {
    url: source.url,
    contentType: source.contentType,
  });
  try {
    const document = dom.window.document;
    const publication = publicationMetadata(document);
    const siteName = document
      .querySelector('meta[property="og:site_name"]')
      ?.getAttribute("content");
    const title = document.title;
    const article = new Readability(document).parse();
    const content = article?.textContent?.trim() ?? "";
    if (!content) fail("网页没有可提取的正文", "EMPTY_CONTENT");
    return {
      title: article?.title?.trim() || title || hostname,
      publisher: siteName?.trim() || article?.siteName?.trim() || hostname,
      publishedAt: publication.publishedAt,
      content,
      kind: "web",
      metadata: {
        ...publication,
        extraction: "readability",
        author: article?.byline ?? null,
        excerpt: article?.excerpt ?? null,
        language: article?.lang ?? null,
        length: content.length,
      },
    };
  } finally {
    dom.window.close();
  }
}
process.once("message", async (source) => {
  try {
    const document = await parse(source);
    if (document.content.length > 2_000_000)
      fail(
        "来源正文超过解析上限，请选择更小的公开文档",
        "SOURCE_TEXT_TOO_LARGE",
      );
    process.send({ ok: true, document }, () => process.exit(0));
  } catch (error) {
    process.send(
      {
        ok: false,
        error: {
          message: error instanceof Error ? error.message : "来源解析失败",
          code: error?.code ?? "PARSE_FAILED",
        },
      },
      () => process.exit(0),
    );
  }
});
