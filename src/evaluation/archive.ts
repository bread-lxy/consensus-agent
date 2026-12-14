import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { GetObjectCommand, PutObjectCommand, DeleteObjectCommand, type S3Client } from "@aws-sdk/client-s3";
import type { Pool } from "pg";
import type { Answer } from "./research.js";
import { WebError } from "../web/errors.js";

const compress = promisify(gzip), expand = promisify(gunzip);
export type Objects = { client: S3Client; bucket: string };

export class AnswerArchive {
  constructor(readonly pool: Pool, readonly objects?: Objects) {}

  async prepare(owner: string, id: string, attempt: string, answer: Answer) {
    const bytes = await compress(JSON.stringify(answer));
    if (!this.objects || bytes.length <= 64 * 1024) return { bytes, path: null };
    const path = "evaluations/" + owner + "/" + id + "/" + attempt + ".json.gz";
    await this.objects.client.send(new PutObjectCommand({ Bucket: this.objects.bucket, Key: path, Body: bytes, ContentType: "application/gzip" }));
    return { bytes: null, path };
  }

  async discard(path: string) {
    await this.objects?.client.send(new DeleteObjectCommand({ Bucket: this.objects.bucket, Key: path }));
  }

  async read(owner: string, id: string, arm: number, item: string): Promise<Answer> {
    const row = (await this.pool.query(`SELECT answer,object_key FROM web_evaluation_outputs o JOIN web_evaluations r ON r.id=o.run_id
      WHERE owner_id=$1 AND run_id=$2 AND arm=$3 AND item=$4`, [owner, id, arm, item])).rows[0];
    if (!row) throw new WebError("ANSWER_NOT_FOUND", "没有找到对应的回答。", 404);
    let bytes: Uint8Array = row.answer;
    if (row.object_key) {
      if (!this.objects || !row.object_key.startsWith("evaluations/" + owner + "/" + id + "/")) throw new Error("评测材料不可用");
      const response = await this.objects.client.send(new GetObjectCommand({ Bucket: this.objects.bucket, Key: row.object_key }));
      bytes = await response.Body!.transformToByteArray();
    }
    return JSON.parse((await expand(bytes)).toString("utf8"));
  }
}
