<script setup>
/**
 * 温室数据页（AI 侧只读视图）。
 *
 * 三条设计原则，都体现在界面上：
 *
 * 1. **不撒谎**。未接通就说未接通，缺数据就说缺数据，过期就说过期。
 *    绝不用 0 或空图表假装"设备正常、只是没变化"。
 *
 * 2. **数据状态优先于数值**。一个 3 小时前的 24.5℃ 和一个 1 分钟前的 24.5℃，
 *    数字一样但含义完全不同。所以状态标签放在数值上面。
 *
 * 3. **AI 只读**。这里没有任何控制按钮。要操作设备请去温室平台——
 *    这不是技术限制，是产品决定。
 */
import {workspaceLink} from "./workspace-links.mjs";
import { ref, computed, onMounted, watch } from "vue";
import {
  Sprout, Thermometer, Droplets, Camera, AlertTriangle, WifiOff, Clock,
  RefreshCw, ExternalLink, ChevronRight, Info, X, Check, Leaf, Activity,
} from "lucide-vue-next";

const props = defineProps({
  api: { type: Function, required: true },
  platformUrl: { type: String, default: "https://iot.jyaigreenhouse.com" },
  canManage: { type: Boolean, default: false },
});

const emit = defineEmits(["ask"]);
const loading = ref(true);
const err = ref("");
const status = ref(null);
const list = ref([]);
const active = ref(null);
const detailPlatformUrl = computed(()=>workspaceLink(props.platformUrl, "greenhouse", active.value ? {greenhouse_id:typeof active.value === "object" ? active.value.id : active.value} : null));
const detail = ref(null);
const detailErr = ref("");

// 把后端/网络异常翻译成用户能行动的话。
// 原始 message 里可能是 "上游连接失败：Error"、"502 Bad Gateway" 这类，
// 直接展示等于没说——用户不知道该改配置、等恢复、还是找管理员。
const errTitle = computed(() => {
  const m = String(err.value || "");
  if (/上游.*(连接|不可达|超时)|ECONNREFUSED|ETIMEDOUT|unreachable/i.test(m)) {
    return "温室平台连不上";
  }
  if (/scope_complete|契约/i.test(m)) return "温室平台接口不合规";
  if (/无权|403/.test(m)) return "没有访问权限";
  if (/502|504/.test(m)) return "温室平台响应异常";
  if (/503/.test(m)) return "温室数据尚未接入";
  return "读取失败";
});

const errDetail = computed(() => {
  const m = String(err.value || "");
  // 去掉技术噪音，只留能读懂的部分
  return m.replace(/：\s*Error\s*$/i, "").replace(/\bError\b/g, "").trim() || m;
});

const errHint = computed(() => {
  const t = errTitle.value;
  if (t === "温室平台连不上") {
    return "这是上游暂时不可用，不是你权限的问题。等平台恢复后点重试即可。";
  }
  if (t === "温室平台接口不合规") {
    return "接口返回缺少必要字段，需要温室平台侧修正，不是 AI 侧能改的。";
  }
  if (t === "没有访问权限") {
    return "请联系管理员在「组织与权限」里分配棚区。";
  }
  if (t === "温室数据尚未接入") {
    return "测试环境未配置真实数据源，这是预期的。";
  }
  return "";
});
const tab = ref("summary");
const series = ref(null);
const photos = ref(null);
const seriesMetric = ref("air_temperature");
const photoBroken = ref({});
const blocked = ref(null); // 身份未绑定/过期时的说明

const METRIC_META = {
  air_temperature: { label: "空气温度", unit: "°C", icon: Thermometer },
  air_humidity: { label: "空气湿度", unit: "%", icon: Droplets },
  soil_moisture: { label: "基质含水率", unit: "%", icon: Droplets },
  soil_temperature: { label: "基质温度", unit: "°C", icon: Thermometer },
  soil_ec: { label: "基质 EC", unit: "mS/cm", icon: Activity },
  soil_ph: { label: "基质 pH", unit: "pH", icon: Activity },
  light_intensity: { label: "光照强度", unit: "lux", icon: Sprout },
  co2_level: { label: "CO₂", unit: "ppm", icon: Activity },
};

