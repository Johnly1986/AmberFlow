/**
 * pilot 驾驶轨迹的 JSONL 旁路写入器（懒创建、写坏即永久降级）。
 *
 * 写失败纪律与 session `--record` 同源：记录是旁路产物，ENOSPC/EIO 只降级为一条日志，
 * 不打断驾驶；失败后**不重建**流（重建只会反复失败）。单独成文件是为了让驾驶状态机
 * 主文件保持可读——这里没有任何驾驶语义。
 */
import fs from "node:fs";
import type { PilotRecordLine, PilotStateRecord } from "./pilot-contract.ts";

export class PilotTraceWriter {
  private stream: fs.WriteStream | null = null;
  private failed = false;
  private closed = false;

  private readonly file: string;
  private readonly log: (line: string) => void;

  constructor(file: string, log: (line: string) => void) {
    this.file = file;
    this.log = log;
  }

  /**
   * 追加一行；写失败后永久停用（后续调用是 no-op）。`state` 行与动作行共用**同一个流**：
   * 一份文件只有一套顺序与 close，不另开第二个 append 流（两流交错会丢行序）。
   */
  record(line: PilotRecordLine | PilotStateRecord): void {
    if (this.failed || this.closed) return;
    try {
      let stream = this.stream;
      if (stream === null) {
        stream = fs.createWriteStream(this.file, { flags: "a", encoding: "utf8" });
        stream.on("error", (e) => {
          this.failed = true;
          this.stream = null;
          this.log(`record write failed: ${e instanceof Error ? e.message : String(e)}`);
        });
        this.stream = stream;
      }
      stream.write(`${JSON.stringify(line)}\n`);
    } catch (e) {
      this.failed = true;
      this.stream = null;
      this.log(`record write failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  close(): void {
    this.closed = true;
    try { this.stream?.end(); } catch { /* 关流失败不影响结论 */ }
    try { this.stream?.close?.(); } catch { /* already closed */ }
    this.stream = null;
  }
}
