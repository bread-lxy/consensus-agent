import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Preferences as UserPreferences } from "@consensus/web-client";
import { client } from "./api";
import { ErrorNotice, Loading } from "./components";
import { messageOf } from "./model";
export { ModelSettings } from "./ModelSettings";

export function Preferences() {
  const value = useQuery({ queryKey: ["preferences"], queryFn: () => client.preferences() });
  return <section className="pi-page pi-form-page"><span className="eyebrow">个人设置</span><h1>表达偏好</h1><p className="muted">偏好随账户保存，在后续研究请求中使用。</p>{value.isPending ? <Loading /> : value.isError ? <ErrorNotice message={messageOf(value.error)} /> : <PreferenceForm value={value.data} />}</section>;
}
function PreferenceForm({ value }: { value: UserPreferences }) {
  const [draft, setDraft] = useState(value), queries = useQueryClient();
  const save = useMutation({ mutationFn: () => client.savePreferences(draft), onSuccess: result => queries.setQueryData(["preferences"], result) });
  return <form className="form-stack" onSubmit={event => { event.preventDefault(); save.mutate(); }}>{([['language', '语言'], ['detail', '详细程度'], ['format', '输出格式']] as const).map(([key, label]) => <label className="field" key={key}>{label}<textarea maxLength={500} value={draft[key] ?? ""} onChange={event => setDraft({ ...draft, [key]: event.target.value })} /></label>)}{save.isError && <ErrorNotice message={messageOf(save.error)} />}{save.isSuccess && <p role="status">已保存</p>}<button className="button button-primary" disabled={save.isPending}>保存偏好</button></form>;
}
