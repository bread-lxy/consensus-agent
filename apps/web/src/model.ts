export const messageOf = (error: unknown) => error instanceof Error ? error.message : "操作未能完成，请重试。";
export function localDateTime() {
  const date = new Date(), pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
export function informationCutoff(value: string) {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error("请填写有效的信息截止时间。");
  return date.toISOString();
}
export const statusLabels: Record<string, string> = { running: "研究中", waiting_user: "等待你的回复", completed: "已完成", failed: "发生错误", cancelled: "已停止", interrupted: "已中断", pending: "等待处理", approved: "已批准", rejected: "已拒绝", expired: "已过期", unknown: "状态待确认" };
