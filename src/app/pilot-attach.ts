/**
 * 附着式驾驶的**起步判定**（attach seam）：宿主页面已打开，只校验信封并回报 started。
 *
 * 单独成文件：驾驶状态机只消费结论（finished / stopCode / frames），不承载「能不能从这里
 * 起飞」的判定；两条失败路径（页不可用 / 越界）的响应形状与既有 `started` 事件同源。
 */
import type { AnyPage } from "../engine/executor.ts";
import { disallowedHost } from "../engine/executor.ts";
import { urlOf } from "../engine/extraction.ts";
import { installNativeSnapshot } from "../engine/page-transport.ts";
import { clipText } from "../support/text.ts";
import { errMsg } from "./session-runtime-contract.ts";
import { frameExclusionsOf } from "./pilot-evidence.ts";
import type { FrameExclusion } from "./pilot-contract.ts";

export interface AttachStart {
  finished: boolean;
  /** 只有页不可用才落 `browser_dead`；越界是配置错误，不写停因（与调用方既有语义一致）。 */
  stopCode: "browser_dead" | null;
  frames: FrameExclusion[];
}

export async function runAttachStart(deps: {
  page: () => Promise<AnyPage>;
  hosts: string[] | null;
  outDir: string;
  expectUrl: string | null;
  respond: (obj: Record<string, unknown>) => void;
}): Promise<AttachStart> {
  let page: AnyPage;
  let currentUrl: string;
  try {
    page = await deps.page();
    currentUrl = urlOf(page);
  } catch (e) {
    deps.respond({ type: "started", ok: false, code: "browser_dead", reason: errMsg(e) });
    return { finished: true, stopCode: "browser_dead", frames: [] };
  }
  // 宿主页面已加载：快照只覆盖**后续**导航；当前文档由求值面自己的原生恢复兜底。
  await installNativeSnapshot(page);
  const bad = disallowedHost(currentUrl, deps.hosts ?? undefined);
  if (bad !== null) {
    deps.respond({
      type: "started", ok: false, code: "config_error",
      reason: `attached page is outside the hosts envelope: ${bad} (${clipText(currentUrl, 120)})`,
    });
    return { finished: true, stopCode: null, frames: [] };
  }
  const frames = frameExclusionsOf(page, deps.hosts);
  deps.respond({
    type: "started", ok: true, attached: true, url: currentUrl, out_dir: deps.outDir,
    ...(frames.length === 0 ? {} : { frames_excluded: frames }),
    ...(deps.expectUrl === null ? {} : { expect_url: deps.expectUrl }),
  });
  return { finished: false, stopCode: null, frames };
}
