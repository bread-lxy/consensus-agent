import { createHash } from "node:crypto";
import type { ModelConnection } from "../runtime/model-factory.js";
export function modelConfigurationHash(
  connection: ModelConnection & { providerId?: string },
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        providerId: connection.providerId,
        modelId: connection.model,
        baseUrl: connection.baseUrl,
        fullUrl: connection.fullUrl ?? false,
        protocol: connection.protocol,
        adapter: connection.adapter ?? null,
        profile: connection.profile ?? null,
      }),
    )
    .digest("hex");
}
