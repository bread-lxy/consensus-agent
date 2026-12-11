export const messageOf = (error: unknown) => error instanceof Error ? error.message : "操作未能完成，请重试。";
export const statusLabels: Record<string, string> = { running: "研究中", completed: "已完成", failed: "发生错误", cancelled: "已停止", interrupted: "已中断", pending: "等待处理", approved: "已批准", rejected: "已拒绝", expired: "已过期", unknown: "状态待确认" };
