/**
 * 会话协议的共享向量：引擎面、桥面与 CLI 启动选项的同一份 oracle。
 *
 * 向量是契约事实而不是实现快照：每条只陈述输入与期望结果（`ok`/`error` 或有效视图/`wire`/`start`）。
 * `expect` 与解释器返回结构逐字段相等；生成器把它投影给桥测试与漂移探针。
 *
 * 按 op 族/批次的向量拆在同层 `session-protocol-vectors-*.ts`，本文件按原顺序汇总导出
 * `SESSION_PROTOCOL_VECTORS`（生成器/测试消费的入口不变）。
 */
import type { ProtocolVector } from "./session-protocol-interpreter-model.ts";
import { SESSION_PROTOCOL_VECTORS_ENGINE } from "./session-protocol-vectors-engine.ts";
import { SESSION_PROTOCOL_VECTORS_BRIDGE } from "./session-protocol-vectors-bridge.ts";
import { SESSION_PROTOCOL_VECTORS_CLI } from "./session-protocol-vectors-cli.ts";
import { SESSION_PROTOCOL_VECTORS_OPS } from "./session-protocol-vectors-ops.ts";
import { SESSION_PROTOCOL_VECTORS_ERRORS } from "./session-protocol-vectors-errors.ts";
import { SESSION_PROTOCOL_VECTORS_UNKNOWN_KEYS } from "./session-protocol-vectors-unknown.ts";

export const SESSION_PROTOCOL_VECTORS: readonly ProtocolVector[] = [
  ...SESSION_PROTOCOL_VECTORS_ENGINE,
  ...SESSION_PROTOCOL_VECTORS_BRIDGE,
  ...SESSION_PROTOCOL_VECTORS_CLI,
  ...SESSION_PROTOCOL_VECTORS_OPS,
  ...SESSION_PROTOCOL_VECTORS_ERRORS,
  ...SESSION_PROTOCOL_VECTORS_UNKNOWN_KEYS,
];
