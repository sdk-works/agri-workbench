/**
 * AI 请求 trace 分段与总耗时聚合（服务端阶段计时口径）。
 *
 * 这些耗时来自服务端函数/子进程计时，不是真实浏览器端到端耗时；
 * 历史 658ms 基准仅为模拟延时测试，不作为公网或浏览器性能证据。
 */
import { randomUUID } from "node:crypto";

export const TRACE_BASIS = "server_stage_timings_not_browser";

export function createTrace({ trace_id = randomUUID(), now = () => Date.now() } = {}) {
  const t0 = now();
  const segments = [];
  return {
    trace_id,
    startSegment(name, meta = {}) {
      const started = now();
      return {
        done(status = "ok", extra = {}) {
          segments.push({
            name,
            start_ms: Math.max(0, started - t0),
            duration_ms: Math.max(0, now() - started),
            status,
            calls: extra.calls ?? 1,
            ...meta,
            ...extra,
          });
        },
      };
    },
    segment(name, fn, meta = {}) {
      const seg = this.startSegment(name, meta);
      return Promise.resolve()
        .then(fn)
        .then(
          (v) => {
            seg.done("ok");
            return v;
          },
          (e) => {
            seg.done(e?.code === "timeout" || e?.status === 504 ? "timeout" : "error", {
              error_code: e?.code || e?.status || "error",
            });
            throw e;
          },
        );
    },
    finish(extra = {}) {
      return {
        trace_id,
        basis: TRACE_BASIS,
        segments,
        total_ms: Math.max(0, now() - t0),
        ...extra,
      };
    },
  };
}

/** 汇总单轮问答的服务端分段计时（不含浏览器渲染/网络传输）。 */
export function aggregateTurnTrace(turn, { nowMs = Date.now() } = {}) {
  const context_ms = Math.max(0, Number(turn?.greenhouse_context?.context_ms) || 0);
  const candidateLatencies = (turn?.candidates || [])
    .map((c) => Math.max(0, Number(c?.latency_ms) || 0))
    .filter((n) => Number.isFinite(n));
  const model_ms = candidateLatencies.length ? Math.max(...candidateLatencies) : 0;
  const judge_ms = Math.max(0, Number(turn?.judge?.result?.latency_ms) || 0);
  const created = Date.parse(turn?.created_at || "");
  const total_ms = Number.isFinite(created)
    ? Math.max(0, nowMs - created)
    : context_ms + model_ms + judge_ms;
  return {
    context_ms,
    model_ms,
    judge_ms,
    total_ms,
    basis: TRACE_BASIS,
  };
}
