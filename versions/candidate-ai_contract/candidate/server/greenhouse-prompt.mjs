/**
 * 温室上下文进入系统提示词前的可信度分级措辞。
 *
 * 后台必须保留真实/估算/补传时间依据，前台保持简洁；
 * 但 AI 只能把"已确认的实时数据"当作现场事实，
 * 补传、过期、估算或时间不可信的历史数据一律不得冒充实时状态。
 */

export function isTrustedRealtimeContext(ghContext) {
  if (!ghContext) return false;
  // fail-closed：仅 fresh + 明确时间质量可信 + 非估算 + 采集有效 才可当实时事实。
  // 缺 time_quality（字段丢失/旧上下文）不得默认可信——AI_CONTRACT_R1 曾因此漏判。
  const tq = Number(ghContext.time_quality);
  return (
    ghContext.data_status === "fresh" &&
    ghContext.time_quality !== null &&
    ghContext.time_quality !== undefined &&
    Number.isFinite(tq) &&
    tq > 0 &&
    ghContext.collection_invalid !== true &&
    !ghContext.estimated_at
  );
}

/** 【棚区数据规则】段：与是否可信保持一致，避免规则与实际上下文自相矛盾。 */
export function greenhouseRealtimeRule(ghContext) {
  if (!isTrustedRealtimeContext(ghContext)) {
    return (
      "【棚区数据规则】本轮温室数据未确认为实时实测（数据过期、无数据、采集无效或时间依据不可信）。" +
      "它不得被当作当前现场实时事实回答；回答必须说明数据状态与时间依据，缺实时数据时如实告知。" +
      "其他棚、未关联的棚、用户自述、知识库内容和历史对话均不可当作当前实测数据。" +
      "用户询问未提供实测数据的棚时，请说明无法查看该棚实时数据，提示从温室页面选择有权限的棚；通用种植建议可单独说明。\n"
    );
  }
  return (
    "【棚区数据规则】只有服务端标注的本轮温室实时数据可作为当前棚的实测依据。" +
    "回答时明确读数对应的棚区与时间。其他棚、未关联的棚、用户自述、知识库内容和历史对话均不可当作当前实测数据。" +
    "用户询问未提供实测数据的棚时，请说明无法查看该棚实时数据，提示从温室页面选择有权限的棚；通用种植建议可单独说明。\n"
  );
}

/** 温室上下文段：按可信度分级，不把历史/补传/估算读数称为"当前读数"。 */
export function greenhouseContextSection(ghContext) {
  if (!ghContext) return "";
  const trusted = isTrustedRealtimeContext(ghContext);
  const header = trusted
    ? "【用户本次关联了温室实时数据】以下是该棚当前的实际读数，请把它当作现场事实来回答，" +
      "但不要把它说成设备控制指令或长期规律。\n"
    : "【用户本次关联的温室数据不是实时事实】以下读数可能为补传、过期、估算、采集无效或时间依据不可信的历史数据，" +
      "不得当作当前现场实时读数或实时事实回答；必须说明数据状态与时间依据，" +
      "也不要把它说成设备控制指令或长期规律。\n";
  const status = ghContext.data_status || "unknown";
  const tail = trusted
    ? "\n（数据状态：fresh；时间依据见上文。）\n"
    : "\n（数据状态：" + status + "；该摘要不是当前实时状态，回答里必须说明这不是当前状态。）\n";
  return (
    header +
    (ghContext.reread_note ? ghContext.reread_note + "\n" : "") +
    ghContext.digest +
    tail
  );
}
