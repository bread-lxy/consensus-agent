import { randomUUID } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import type { EncryptedKey } from "./crypto.js";
import { ModelError } from "./errors.js";
import type { ConnectionDefinition, StoredConnection, TrialConfig } from "./types.js";

// Preserve PostgreSQL microseconds for optimistic concurrency checks.
const columns = `id, owner_id AS "ownerId", source, name, provider_id AS "providerId",
  model_id AS "modelId", api, base_url AS "baseUrl", full_url AS "fullUrl",
  profile, encrypted_key AS "encryptedKey", enabled,
  verified_at::text AS "verifiedAt", created_at::text AS "createdAt", updated_at::text AS "updatedAt"`;

export class ModelRepository {
  constructor(readonly pool: Pool) {}
  private async transaction<T>(operation: (client: PoolClient) => Promise<T>): Promise<T> {
    let client: PoolClient | undefined;
    try {
      client = await this.pool.connect();
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client?.query("ROLLBACK").catch(() => {});
      if (error instanceof ModelError) throw error;
      throw new ModelError("MODEL_DATABASE_ERROR", "模型数据库操作失败。");
    } finally {
      client?.release();
    }
  }
  private async ownerLock(client: PoolClient, ownerId: string): Promise<void> {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [ownerId]);
  }
  async list(ownerId: string): Promise<StoredConnection[]> {
    return this.transaction(async client =>
      (await client.query<StoredConnection>(`SELECT ${columns} FROM model_connections WHERE owner_id=$1 ORDER BY created_at,id`, [ownerId])).rows);
  }
  async get(ownerId: string, id: string): Promise<StoredConnection | undefined> {
    return this.transaction(async client =>
      (await client.query<StoredConnection>(`SELECT ${columns} FROM model_connections WHERE owner_id=$1 AND id=$2`, [ownerId, id])).rows[0]);
  }
  async getDefault(ownerId: string): Promise<string | null> {
    return this.transaction(async client =>
      (await client.query<{ id: string | null }>("SELECT default_connection_id AS id FROM model_preferences WHERE owner_id=$1", [ownerId])).rows[0]?.id ?? null);
  }
  async save(connection: ConnectionDefinition, encryptedKey: EncryptedKey, expectedUpdatedAt?: string): Promise<StoredConnection> {
    return this.transaction(async client => {
      await this.ownerLock(client, connection.ownerId);
      const args = [connection.id, connection.ownerId, connection.source, connection.name,
        connection.providerId, connection.modelId, connection.api, connection.baseUrl,
        connection.fullUrl, connection.profile, encryptedKey, connection.enabled];
      let result;
      if (expectedUpdatedAt === undefined) {
        result = await client.query<StoredConnection>(`INSERT INTO model_connections
          (id,owner_id,source,name,provider_id,model_id,api,base_url,full_url,profile,encrypted_key,enabled)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${columns}`, args);
      } else {
        result = await client.query<StoredConnection>(`UPDATE model_connections SET
          source=$3,name=$4,provider_id=$5,model_id=$6,api=$7,base_url=$8,full_url=$9,
          profile=$10,encrypted_key=$11,enabled=$12,verified_at=clock_timestamp(),
          updated_at=GREATEST(clock_timestamp(),updated_at+interval '1 microsecond')
          WHERE id=$1 AND owner_id=$2 AND updated_at=$13::timestamptz RETURNING ${columns}`,
          [...args, expectedUpdatedAt]);
      }
      if (!result.rows[0]) throw new ModelError("MODEL_EDIT_CONFLICT", "模型配置已被修改，请重新读取后再保存。");
      return result.rows[0];
    });
  }
  async setEnabled(ownerId: string, id: string, enabled: boolean, expectedUpdatedAt: string): Promise<StoredConnection> {
    return this.transaction(async client => {
      await this.ownerLock(client, ownerId);
      const result = await client.query<StoredConnection>(`UPDATE model_connections SET enabled=$3,
        updated_at=GREATEST(clock_timestamp(),updated_at+interval '1 microsecond')
        WHERE owner_id=$1 AND id=$2 AND updated_at=$4::timestamptz RETURNING ${columns}`, [ownerId, id, enabled, expectedUpdatedAt]);
      if (!result.rows[0]) throw new ModelError("MODEL_EDIT_CONFLICT", "模型配置已被修改，请重新读取后再保存。");
      return result.rows[0];
    });
  }
  async setDefault(ownerId: string, id: string | null): Promise<void> {
    return this.transaction(async client => {
      await this.ownerLock(client, ownerId);
      if (id) {
        const result = await client.query("SELECT id FROM model_connections WHERE owner_id=$1 AND id=$2 AND enabled AND verified_at IS NOT NULL", [ownerId, id]);
        if (!result.rowCount) throw new ModelError("MODEL_UNAVAILABLE", "默认模型不存在、未启用或不属于当前用户。");
      }
      await client.query(`INSERT INTO model_preferences(owner_id,default_connection_id) VALUES($1,$2)
        ON CONFLICT(owner_id) DO UPDATE SET default_connection_id=$2,updated_at=clock_timestamp()`, [ownerId, id]);
    });
  }
  async delete(ownerId: string, id: string): Promise<void> {
    return this.transaction(async client => {
      await this.ownerLock(client, ownerId);
      await client.query("UPDATE model_preferences SET default_connection_id=NULL,updated_at=clock_timestamp() WHERE owner_id=$1 AND default_connection_id=$2", [ownerId, id]);
      const result = await client.query("DELETE FROM model_connections WHERE owner_id=$1 AND id=$2", [ownerId, id]);
      if (!result.rowCount) throw new ModelError("MODEL_NOT_FOUND", "模型连接不存在或不属于当前用户。");
    });
  }
  async checkTrial(config: TrialConfig): Promise<void> {
    await this.transaction(async client => { await this.checkQuota(client, config); });
  }
  async trialStatus(config: TrialConfig) {
    const result = await this.pool.query(`SELECT
      count(*) FILTER (WHERE requested_at >= date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::int AS daily,
      count(*) FILTER (WHERE requested_at > clock_timestamp()-interval '60 seconds')::int AS minute,
      ((date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC') AS reset_at,
      min(requested_at + interval '60 seconds') FILTER (WHERE requested_at > clock_timestamp()-interval '60 seconds') AS minute_reset
      FROM trial_requests WHERE requested_at >= LEAST(date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',clock_timestamp()-interval '60 seconds')`);
    const row = result.rows[0];
    return { remainingRequests: Math.max(0, config.dailyRequests - row.daily), remainingMinuteRequests: Math.max(0, config.requestsPerMinute - row.minute),
      resetAt: new Date(row.reset_at).toISOString(), minuteResetAt: row.minute_reset ? new Date(row.minute_reset).toISOString() : null };
  }
  private async checkQuota(client: PoolClient, config: TrialConfig): Promise<void> {
    const result = await client.query<{ daily: number; minute: number }>(`SELECT
      count(*) FILTER (WHERE requested_at >= date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')::int AS daily,
      count(*) FILTER (WHERE requested_at > clock_timestamp()-interval '60 seconds')::int AS minute
      FROM trial_requests WHERE requested_at >= LEAST(
        date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC',
        clock_timestamp()-interval '60 seconds')`);
    const used = result.rows[0]!;
    if (used.daily >= config.dailyRequests || used.minute >= config.requestsPerMinute) {
      throw new ModelError("TRIAL_QUOTA_EXCEEDED", "平台体验额度不足，请稍后重试或选择个人模型。");
    }
  }
  async consumeTrial(ownerId: string, config: TrialConfig): Promise<void> {
    await this.transaction(async client => {
      // One global lock serializes quota admission across server processes.
      await client.query("SELECT pg_advisory_xact_lock(726141, 1)");
      await this.checkQuota(client, config);
      await client.query("INSERT INTO trial_requests(id,owner_id) VALUES($1,$2)", [randomUUID(), ownerId]);
    });
  }
}
