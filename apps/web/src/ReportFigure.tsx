import type { Evidence } from "@consensus/contracts";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { api } from "./api";
import { EvidenceRefs } from "./components";
import "./research.css";

export function ReportFigure({
  id,
  taskId,
  evidence,
  onEvidence,
}: {
  id: string;
  taskId?: string;
  evidence: Evidence[];
  onEvidence?: (item: Evidence) => void;
}) {
  const [imageUrl, setImageUrl] = useState<string>();
  const query = useQuery({
    queryKey: ["research-figure", taskId, id],
    enabled: Boolean(taskId),
    staleTime: Infinity,
    retry: 1,
    queryFn: async () => {
      if (!taskId) throw new Error("图表尚未关联研究任务");
      const [figure, image] = await Promise.all([
        api.figure(taskId, id),
        api.figureImage(taskId, id),
      ]);
      return { figure, image };
    },
  });
  useEffect(() => {
    if (!query.data) return;
    const url = URL.createObjectURL(query.data.image);
    setImageUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [query.data]);
  if (!taskId || query.isError)
    return (
      <figure className="report-figure report-figure-unavailable">
        <figcaption>图表暂时无法读取，正文与原始证据仍可查看。</figcaption>
      </figure>
    );
  if (!query.data)
    return (
      <figure className="report-figure">
        <figcaption role="status">正在读取研究图表…</figcaption>
      </figure>
    );
  const figure = query.data.figure;
  return (
    <figure className="report-figure">
      {imageUrl && (
        <img
          src={imageUrl}
          width={figure.width}
          height={figure.height}
          alt={figure.title}
          loading="lazy"
        />
      )}
      <figcaption>
        {imageUrl && (
          <a
            className="text-link report-figure-expand"
            href={imageUrl}
            target="_blank"
            rel="noreferrer"
          >
            查看原始尺寸
          </a>
        )}
        <span>
          期间：{figure.period} · 单位：{figure.unit}
        </span>
        {onEvidence && (
          <EvidenceRefs
            ids={figure.sources.map((source) => source.id)}
            evidence={evidence}
            open={onEvidence}
            label="来源"
          />
        )}
      </figcaption>
      <details className="research-record-details">
        <summary>查看图表数据与计算依据</summary>
        <div className="research-table-scroll">
          <table>
            <thead>
              <tr>
                <th>项目</th>
                <th>数值（{figure.unit}）</th>
                <th>来源</th>
              </tr>
            </thead>
            <tbody>
              {figure.points.map((point) => (
                <tr key={point.label}>
                  <th scope="row">{point.label}</th>
                  <td>{point.value}</td>
                  <td>
                    {onEvidence && (
                      <EvidenceRefs
                        ids={point.evidenceIds}
                        evidence={evidence}
                        open={onEvidence}
                      />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}
