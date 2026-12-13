import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { AgentActivityNetwork } from "./AgentActivityNetwork";
import { projectPiNetwork, type PiNetworkInput } from "./activity-network-model";
import { client } from "./api";

export function PiActivityNetwork({ openTool, ...input }: Omit<PiNetworkInput, "sections"> & { openTool: (id: string) => void }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const result = useQuery({ queryKey: ["results", input.sessionId], queryFn: () => client.results(input.sessionId) });
  if (!mounted) return null;
  return <AgentActivityNetwork {...projectPiNetwork({ ...input, sections: result.data?.sections, documents: result.data?.documents })} onOpenEvent={openTool} />;
}