const STATUS_META = {
  fresh: { text: "数据正常", cls: "ok" },
  stale: { text: "数据已过期", cls: "warn" },
  offline: { text: "设备离线", cls: "bad" },
  no_data: { text: "无数据", cls: "mute" },
};

function statusOf(s) {
  return STATUS_META[s] || { text: "状态未知", cls: "mute" };
}

/** 完整本地时间，用于"采样时间/平台接收"这种需要精确值的场合。 */
function fmtFull(t) {
  if (!t) return "—";
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return "—";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function fmtTime(t) {
  if (!t) return "—";
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return "—";
  const diff = Math.round((Date.now() - d.getTime()) / 1000);
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.round(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.round(diff / 3600)} 小时前`;
  return d.toLocaleString("zh-CN");
}

/** 强制重新探测上游（跳过 60 秒缓存）。 */
async function reprobe() {
  loading.value = true;
  try {
    status.value = await props.api("/greenhouse-status?force=1");
    if (status.value.live) await load();
  } catch (e) {
    err.value = e?.message || String(e);
  } finally {
    loading.value = false;
  }
}

async function load() {
  loading.value = true;
  err.value = "";
  try {
    status.value = await props.api("/greenhouse-status");
    // 用 live 而不是 configured：configured 只说明"填了环境变量"，
    // 不代表接口真能访问。用 configured 判断会把"配错了"显示成"有数据"。
    if (!status.value.live) {
      list.value = [];
      // 不能在这里直接 return：status 非 live 有多种原因，
      // 其中"上游契约违规（漏传 scope_complete）"和"身份未绑定"都必须
      // 把具体原因带给页面。以前这里直接 return，页面就落到
      // "暂无授权棚区，需要管理员分配"——那句话在契约违规时是误导，
      // 让人去改授权，而实际该去改上游接口。
      //
      // 所以：仍然尝试取一次列表，只为拿到 blocked 里的原因。
      try {
        const r0 = await props.api("/greenhouses");
        blocked.value = r0.blocked || null;
      } catch {
        // 取不到就保留 status 自己的说明（status.message 已在页头展示）
        blocked.value = null;
      }
      return;
    }
    const r = await props.api("/greenhouses");
    list.value = r.items || [];
    // 身份未绑定/过期/契约违规：这不是"没有棚"，要单独说清楚
    blocked.value = r.blocked || null;
    if (list.value.length && !active.value) {
      await pick(list.value[0].id);
    }
  } catch (e) {
    // 503/502/504 各有各的说法，不能一律显示"加载失败"
    err.value = e?.message || String(e);
  } finally {
    loading.value = false;
  }
}

async function pick(id) {
  active.value = id;
  detailErr.value = "";
  detail.value = null;
  series.value = null;
  photos.value = null;
  tab.value = "summary";
  try {
    detail.value = await props.api(`/greenhouses/${encodeURIComponent(id)}/summary`);
  } catch (e) {
    detailErr.value = e?.message || String(e);
  }
}

async function loadSeries() {
  if (!active.value) return;
  const to = new Date();
  const from = new Date(to.getTime() - 24 * 3600 * 1000);
  try {
    series.value = await props.api(
      `/greenhouses/${encodeURIComponent(active.value)}/series?metrics=${seriesMetric.value}` +
        `&from=${from.toISOString()}&to=${to.toISOString()}`,
    );
  } catch (e) {
    series.value = { error: e?.message || String(e) };
  }
}

async function loadPhotos() {
  if (!active.value) return;
  try {
    photos.value = await props.api(`/greenhouses/${encodeURIComponent(active.value)}/photos`);
  } catch (e) {
    photos.value = { error: e?.message || String(e) };
  }
}

watch(tab, (t) => {
  if (t === "trend" && !series.value) loadSeries();
  if (t === "photos" && !photos.value) loadPhotos();
});
watch(seriesMetric, () => {
  if (tab.value === "trend") loadSeries();
});

// 折线图：按真实时间布点，并在 gaps 处断开。
// 如果只是把有点的地方连起来，"断了两小时"会画成一条平滑直线，
// 读图的人会以为那两小时一切正常——这是最容易骗到人的失真。
const chartPath = computed(() => {
  const s = series.value;
  if (!s || s.error || !s.points?.length) return { paths: [], min: 0, max: 0 };
  const pts = s.points
    .map((p) => ({ t: new Date(p.t).getTime(), v: p.values?.[seriesMetric.value] }))
    .filter((p) => typeof p.v === "number");
  if (pts.length < 2) return { paths: [], min: 0, max: 0, pts };

  const min = Math.min(...pts.map((p) => p.v));
  const max = Math.max(...pts.map((p) => p.v));
  const pad = (max - min) * 0.15 || 1;
  const lo = min - pad, hi = max + pad;
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t;
  const W = 620, H = 180;
  const x = (t) => ((t - t0) / (t1 - t0 || 1)) * W;
  const y = (v) => H - ((v - lo) / (hi - lo || 1)) * H;

  // 按 gap 切段：每个缺口开启一条新 path
  const gapSet = new Set((s.gaps || []).map((g) => new Date(g.to).getTime()));
  const paths = [];
  let cur = [];
  for (const p of pts) {
    if (cur.length && gapSet.has(p.t)) {
      paths.push(cur);
      cur = [];
    }
    cur.push(p);
  }
  if (cur.length) paths.push(cur);

  return {
    // 单点段（前后都断档）只画 "M x,y"，视觉上什么都看不到。
    // 这种点恰恰是最需要注意的"孤立采样"，必须画成一个可见的点。
    paths: paths.map((seg) =>
      seg.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(" "),
    ),
    dots: pts.map((p) => ({ cx: x(p.t), cy: y(p.v) })),
    min: lo, max: hi, W, H, pts,
    gapCount: (s.gaps || []).length,
  };
});

onMounted(load);
</script>

<template>
  <div class="gh-page">
    <!-- 未接入 / 已配置但连不上：两种都要如实说，且都不显示任何数值 -->
    <div v-if="status && !status.live" class="gh-empty">
      <WifiOff :size="34" />
      <h3>{{ status.state === "unreachable" ? "温室数据已配置，但连不上" : "温室数据尚未接通" }}</h3>
      <p>{{ status.note }}</p>
      <div v-if="status.state === 'unreachable'" class="gh-probe">
        <div class="gh-probe-row">
          <span>探测结果</span><b>{{ status.probe?.detail || "—" }}</b>
        </div>
        <div class="gh-probe-row">
          <span>探测时间</span><b>{{ status.probe?.checked_at ? fmtFull(status.probe.checked_at) : "—" }}</b>
        </div>
        <div class="gh-probe-hint">
          这说明上游地址或令牌有问题，不是"设备没数据"。请检查配置或联系温室平台。
        </div>
      </div>
      <div v-else class="gh-empty-hint">
        这里不会显示任何示例数值。真实数据要等温室平台提供带授权的只读接口后才会出现。
      </div>
      <button v-if="status.configured" class="gh-btn" @click="reprobe">
        <RefreshCw :size="13" />重新探测
      </button>
      <a :href="detailPlatformUrl" target="_blank" rel="noopener noreferrer" class="gh-link">
        直接去温室管理平台 <ExternalLink :size="14" />
      </a>
    </div>

    <!-- 读取失败：必须说清"是什么失败"，不能把原始异常名直接甩给用户。
         "上游连接失败：Error" 这种文案等于没说——用户不知道该找谁。 -->
    <div v-else-if="err" class="gh-empty bad">
      <AlertTriangle :size="30" />
      <h3>{{ errTitle }}</h3>
      <p>{{ errDetail }}</p>
      <p v-if="errHint" class="gh-empty-hint">{{ errHint }}</p>
      <button class="gh-btn" @click="load"><RefreshCw :size="14" />重试</button>
    </div>

    <div v-else-if="loading" class="gh-loading">正在读取…</div>

    <div v-else class="gh-layout">
      <!-- 左：棚列表 -->
      <aside class="gh-list">
        <div class="gh-list-head">
          <span>我的棚区</span>
          <button class="gh-icon-btn" @click="load" :title="'刷新'"><RefreshCw :size="14" /></button>
        </div>
        <div v-if="!list.length && blocked" class="gh-list-empty gh-blocked">
          <AlertTriangle :size="14" />
          <span>{{ blocked.message }}</span>
        </div>
        <div v-else-if="!list.length && !status?.live" class="gh-list-empty gh-blocked">
          <AlertTriangle :size="14" />
          <span>{{ status?.state === "not_configured" ? "温室数据尚未接入" : "温室平台连不上，暂时无法读取棚区" }}</span>
        </div>
        <div v-else-if="!list.length" class="gh-list-empty">
          暂无授权棚区。需要管理员在「组织与权限」里分配。
        </div>
        <button
          v-for="g in list"
          :key="g.id"
          class="gh-item"
          :class="{ active: active === g.id }"
          @click="pick(g.id)"
        >
          <div class="gh-item-name">
            <Leaf :size="15" />{{ g.name || g.id }}
          </div>
          <div class="gh-item-meta">
            <span v-if="g.summary" class="gh-dot" :class="statusOf(g.summary.data_status).cls"></span>
            <span v-if="g.summary">{{ statusOf(g.summary.data_status).text }}</span>
            <span v-else-if="g.summary_error" class="gh-item-err">读取失败</span>
            <span v-else>—</span>
          </div>
        </button>
      </aside>

      <!-- 右：详情 -->
      <section class="gh-detail">
        <div v-if="!active && blocked" class="gh-empty">
          <AlertTriangle :size="28" />
          <h3>{{
            blocked.blocked === "identity_stale"
              ? "账号关联已过期"
              : blocked.blocked === "scope_undeclared"
                ? "温室平台未声明棚范围"
                : "尚未关联温室账号"
          }}</h3>
          <p>{{ blocked.message }}</p>
          <div class="gh-empty-hint">
            {{
              blocked.blocked === "scope_undeclared"
                ? "温室平台没有返回 scope_complete 字段，无法判断你的棚范围是否可信。这是接口契约问题，不是权限问题，需要温室平台侧补全该字段。"
                : '温室数据按"你是谁"授权，不是按 AI 账号授权。绑定后这里会显示你能看的棚。'
            }}
          </div>
        </div>
        <div v-else-if="!active && !status?.live" class="gh-empty">
          <AlertTriangle :size="28" />
          <h3>{{ status?.state === "not_configured" ? "温室数据尚未接入" : "温室平台连不上" }}</h3>
          <p>{{ status?.message || "无法读取棚区，请稍后重试或联系管理员" }}</p>
          <div class="gh-empty-hint">
            这不是"你没有权限"，而是上游暂时不可用。等平台恢复后刷新即可。
          </div>
        </div>
        <div v-else-if="!active" class="gh-loading">选择左侧棚区查看</div>

        <div v-else-if="detailErr" class="gh-empty bad small">
          <AlertTriangle :size="24" />
          <h4>该棚读取失败</h4>
          <p>{{ detailErr }}</p>
        </div>

        <template v-else-if="detail">
          <header class="gh-detail-head">
            <div>
              <h2>{{ detail.greenhouse_name || active }}</h2>
              <div class="gh-sub">
                <span class="gh-pill" :class="statusOf(detail.data_status).cls">
                  {{ statusOf(detail.data_status).text }}
                </span>
                <span v-if="detail.age_seconds !== null" class="gh-muted">
                  {{ fmtTime(detail.sampled_at || detail.received_at) }}
                </span>
              </div>
            </div>
            <button class="gh-btn" @click="emit('ask', active)">用本棚数据提问</button>
            <a :href="detailPlatformUrl" target="_blank" rel="noopener noreferrer" class="gh-link sm">
              去平台操作 <ExternalLink :size="12" />
            </a>
          </header>

          <!-- 时间语义：这两行是整套设计的关键，不能省 -->
          <div class="gh-times">
            <div class="gh-time-row">
              <Clock :size="13" />
              <span>采样时间</span>
              <b v-if="detail.sampled_at">{{ fmtFull(detail.sampled_at) }}</b>
              <b v-else class="gh-warn-text">未知（设备未上报可信采样时间）</b>
            </div>
            <div class="gh-time-row">
              <Clock :size="13" />
              <span>平台接收</span>
              <b>{{ fmtFull(detail.received_at) }}</b>
            </div>
            <div v-if="detail.data_status === 'stale' || detail.data_status === 'offline'" class="gh-stale-note">
              数据距今 {{ Math.round((detail.age_seconds || 0) / 60) }} 分钟，<b>不能当作当前状态</b>。
            </div>
          </div>

          <nav class="gh-tabs">
            <button :class="{ on: tab === 'summary' }" @click="tab = 'summary'">实时指标</button>
            <button :class="{ on: tab === 'trend' }" @click="tab = 'trend'">历史趋势</button>
            <button :class="{ on: tab === 'photos' }" @click="tab = 'photos'">照片</button>
          </nav>

          <!-- 实时指标 -->
          <div v-if="tab === 'summary'" class="gh-metrics">
            <div v-for="r in detail.readings.filter((x) => x.value !== null)" :key="r.metric" class="gh-metric">
              <div class="gh-metric-label">
                <component :is="(METRIC_META[r.metric] || {}).icon || Activity" :size="14" />
                {{ r.label || r.metric }}
              </div>
              <div class="gh-metric-value">
                {{ r.value }}<small>{{ r.unit }}</small>
                <span v-if="r.unit_suspect" class="gh-tag warn" :title="`上游给的单位是 ${r.unit}，契约要求 ${r.expected_unit}；未做换算`">单位存疑</span>
                <span v-if="r.quality === 'suspect'" class="gh-tag mute">时间可疑</span>
              </div>
            </div>

            <div v-if="!detail.readings.some((x) => x.value !== null)" class="gh-metrics-empty">
              该棚当前没有任何有效读数。缺失就是缺失，这里不会补 0。
            </div>

            <div v-if="detail.missing?.length" class="gh-missing">
              未返回的指标：{{ detail.missing.map((m) => (METRIC_META[m] || {}).label || m).join("、") }}
            </div>
          </div>

          <!-- 历史趋势 -->
          <div v-if="tab === 'trend'" class="gh-trend">
            <div class="gh-trend-head">
              <select v-model="seriesMetric" class="gh-select">
                <option v-for="(m, k) in METRIC_META" :key="k" :value="k">{{ m.label }}</option>
              </select>
              <button class="gh-btn sm" @click="loadSeries"><RefreshCw :size="12" />刷新</button>
            </div>

            <div v-if="series?.error" class="gh-empty bad small">
              <AlertTriangle :size="20" /><p>{{ series.error }}</p>
            </div>

            <div v-else-if="series">
              <div v-if="series.empty" class="gh-empty small">
                <Info :size="20" />
                <p>该时间段没有数据。这是"没有数据"，不是"数值为 0"。</p>
              </div>

              <template v-else>
                <svg :viewBox="`0 0 ${chartPath.W || 620} ${chartPath.H || 180}`" class="gh-chart">
                  <path
                    v-for="(p, i) in chartPath.paths"
                    :key="i"
                    :d="p"
                    fill="none"
                    stroke="#3f7d3f"
                    stroke-width="2"
                    stroke-linejoin="round"
                  />
                  <!-- 每个采样点画一个小圆：断档处的孤立点靠它才看得见 -->
                  <circle
                    v-for="(d, i) in chartPath.dots || []"
                    :key="'d' + i"
                    :cx="d.cx"
                    :cy="d.cy"
                    r="2.5"
                    fill="#3f7d3f"
                  />
                </svg>
                <div class="gh-chart-legend">
                  <span>{{ series.points.length }} 个点</span>
                  <span v-if="chartPath.gapCount" class="gh-warn-text">
                    <AlertTriangle :size="12" /> {{ chartPath.gapCount }} 处断档（已断开，不连线）
                  </span>
                  <span v-if="series.downsampled" class="gh-muted">已降采样</span>
                </div>
                <!-- 断档列表默认只列前 6 条。18 条平铺会把整页刷屏，
                     反而看不到图。完整数量在上面的汇总里已经给了。 -->
                <div v-if="series.gaps?.length" class="gh-gaps">
                  <div v-for="(g, i) in series.gaps.slice(0, 6)" :key="i" class="gh-gap">
                    断档：{{ fmtFull(g.from) }} → {{ fmtFull(g.to) }}
                    （{{ Math.round(g.seconds / 60) }} 分钟无数据）
                  </div>
                  <div v-if="series.gaps.length > 6" class="gh-gap more">
                    另有 {{ series.gaps.length - 6 }} 处断档未列出。采样间隔大于
                    {{ Math.round((series.gap_threshold_seconds || 1800) / 60) }} 分钟即计为断档。
                  </div>
                </div>
              </template>
            </div>
            <div v-else class="gh-loading">加载中…</div>
          </div>

          <!-- 照片 -->
          <div v-if="tab === 'photos'" class="gh-photos">
            <div v-if="photos?.error" class="gh-empty bad small">
              <AlertTriangle :size="20" /><p>{{ photos.error }}</p>
            </div>

            <div v-else-if="photos?.local_offline" class="gh-offline">
              <WifiOff :size="24" />
              <div>
                <b>本地照片服务器暂时不可达</b>
                <p>{{ photos.hint }}</p>
                <small>AI 端只保存引用，不复制原图到云端。相机恢复在线后照片会重新出现。</small>
              </div>
            </div>

            <template v-else-if="photos">
              <div v-if="!photos.items?.length" class="gh-empty small">
                <Camera :size="22" /><p>该棚暂无可查看的照片。</p>
              </div>
              <div v-else class="gh-photo-grid">
                <a
                  v-for="p in photos.items"
                  :key="p.id"
                  :href="p.full_url || undefined"
                  target="_blank"
                  rel="noopener noreferrer"
                  class="gh-photo"
                  :class="{ dead: photoBroken[p.id] }"
                >
                  <img
                    v-if="p.thumb_url && !photoBroken[p.id]"
                    :src="p.thumb_url"
                    loading="lazy"
                    alt="棚内照片"
                    @error="photoBroken[p.id] = true"
                  />
                  <div v-else class="gh-photo-dead">
                    <WifiOff :size="18" />
                    <span>缩略图取不到</span>
                  </div>
                  <div class="gh-photo-meta">
                    <span v-if="p.captured_at_known">{{ fmtTime(p.captured_at) }}</span>
                    <span v-else class="gh-warn-text">拍摄时间未知</span>
                  </div>
                </a>
              </div>
            </template>
            <div v-else class="gh-loading">加载中…</div>
          </div>
        </template>
      </section>
    </div>

    <!-- 只读声明：放在页脚，让"为什么没有控制按钮"有答案 -->
    <div v-if="status?.configured" class="gh-footer">
      <Info :size="12" />
      AI 侧只有读取权限。设备控制、参数下发、告警确认请回
      <a :href="detailPlatformUrl" target="_blank" rel="noopener noreferrer">温室管理平台</a>。
    </div>
  </div>
</template>

<style scoped>
.gh-page { display: flex; flex-direction: column; gap: 14px; height: 100%; }
.gh-layout { display: grid; grid-template-columns: 240px 1fr; gap: 16px; flex: 1; min-height: 0; }
.gh-list { border: 1px solid #e3e8e3; border-radius: 12px; background: #fff; overflow: auto; }
.gh-list-head { display: flex; justify-content: space-between; align-items: center; padding: 12px 14px; font-size: 13px; font-weight: 600; color: #3c4a3c; border-bottom: 1px solid #eef2ee; }
.gh-icon-btn { border: none; background: transparent; cursor: pointer; color: #7b8a7b; padding: 4px; border-radius: 6px; }
.gh-icon-btn:hover { background: #f2f6f2; }
.gh-list-empty { padding: 18px 14px; font-size: 12.5px; color: #8a968a; line-height: 1.7; }
.gh-blocked { display: flex; gap: 7px; align-items: flex-start; color: #a06b00; background: #fffaf0; border-radius: 8px; margin: 8px; }
.gh-blocked svg { flex-shrink: 0; margin-top: 2px; }
.gh-item { display: block; width: 100%; text-align: left; border: none; background: transparent; padding: 11px 14px; cursor: pointer; border-bottom: 1px solid #f5f8f5; }
.gh-item:hover { background: #f7faf7; }
.gh-item.active { background: #eef6ee; border-left: 3px solid #3f7d3f; }
.gh-item-name { display: flex; align-items: center; gap: 7px; font-size: 13.5px; color: #2f3d2f; font-weight: 500; }
.gh-item-meta { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: #7b8a7b; margin-top: 5px; padding-left: 22px; }
.gh-item-err { color: #b4442c; }
.gh-dot { width: 6px; height: 6px; border-radius: 50%; display: inline-block; }
.gh-dot.ok { background: #3f9d4a; } .gh-dot.warn { background: #d99a1e; }
.gh-dot.bad { background: #c0392b; } .gh-dot.mute { background: #b9c2b9; }

.gh-detail { border: 1px solid #e3e8e3; border-radius: 12px; background: #fff; padding: 18px; overflow: auto; }
.gh-detail-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
.gh-detail-head h2 { margin: 0; font-size: 17px; color: #263026; }
.gh-sub { display: flex; align-items: center; gap: 10px; margin-top: 7px; }
.gh-pill { font-size: 11.5px; padding: 3px 9px; border-radius: 20px; }
.gh-pill.ok { background: #e8f5e9; color: #2e7d32; }
.gh-pill.warn { background: #fff4e0; color: #a06b00; }
.gh-pill.bad { background: #fdecea; color: #b4442c; }
.gh-pill.mute { background: #f0f2f0; color: #7b8a7b; }
.gh-muted { color: #8a968a; font-size: 12px; }

.gh-times { margin: 14px 0; padding: 11px 13px; background: #f8faf8; border-radius: 9px; font-size: 12.5px; }
.gh-time-row { display: flex; align-items: center; gap: 7px; color: #5f6d5f; padding: 3px 0; }
.gh-time-row b { color: #2f3d2f; font-weight: 500; margin-left: auto; font-variant-numeric: tabular-nums; }
.gh-warn-text { color: #a06b00; display: inline-flex; align-items: center; gap: 4px; }
.gh-stale-note { margin-top: 7px; padding-top: 8px; border-top: 1px dashed #e6ece6; color: #a06b00; }

.gh-tabs { display: flex; gap: 4px; border-bottom: 1px solid #eef2ee; margin-bottom: 14px; }
.gh-tabs button { border: none; background: transparent; padding: 8px 14px; font-size: 13px; color: #6b7a6b; cursor: pointer; border-bottom: 2px solid transparent; }
.gh-tabs button.on { color: #2e7d32; border-bottom-color: #3f7d3f; font-weight: 500; }

.gh-metrics { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 11px; }
.gh-metric { border: 1px solid #eef2ee; border-radius: 10px; padding: 12px; }
.gh-metric-label { display: flex; align-items: center; gap: 5px; font-size: 12px; color: #7b8a7b; }
.gh-metric-value { font-size: 22px; font-weight: 600; color: #263026; margin-top: 7px; font-variant-numeric: tabular-nums; display: flex; align-items: baseline; gap: 4px; flex-wrap: wrap; }
.gh-metric-value small { font-size: 12px; font-weight: 400; color: #8a968a; }
.gh-tag { font-size: 10.5px; padding: 1px 6px; border-radius: 4px; font-weight: 400; }
.gh-tag.warn { background: #fff4e0; color: #a06b00; }
.gh-tag.mute { background: #f0f2f0; color: #7b8a7b; }
.gh-metrics-empty { grid-column: 1 / -1; padding: 26px; text-align: center; color: #8a968a; font-size: 13px; background: #fafcfa; border-radius: 10px; }
.gh-missing { grid-column: 1 / -1; font-size: 12px; color: #8a968a; margin-top: 4px; }

.gh-trend-head { display: flex; gap: 9px; margin-bottom: 12px; }
.gh-select { padding: 6px 10px; border: 1px solid #dde5dd; border-radius: 7px; font-size: 13px; background: #fff; }
.gh-chart { width: 100%; height: 190px; background: #fbfdfb; border-radius: 9px; border: 1px solid #f0f4f0; }
.gh-chart-legend { display: flex; gap: 14px; font-size: 12px; color: #7b8a7b; margin-top: 8px; }
.gh-gaps { margin-top: 10px; display: flex; flex-direction: column; gap: 5px; }
.gh-gap { font-size: 12px; color: #a06b00; background: #fffaf0; padding: 7px 10px; border-radius: 7px; }
.gh-gap.more { background: #f7f9f7; color: #7b8a7b; }

.gh-photos { min-height: 120px; }
.gh-offline { display: flex; gap: 12px; padding: 16px; background: #fffaf0; border: 1px dashed #e8d5a8; border-radius: 10px; color: #8a6a1e; }
.gh-offline b { font-size: 13.5px; }
.gh-offline p { margin: 5px 0; font-size: 12.5px; }
.gh-offline small { color: #a08a5e; font-size: 11.5px; }
.gh-photo-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(130px, 1fr)); gap: 10px; }
.gh-photo { display: block; border: 1px solid #eef2ee; border-radius: 9px; overflow: hidden; text-decoration: none; background: #fff; }
.gh-photo img { width: 100%; height: 96px; object-fit: cover; display: block; }
.gh-photo-dead { height: 96px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 5px; background: #fafcfa; color: #9aa79a; font-size: 11px; }
.gh-photo-meta { padding: 6px 8px; font-size: 11px; color: #7b8a7b; }

.gh-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 9px; padding: 48px 24px; text-align: center; color: #7b8a7b; }
.gh-empty h3 { margin: 4px 0 0; font-size: 15px; color: #3c4a3c; }
.gh-empty h4 { margin: 4px 0 0; font-size: 14px; color: #3c4a3c; }
.gh-empty p { margin: 0; font-size: 13px; line-height: 1.7; max-width: 460px; }
.gh-empty.bad { color: #b4442c; }
.gh-empty.small { padding: 24px 16px; }
.gh-probe { width: 100%; max-width: 460px; background: #fffaf0; border: 1px dashed #e8d5a8; border-radius: 9px; padding: 12px 14px; text-align: left; }
.gh-probe-row { display: flex; justify-content: space-between; gap: 12px; font-size: 12px; color: #8a6a1e; padding: 3px 0; }
.gh-probe-row b { font-weight: 500; text-align: right; word-break: break-all; }
.gh-probe-hint { margin-top: 8px; padding-top: 8px; border-top: 1px dashed #e8d5a8; font-size: 11.5px; color: #a08a5e; line-height: 1.7; }
.gh-empty-hint { font-size: 12px; color: #9aa79a; max-width: 420px; line-height: 1.7; background: #fafcfa; padding: 9px 12px; border-radius: 8px; }
.gh-loading { padding: 40px; text-align: center; color: #9aa79a; font-size: 13px; }
.gh-btn { display: inline-flex; align-items: center; gap: 5px; padding: 7px 14px; border: 1px solid #dde5dd; background: #fff; border-radius: 7px; font-size: 12.5px; color: #3c4a3c; cursor: pointer; }
.gh-btn:hover { background: #f7faf7; }
.gh-btn.sm { padding: 5px 10px; font-size: 12px; }
.gh-link { display: inline-flex; align-items: center; gap: 5px; color: #2e7d32; font-size: 13px; text-decoration: none; }
.gh-link.sm { font-size: 12px; }
.gh-link:hover { text-decoration: underline; }
.gh-footer { display: flex; align-items: center; gap: 5px; font-size: 11.5px; color: #9aa79a; padding: 4px 2px; }
.gh-footer a { color: #2e7d32; }

@media (max-width: 760px) {
  .gh-layout { grid-template-columns: 1fr; }
  .gh-list { max-height: 190px; }
}
</style>
