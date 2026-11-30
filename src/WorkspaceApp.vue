<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from "vue";
import {
  Sprout,
  MessageSquare,
  Library,
  ShieldCheck,
  Settings,
  Users,
  LogOut,
  Plus,
  Upload,
  RefreshCw,
  LayoutDashboard,
  ImagePlus,
  Building2,
  FolderKanban,
  Menu,
  Mic,
  PhoneOff,
  Volume2,
  Sparkles,
  Leaf,
  ChevronDown,
  ExternalLink,
  Thermometer,
  Droplets,
  Camera,
  Activity,
  AlertTriangle,
  WifiOff,
  Clock,
  X,
  Check,
} from "lucide-vue-next";
import {readContext,workspaceLink} from "./workspace-links.mjs";
import GreenhousePage from "./GreenhousePage.vue";
import { call, download } from "./workspace-api";
const props = defineProps({embedded: Boolean, initialPage: {type:String,default:"chat"}, onNavigate: Function});
const user = ref(null),
  ready = ref(false),
  setup = ref(false),
  page = ref(props.initialPage),
  busy = ref(false),
  error = ref(""),
  notice = ref("");
const login = ref({ username: "", name: "", password: "" }),
  domains = ["种植管理", "农业物联网", "农业销售", "设计"];
const conversations = ref([]),
  teamConvs = ref([]),
  teamTurns = ref([]),
  teamConv = ref(null),
  teamUsers = ref([]),
  teamFilters = ref({ q: "", dept: "", owner: "", range: "7" }),
  teamPage = ref(1),
  teamTotal = ref(0),
  teamStats = ref({}),
  teamLoading = ref(false),
  teamOpen = ref(""),
  teamRanges = [
    { value: "today", label: "今天" },
    { value: "7", label: "近 7 天" },
    { value: "30", label: "近 30 天" },
    { value: "all", label: "全部" },
  ],
  conversationId = ref(""),
  turns = ref([]),
  question = ref(""),
  deep = ref(false),
  deptFilter = ref("all"),
  empSearch = ref(""),
  empRole = ref(""),
  empStatus = ref(""),
  empPage = ref(1),
  panelOpen = ref(false),
  deptDialog = ref(false),
  deptMenu = ref(""),
  nowTick = ref(Date.now()),
  domain = ref(domains[0]),
  draft = ref(null),
  pendingImage = ref(null),
  comments = ref({}),
  confirmingDelete = ref("");
const reviews = ref([]),
  detail = ref(null),
  reviewForm = ref({}),
  showAnalysis = ref(false),
  reviewFilter = ref("pending");
const docs = ref([]),
  doc = ref(null),
  upload = ref({ domain: domains[0], source: "", tags: "" }),
  file = ref(null),
  docForm = ref({}),
  docQuestion = ref("");
const annotation = ref(null),
  annotationForm = ref({}),
  annotationEvidence = ref(""),
  suggested = ref(null);
// ── 角色管理（组织与权限页内） ──
// 角色数据来自 /roles：内置 4 个（builtin:true，不可改删）+ 客户自定义。
// 权限点清单也从同一接口取，避免前端硬编码权限名——两边不一致会导致
// "界面上能勾但后端不认"。
const roles = ref([]);
const permCatalog = ref([]); // [{key,label}]
const roleEditing = ref(null); // {key,name,permissions,builtin} 或 null
const roleErr = ref("");
const roleMsg = ref("");

const users = ref([]),
  account = ref({
    username: "",
    name: "",
    password: "",
    role: "employee",
    dept_ids: [],
    scope_all: false,
    active: true,
  }),
  models = ref({}),
  rules = ref({}),
  blockRules = ref([]),
  ruleForm = ref({ name: "", kind: "keyword", pattern: "", action: "block", note: "" }),
  jobs = ref([]),
  metrics = ref(null),
  legacy = ref([]);
const imageTasks = ref([]),
  imageForm = ref({ prompt: "", size: 1024 }),
  imageSubmitting = ref(false);
const departments = ref([]),
  currentDept = ref(null),
  deptEntries = ref([]),
  deptForm = ref({ name: "" }),
  editingDept = ref(null),
  entryForm = ref({});
// 问题领域选项 = active 部门名（与后端 availableDomains 同步，新增部门自动出现）。
const domainOptions = computed(() =>
  departments.value.filter((d) => d.active !== false &&
    (!props.embedded || user.value?.domains?.includes(d.name))).map((d) => d.name)
);
// 移动端侧边栏抽屉开关。
const menuOpen = ref(false);

// ── 语音通话 ─────────────────────────────────────────
// 安卓壳通过 window.QingHeVoice 暴露原生识别/朗读；桌面浏览器回退 Web Speech API。
const voiceMode = ref(false);
const voiceState = ref("idle"); // idle | listening | thinking | speaking
const voiceText = ref("");
const voiceError = ref("");
let voiceRec = null;
let voiceAwaiting = false;
let voiceSpokenTurn = "";

const voiceNative = () =>
  typeof window !== "undefined" && window.QingHeVoice ? window.QingHeVoice : null;
const voiceSupported = computed(() => {
  if (typeof window === "undefined") return false;
  const n = voiceNative();
  if (n && typeof n.available === "function") {
    try {
      if (n.available() === "1") return true;
    } catch (e) {}
  }
  return Boolean(window.SpeechRecognition || window.webkitSpeechRecognition);
});
const voiceStateText = computed(
  () =>
    ({
      idle: "点击开始说话",
      listening: "请说话…",
      thinking: "正在思考…",
      speaking: "正在播报…",
    })[voiceState.value] || ""
);
const imageStatus = {
  queued: "排队中",
  running: "生成中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
const expert = computed(() => props.embedded
  ? user.value?.unified_capabilities?.includes('ai.review')
  : ["expert", "admin"].includes(user.value?.role)),
  admin = computed(() => props.embedded
    ? user.value?.unified_capabilities?.includes('ai.models')
    : user.value?.role === "admin");
// 部门管理员：只能看/管自己部门的人
const manager = computed(
  () => user.value?.role === "manager" || user.value?.scope_all === true
);
const canManageUsers = computed(() => admin.value || manager.value);
const manageableDepartments = computed(() =>
  admin.value
    ? departments.value
    : departments.value.filter((d) =>
        (user.value?.dept_ids || []).includes(d.id)
      )
);
const teamOwnerName = computed(() => {
  const id = teamFilters.value.owner;
  return teamUsers.value.find((u) => u.id === id)?.name || "全部成员";
});
const teamRangeLabel = computed(
  () =>
    teamRanges.value.find((r) => r.value === teamFilters.value.range)?.label ||
    "近 7 天"
);
const teamDepartments = computed(() =>
  admin.value || user.value?.scope_all
    ? departments.value
    : departments.value.filter((d) =>
        (user.value?.dept_ids || []).includes(d.id)
      )
);
const activeDepts = computed(() =>
  departments.value.filter((d) => d.active !== false)
);
const inactiveDepts = computed(() =>
  departments.value.filter((d) => d.active === false)
);
const unassignedCount = computed(
  () => users.value.filter((u) => !(u.dept_ids || []).length).length
);
function deptCount(id) {
  return users.value.filter((u) => (u.dept_ids || []).includes(id)).length;
}
const filteredEmployees = computed(() => {
  const q = empSearch.value.trim().toLowerCase();
  return users.value
    .filter((u) => {
      if (deptFilter.value === "none") {
        if ((u.dept_ids || []).length) return false;
      } else if (deptFilter.value !== "all") {
        if (!(u.dept_ids || []).includes(deptFilter.value)) return false;
      }
      if (empRole.value && u.role !== empRole.value) return false;
      if (empStatus.value === "active" && !u.active) return false;
      if (empStatus.value === "inactive" && u.active) return false;
      if (q) {
        const hay = `${u.name || ""} ${u.username || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) =>
      String(a.name || a.username).localeCompare(String(b.name || b.username), "zh-CN")
    );
});
const empPageCount = computed(() =>
  Math.max(1, Math.ceil(filteredEmployees.value.length / 20))
);
const pagedEmployees = computed(() =>
  filteredEmployees.value.slice((empPage.value - 1) * 20, empPage.value * 20)
);
const accountDeptOptions = computed(() =>
  manageableDepartments.value.filter(
    (d) => d.active !== false && !(account.value.dept_ids || []).includes(d.id)
  )
);
// 可分配的角色：
//   管理员 → 全部（内置 + 自定义）
//   部门管理员 → 只能设普通员工/领域专家（与后端约束一致）
const assignableRoles = computed(() => {
  const all = roleNames.value;
  if (admin.value) return all;
  return { employee: all.employee, expert: all.expert };
});
// 员工的问题领域跟随所属部门，不再手动选
const myDepts = computed(() =>
  departments.value.filter(
    (d) => d.active !== false && (user.value?.dept_ids || []).includes(d.id)
  )
);
const autoDomain = computed(() => myDepts.value[0]?.name || "");
// 非管理员只能看到自己部门的领域；管理员为全部
const allowedDomainOptions = computed(() =>
  admin.value
    ? domainOptions.value
    : domainOptions.value.filter((n) =>
        myDepts.value.some((d) => d.name === n)
      )
);
const singleDomain = computed(() =>
  allowedDomainOptions.value.length === 1 ? allowedDomainOptions.value[0] : ""
);
const annotationStatus = computed(() => {
  const a = annotation.value?.annotation;
  if (!a) return { class: "neutral", text: "未标注" };
  if (a.status === "approved")
    return { class: "success", text: `已确认 v${a.revision}` };
  return { class: "amber", text: `草稿 v${a.revision}` };
});
// 角色名：从 /roles 接口取（含客户自定义角色），内置 4 个作为兜底。
// 为什么要有兜底：接口还没返回时（首屏），角色名不能是空白——
// 那会让人以为账号没有角色。
const BUILTIN_ROLE_NAMES = {
  employee: "普通员工",
  expert: "领域专家",
  manager: "部门管理员",
  admin: "管理员",
};
const customRoles = ref([]); // [{key,name,permissions,builtin}]
const roleNames = computed(() => {
  const out = { ...BUILTIN_ROLE_NAMES };
  for (const r of customRoles.value) out[r.key] = r.name;
  return out;
});
const statusNames = {
  queued: "待处理",
  running: "处理中",
  deferred: "排队待分配",
  claimed: "已领取",
  awaiting_review: "待确认",
  approved: "已审核",
  excluded: "已排除",
  completed: "完成",
  partial: "单路可用",
  failed: "失败",
  generating: "正在回答",
  canceled: "已取消",
  interrupted: "已中断",
  degraded: "本地降级",
  unavailable: "无法比较",
  parsing: "解析中",
  pending: "待审核",
  published: "已发布",
  rejected: "已退回",
  blocked: "被拦截",
};
function docStatusClass(s) {
  return {
    published: "success",
    pending: "amber",
    rejected: "danger",
    blocked: "danger",
    parsing: "neutral",
  }[s] || "neutral";
}
const choices = {
  A: "采用 A",
  B: "采用 B",
  tie: "都可以",
  both_bad: "都不好",
  insufficient: "信息不足",
};
// 导航按「任务语言」分三组，不再是一条平铺的功能清单。
// 理由：一级菜单不该变成后台 sitemap。普通用户每天就三件事——
// 问问题、查资料、看专家结论；组织权限和模型规则是管理员的事，收进「管理」。
const navGroups = computed(() => {
  const main = [
    { id: "chat", label: "农业问答", icon: MessageSquare },
    // 温室数据不再是独立的数据中心，而是问答里的「关联温室数据」+ 去温室工作空间的入口。
    // 这里保留一个入口，是因为高频用户需要一眼看到"我的棚现在什么状态"。
    { id: "greenhouse", label: "温室数据", icon: Sprout },
    {
      id: "tools",
      label: "知识与工具",
      icon: Library,
      children: [
        { id: "documents", label: "知识资料", icon: Library },
        { id: "images", label: "生成图片", icon: ImagePlus },
      ],
    },
  ];

  // 协作与质量：按角色显示子项，普通员工看不到
  const collab = [];
  if (canManageUsers.value) collab.push({ id: "team", label: "团队提问", icon: Users });
  if (expert.value) {
    collab.push({ id: "reviews", label: "专家评审", icon: ShieldCheck });
    collab.push({ id: "metrics", label: "质量看板", icon: LayoutDashboard });
  }

  const adminItems = [];
  if (canManageUsers.value) adminItems.push({ id: "users", label: "组织与权限", icon: Users });
  if (admin.value) adminItems.push({ id: "settings", label: "模型与规则", icon: Settings });

  return [
    { key: "main", label: "", items: main },
    ...(collab.length ? [{ key: "collab", label: "协作与质量", items: collab }] : []),
    ...(adminItems.length ? [{ key: "admin", label: "管理", items: adminItems }] : []),
  ];
});

// 扁平化用于查找标题、判断当前页是否在某个子项下
const nav = computed(() =>
  navGroups.value.flatMap((g) =>
    g.items.flatMap((it) => (it.children ? [it, ...it.children] : [it])),
  ),
);

// 分组展开状态：默认只展开包含当前页的那组
const openGroups = ref({ main: true, tools: true });
const wsMenuOpen = ref(false);
// 测试环境标识：只在 /preview-env.json 存在时显示（生产环境不会返回它）
const previewEnv = ref(null);

// ── 温室上下文（问答用） ──
// 刻意做成"选择 → 预览 → 确认"三步，而不是一个下拉框选完就直接塞给模型。
// 用户必须看见"将要发送什么"再点确认，这是数据边界，不是交互装饰。
const ghStatus = ref(null);
const ghPicker = ref({ open: false, list: [], loading: false, err: "" });
const ghPreview = ref(null); // 预览中的摘要
const incomingContext = ref(readContext(window.location.search));
const ghContext = ref(null); // 已确认附加的摘要

function fmtFullTime(t) {
  if (!t) return "—";
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return "—";
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const statusText = (s) =>
  ({ fresh: "数据新近", stale: "数据已过期", offline: "设备离线", no_data: "无数据" })[s] || "状态未知";

async function loadGhStatus() {
  try {
    ghStatus.value = await call("/greenhouse-status");
  } catch {
    ghStatus.value = null; // 拿不到就当未接通，不猜
  }
}

async function openGhPicker() {
  ghPicker.value = { open: true, list: [], loading: true, err: "" };
  ghPreview.value = null;
  try {
    const r = await call("/greenhouses", undefined, "GET");
    ghPicker.value.list = r.items || [];
  } catch (e) {
    ghPicker.value.err = e?.message || String(e);
  } finally {
    ghPicker.value.loading = false;
  }
}

async function previewGh(id) {
  ghPicker.value.loading = true;
  try {
    ghPreview.value = await call(`/greenhouses/${encodeURIComponent(id)}/context-preview`);
  } catch (e) {
    ghPicker.value.err = e?.message || String(e);
  } finally {
    ghPicker.value.loading = false;
  }
}

function confirmGhContext() {
  if (!ghPreview.value) return;
  // 连指纹一起存：提交时要带回服务端比对，判断"用户确认的"和"模型收到的"是否同一份数据
  ghContext.value = {
    ...ghPreview.value.summary,
    fingerprint: ghPreview.value.fingerprint,
    previewed_at: ghPreview.value.previewed_at,
  };
  ghPicker.value.open = false;
  ghPreview.value = null;
  dismissIncomingGreenhouse();
}

function clearGhContext() {
  ghContext.value = null;
}

function closeGhPicker() {
  ghPicker.value.open = false;
  ghPreview.value = null;
}
// 温室平台地址：域名固定，可用 VITE 变量覆盖以便本地调试
const greenhousePlatformBase = import.meta.env?.VITE_GREENHOUSE_PLATFORM_URL || "https://iot.jyaigreenhouse.com";
const greenhousePlatformUrl = computed(()=>props.embedded ? window.location.origin+'/greenhouses/'+(ghContext.value?.greenhouse_id||incomingContext.value?.greenhouse_id||'') : workspaceLink(greenhousePlatformBase, 'greenhouse', ghContext.value || incomingContext.value));
async function reviewIncomingGreenhouse() {
  if (!incomingContext.value) return;
  page.value = 'chat';
  await openGhPicker();
  const id = incomingContext.value.greenhouse_id;
  if (ghPicker.value.err) return;
  if (!ghPicker.value.list.some(g=>String(g.id)===id)) {
    ghPicker.value.err = '当前账号未获该棚授权，或账号尚未关联。请在温室平台核对账号，再联系管理员关联。';
    return;
  }
  await previewGh(id);
}
function dismissIncomingGreenhouse() {
  incomingContext.value = null;
  history.replaceState(null, '', window.location.pathname);
}
function toggleGroup(id) {
  openGroups.value = { ...openGroups.value, [id]: !openGroups.value[id] };
}
const title = computed(
  () => nav.value.find((n) => n.id === page.value)?.label || "农业问答",
);
const filteredReviews = computed(() =>
  reviews.value.filter(
    (r) =>
      reviewFilter.value === "all" ||
      !["approved", "excluded"].includes(r.status),
  ),
);
let timer,
  clock,
  polling = false,
  disposed = false;
async function act(fn) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  notice.value = "";
  try {
    await fn();
  } catch (e) {
    error.value = e.message;
    if (e.status === 401) user.value = null;
  } finally {
    busy.value = false;
  }
}
async function authenticate() {
  await act(async () => {
    if (setup.value) {
      await call("/auth/setup", login.value);
      setup.value = false;
    }
    user.value = (await call("/auth/login", login.value)).user;
    login.value.password = "";
    await loadDepartments();
    await refresh();
    // 登录后才查得到温室状态：未登录时这个接口是 401，
    // 在 onMounted 里查会静默失败，导致问答区的入口永远不出现。
    loadGhStatus();
  });
}
// ── 角色管理逻辑 ──
/**
 * 权限点的中文名。
 *
 * 为什么前端要有一份：接口返回的是机器码（view_all_depts），
 * 直接显示给客户等于让人读代码。这份映射只负责"说人话"，
 * 不参与任何判定——判定永远在后端。
 * 缺项时回落到原始代码，而不是显示空白（空白会让人以为权限丢了）。
 */
const PERM_LABELS = {
  view_all_depts: "查看全部部门",
  manage_users: "管理用户",
  manage_all_users: "管理管理员账号",
  see_all_users: "可见管理员列表",
  assign_elevated_role: "授予管理层角色",
  manage_depts: "管理部门",
  manage_settings: "修改系统设置",
  answer_as_expert: "以专家身份回答",
  review: "审核答案",
  approve_critical: "二审关键冲突",
  publish_doc: "发布知识资料",
};
const permLabel = (key) => PERM_LABELS[key] || key;

// 刷新当前登录用户：角色名/权限变了之后，页头显示要跟着变。
async function refreshAccount() {
  try {
    const st = await call("/auth/status");
    if (st.user) user.value = st.user;
  } catch {
    // 刷新失败不影响主流程：用户已经能看到角色列表，
    // 页头显示旧名字比弹个错误更不打扰
  }
}

async function loadRoles() {
  try {
    const r = await call("/roles");
    roles.value = r.items || [];
    permCatalog.value = r.permissions || [];
  } catch (e) {
    roleErr.value = e?.message || "角色加载失败";
  }
}

function openNewRole() {
  roleErr.value = "";
  roleMsg.value = "";
  roleEditing.value = { key: "", name: "", permissions: [], builtin: false };
}

function openEditRole(r) {
  roleErr.value = "";
  roleMsg.value = "";
  roleEditing.value = { ...r, permissions: [...(r.permissions || [])] };
}

function togglePerm(key) {
  const cur = roleEditing.value;
  if (!cur) return;
  const i = cur.permissions.indexOf(key);
  if (i >= 0) cur.permissions.splice(i, 1);
  else cur.permissions.push(key);
}

async function saveRole() {
  const cur = roleEditing.value;
  if (!cur) return;
  roleErr.value = "";
  roleMsg.value = "";
  // 前端先做基本校验，但**不替代后端**——后端仍会再查一遍。
  // 这里只是让用户少走一次往返。
  if (!/^[a-z][a-z0-9_]{2,30}$/.test(cur.key || "")) {
    roleErr.value = "角色标识应为 3–31 位小写字母/数字/下划线";
    return;
  }
  try {
    await call("/roles", {
      key: cur.key,
      name: cur.name || cur.key,
      permissions: cur.permissions,
    });
    roleMsg.value = `已保存「${cur.name || cur.key}」`;
    roleEditing.value = null;
    await loadRoles();
    // 角色名变了要同步刷新当前登录态显示
    await refreshAccount();
  } catch (e) {
    roleErr.value = e?.message || "保存失败";
  }
}

async function removeRole(r) {
  roleErr.value = "";
  roleMsg.value = "";
  if (!confirm(`删除角色「${r.name}」？此操作不可撤销。`)) return;
  try {
    await call("/roles?key=" + encodeURIComponent(r.key), undefined, "DELETE");
    roleMsg.value = `已删除「${r.name}」`;
    await loadRoles();
  } catch (e) {
    // 后端会拦"还有用户在用"，把原因原样显示，别自己编
    roleErr.value = e?.message || "删除失败";
  }
}

async function loadDepartments() {
  departments.value = (await call("/departments")).items;
  // 管理员在部门停用/变动时回退到第一个；其他人由所属部门推导，不默认归属
  if (
    admin.value &&
    domainOptions.value.length &&
    !domainOptions.value.includes(domain.value)
  )
    domain.value = domainOptions.value[0];
  if (
    admin.value &&
    domainOptions.value.length &&
    !domainOptions.value.includes(upload.value.domain)
  )
    upload.value.domain = domainOptions.value[0];
}
async function logout() {
  await act(async () => {
    await call("/auth/logout", {});
    user.value = null;
    turns.value = [];
    conversations.value = [];
    detail.value = null;
    doc.value = null;
    conversationId.value = "";
    page.value = "chat";
  });
}
async function go(id) {
  if(props.embedded && props.onNavigate) props.onNavigate(id);
  if(page.value === id) return;
  page.value = id;
  menuOpen.value = false;
  error.value = "";
  notice.value = "";
  detail.value = null;
  doc.value = null;
  await act(refresh);
  if (id === "team") {
    try {
      await Promise.all([loadTeamUsers(), loadTeam()]);
    } catch (e) {
      error.value = e.message;
    }
  }
}

function elapsedSeconds(t) {
  const start = new Date(t.created_at || 0).getTime();
  if (!start) return 0;
  const s = Math.floor((nowTick.value - start) / 1000);
  return s > 0 ? s : 0;
}

function formatTime(v) {
  if (!v) return "";
  const d = new Date(v);
  if (Number.isNaN(d.getTime()))
    return String(v).slice(0, 16).replace("T", " ");
  return d.toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function relativeTime(v) {
  const d = new Date(v || 0);
  if (Number.isNaN(d.getTime())) return "";
  const diff = (Date.now() - d.getTime()) / 60000;
  if (diff < 1) return "刚刚";
  if (diff < 60) return Math.floor(diff) + " 分钟前";
  if (diff < 1440) return Math.floor(diff / 60) + " 小时前";
  return Math.floor(diff / 1440) + " 天前";
}

function teamRangeFrom() {
  const r = teamFilters.value.range;
  if (r === "all") return "";
  const d = new Date();
  d.setDate(d.getDate() - (r === "today" ? 0 : Number(r)));
  return d.toISOString().slice(0, 10);
}

function toggleTeamFilter(key) {
  teamOpen.value = teamOpen.value === key ? "" : key;
}

function pickTeamFilter(key, value) {
  teamFilters.value[key] = value;
  teamOpen.value = "";
  loadTeam();
}

async function loadTeamUsers() {
  try {
    const r = await call("/users");
    teamUsers.value = r.items || [];
  } catch (e) {
    teamUsers.value = [];
  }
}

async function loadTeam(reset = true) {
  if (reset) teamPage.value = 1;
  teamLoading.value = true;
  try {
    const f = teamFilters.value;
    const params = new URLSearchParams({
      scope: "team",
      page: String(teamPage.value),
      pageSize: "20",
    });
    if (f.q.trim()) params.set("q", f.q.trim());
    if (f.dept) params.set("dept", f.dept);
    if (f.owner) params.set("owner", f.owner);
    const from = teamRangeFrom();
    if (from) params.set("from", from);
    const r = await call("/conversations?" + params.toString());
    teamConvs.value = r.items || [];
    teamTotal.value = r.total || 0;
    teamStats.value = r.stats || {};
    if (
      teamConv.value &&
      !teamConvs.value.some((c) => c.id === teamConv.value.id)
    ) {
      teamConv.value = null;
      teamTurns.value = [];
    }
  } finally {
    teamLoading.value = false;
  }
}

async function openTeamConv(c) {
  teamConv.value = c;
  const r = await call("/turns?scope=team&conversation_id=" + c.id);
  teamTurns.value = r.items || [];
}
async function refreshCurrent() {
  await refresh();
  if (page.value === "team") await loadTeam();
}

async function refresh() {
  if (!user.value) return;
  const identity = user.value.id,
    view = page.value,
    conv = conversationId.value;
  const current = () =>
    user.value?.id === identity &&
    page.value === view &&
    conversationId.value === conv;
  if (view === "chat") {
    const list = await call("/conversations");
    const response = conv
      ? await call("/turns?conversation_id=" + conv)
      : { items: [] };
    if (current()) {
      conversations.value = list.items;
      turns.value = response.items.sort((a, b) => a.sequence - b.sequence);
      // 拉取含配图轮次的图片任务状态（在问答里直接显示配图卡片）
      for (const t of turns.value) {
        if (!t.gen_image) continue;
        // 已完成/失败/取消的配图不再重复拉取，避免每次轮询重建 <img> 导致闪屏
        if (t.imageTask && ["completed", "failed", "cancelled"].includes(t.imageTask.status))
          continue;
        try {
          t.imageTask = (await call("/images/tasks/" + t.gen_image)).task;
        } catch {
          t.imageTask = { status: "failed", error: "图片状态获取失败" };
        }
        if (!current()) break;
      }
    }
  }
  if (view === "reviews") {
    const response = await call("/reviews");
    if (current()) reviews.value = response.items;
  }
  if (view === "images") {
    const response = await call("/images/tasks");
    if (current()) imageTasks.value = response.items;
  }
  if (view === "documents") {
    const response = await call("/documents");
    if (current()) docs.value = response.items;
    if (doc.value?.status === "parsing") {
      const id = doc.value.id,
        response = await call("/documents/" + id);
      if (current() && doc.value?.id === id) {
        doc.value = response;
        docForm.value.text =
          response.approved_text || response.cleaned_text || "";
      }
    }
  }
  if (view === "users") {
    const [response] = await Promise.all([call("/users"), loadRoles()]);
    if (current()) users.value = response.items;
  }
  if (view === "departments") {
    const response = await call("/departments");
    if (current()) departments.value = response.items;
  }
  if (view.startsWith("dept:")) {
    const deptId = view.slice(5);
    const response = await call("/entries?dept=" + deptId);
    if (current()) {
      currentDept.value = response.dept;
      deptEntries.value = response.items;
    }
  }
  if (view === "metrics") {
    const response = await call("/metrics");
    if (current()) metrics.value = response;
  }
  if (view === "settings") {
    const [m, r, br, j, l] = await Promise.all([
      call("/models"),
      call("/rules"),
      call("/block-rules"),
      call("/jobs"),
      call("/legacy"),
    ]);
    if (current()) {
      models.value = m.models;
      rules.value = r;
      blockRules.value = br.items;
      jobs.value = j.items;
      legacy.value = l.items;
    }
  }
}
async function poll() {
  if (polling || busy.value || !user.value) return;
  polling = true;
  try {
    if (["chat", "images", "reviews", "documents"].includes(page.value))
      await refresh();
  } catch (e) {
    if (!disposed) {
      error.value = e.message;
      if (e.status === 401) user.value = null;
    }
  } finally {
    polling = false;
  }
}
function newConversation() {
  conversationId.value = "";
  turns.value = [];
  question.value = "";
  draft.value = null;
}
async function selectConversation(c) {
  conversationId.value = c.id;
  domain.value = c.domain;
  await act(refresh);
}
async function deleteConversation(c) {
  // 二次确认：第一次点击进入确认态（按钮变"确认删除？"），4 秒内再点执行
  if (confirmingDelete.value !== c.id) {
    confirmingDelete.value = c.id;
    setTimeout(() => {
      if (confirmingDelete.value === c.id) confirmingDelete.value = "";
    }, 4000);
    return;
  }
  confirmingDelete.value = "";
  if (busy.value) return;
  busy.value = true;
  try {
    await call(`/conversations/${c.id}`, undefined, "DELETE");
    if (conversationId.value === c.id) {
      conversationId.value = "";
      turns.value = [];
      domain.value = "";
    }
    notice.value = "会话已删除";
    await act(refresh);
  } catch (e) {
    error.value = e.message;
  } finally {
    busy.value = false;
  }
}
async function submitImage() {
  if (imageSubmitting.value) return;
  const prompt = imageForm.value.prompt.trim();
  if (!prompt) {
    error.value = "请输入提示词";
    return;
  }
  error.value = "";
  notice.value = "";
  imageSubmitting.value = true;
  try {
    await call("/images/generate", {
      prompt,
      size: Number(imageForm.value.size),
    });
    imageForm.value.prompt = "";
    await refresh();
    notice.value = "已提交出图任务，可在下方查看进度";
  } catch (e) {
    error.value = e.message;
  } finally {
    imageSubmitting.value = false;
  }
}
async function cancelImage(id) {
  await act(async () => {
    await call("/images/tasks/" + id + "/cancel", {});
    await refresh();
  });
}
function imageUrl(id) {
  return "/api/v2/images/" + id + "/file";
}
function imageTitle(t) {
  const size = t.width + "×" + t.height;
  const at = t.completed_at ? " · " + new Date(t.completed_at).toLocaleString() : "";
  return `${t.prompt}（${size}${at}）`;
}
async function pickImage(e) {
  const f = e.target.files?.[0];
  e.target.value = "";
  if (!f) return;
  if (f.size > 8 * 1024 * 1024) {
    error.value = "图片不能超过 8 MB";
    return;
  }
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(f.type)) {
    error.value = "仅支持 PNG / JPG / WEBP / GIF 图片";
    return;
  }
  const base64 = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(",")[1]);
    reader.onerror = () => reject(Error("读取图片失败"));
    reader.readAsDataURL(f);
  });
  pendingImage.value = { data: base64, mime: f.type, name: f.name };
  draft.value = null;
}
function clearImage() {
  pendingImage.value = null;
  draft.value = null;
}
async function ask() {
  if (!allowedDomainOptions.value.length) {
    notice.value = "还没有分配部门，请联系管理员分配后再提问。";
    return;
  }
  await act(async () => {
    if (
      !draft.value ||
      draft.value.question !== question.value ||
      draft.value.conversation_id !== conversationId.value ||
      Boolean(draft.value.deep) !== Boolean(deep.value) ||
      Boolean(draft.value.image) !== Boolean(pendingImage.value)
    )
      draft.value = {
        request_id: crypto.randomUUID(),
        question: question.value,
        domain: domain.value,
        deep: deep.value,
        conversation_id: conversationId.value || undefined,
        // 只传 greenhouse_id，**不传数值**。
        // 服务端会用它重新取数并校验权限——如果传数值，任何人改请求就能往
        // prompt 里塞假的"棚内数据"，模型会当真。
        greenhouse_id: ghContext.value?.greenhouse_id || undefined,
        // 预览指纹：服务端比对后若数据已变，会在回答依据里标注"提交时重新读取"
        preview_fingerprint: ghContext.value?.fingerprint || undefined,
        image: pendingImage.value
          ? { data: pendingImage.value.data, mime: pendingImage.value.mime }
          : undefined,
      };
    const t = await call("/turns", draft.value);
    conversationId.value = t.conversation_id;
    question.value = "";
    pendingImage.value = null;
    draft.value = null;
    // 本轮用完即清：温室数据是"这一问的现场情况"，不该悄悄沿用到下一问。
    // 用户想继续用就再点一次「关联温室数据」，那时会重新取最新数据。
    ghContext.value = null;
    await refresh();
  });
}
function onComposerKeydown(e) {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  if (busy.value) return;
  if (!question.value.trim()) return;
  if (turns.value.some((t) => t.status === "generating")) return;
  ask();
}
function onComposerPaste(e) {
  const items = e.clipboardData || window.clipboardData;
  if (!items) return;
  let file = null;
  for (const it of items.items || []) {
    if (it.type && it.type.indexOf("image/") === 0) {
      file = it.getAsFile();
      break;
    }
  }
  if (!file) return;
  e.preventDefault();
  const input = e.currentTarget
    ?.closest(".composer-v3")
    ?.querySelector(".image-pick input[type=file]");
  if (input) {
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }
}
async function feedback(t, choice) {
  await act(async () => {
    await call(`/turns/${t.id}/feedback`, {
      choice,
      comment: comments.value[t.id] || "",
    });
    notice.value = "已记录，谢谢你的反馈。";
    await refresh();
  });
}
async function adopt(t, choice) {
  await act(async () => {
    await call(`/turns/${t.id}/adopt`, { choice });
    notice.value = "已采用，已停止另一条回答。";
    await refresh();
  });
}
async function cancelTurn(t) {
  await act(async () => {
    await call(`/turns/${t.id}/cancel`, {});
    notice.value = "已停止。";
    await refresh();
  });
}
async function openReview(r) {
  await act(async () => {
    detail.value = await call("/reviews/" + r.id);
    showAnalysis.value = false;
    const saved = detail.value.review;
    reviewForm.value = {
      answer: saved.expert?.answer || "",
      evidence: saved.expert?.evidence || "",
      notes: saved.expert?.notes || "",
      preferred: "",
      original_acceptable: false,
      issue_confirmed: false,
    };
  });
}
async function reviewAction(action) {
  await act(async () => {
    const r = detail.value.review;
    await call(`/reviews/${r.id}/${action}`, {
      ...reviewForm.value,
      revision: r.revision,
      reason: reviewForm.value.notes,
    });
    detail.value = await call("/reviews/" + r.id);
    await refresh();
    notice.value = "已保存处理结果。";
  });
}
async function exportSet(kind) {
  await act(async () => {
    const out = await call("/datasets/export", { kind });
    download(
      out.items.map((x) => JSON.stringify(x)).join("\n"),
      `agri-${kind}-${out.id}.jsonl`,
    );
    notice.value = `导出 ${out.items.length} 条，版本快照已保存。`;
  });
}
async function uploadFile() {
  if (!allowedDomainOptions.value.length) {
    notice.value = "还没有分配部门，请联系管理员分配后再上传资料。";
    return;
  }
  await act(async () => {
    if (!file.value) throw Error("请选择文件");
    if (file.value.size > 8 * 1024 * 1024) throw Error("单个文件不能超过 8 MB");
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(",")[1]);
      reader.onerror = () => reject(Error("读取文件失败"));
      reader.readAsDataURL(file.value);
    });
    const out = await call("/documents", {
      ...upload.value,
      name: file.value.name,
      base64,
    });
    notice.value = out.duplicate
      ? "这份资料已上传，未重复创建。"
      : "原文件已保存，正在后台解析。";
    await refresh();
  });
}
async function openDoc(d) {
  await act(async () => {
    doc.value = await call("/documents/" + d.id);
    docForm.value = {
      text: doc.value.approved_text || doc.value.cleaned_text || "",
      evidence: doc.value.review?.evidence || "",
      checked: false,
      reason: "",
    };
    await loadAnnotation();
  });
}
async function loadAnnotation() {
  annotation.value = null;
  annotationEvidence.value = "";
  suggested.value = null;
  if (!mayReviewDoc(doc.value)) return;
  try {
    const a = await call(`/documents/${doc.value.id}/annotation`);
    annotation.value = a;
    annotationForm.value = a.annotation
      ? formFromFields(a.annotation.fields)
      : blankAnnotationForm();
  } catch {
    annotationForm.value = blankAnnotationForm();
  }
}
function blankAnnotationForm() {
  return {
    title: "",
    summary: "",
    knowledge_type: "",
    crop: "",
    variety: "",
    growth_stage: "",
    cultivation_method: "",
    region: "",
    greenhouse: "",
    applicable_conditions: "",
    exclusions: "",
    keywords: "",
    evidence_locations: "",
    verification_notes: "",
  };
}
function formFromFields(f) {
  const join = (arr) => (Array.isArray(arr) ? arr.join("\n") : "");
  return {
    title: f.title || "",
    summary: f.summary || "",
    knowledge_type: f.knowledge_type || "",
    crop: f.crop || "",
    variety: f.variety || "",
    growth_stage: f.growth_stage || "",
    cultivation_method: f.cultivation_method || "",
    region: f.region || "",
    greenhouse: f.greenhouse || "",
    applicable_conditions: join(f.applicable_conditions),
    exclusions: join(f.exclusions),
    keywords: join(f.keywords),
    evidence_locations: join(f.evidence_locations),
    verification_notes: join(f.verification_notes),
  };
}
function fieldsFromForm() {
  const fields = { ...annotationForm.value };
  for (const key of [
    "applicable_conditions",
    "exclusions",
    "keywords",
    "evidence_locations",
    "verification_notes",
  ]) {
    fields[key] = String(fields[key] || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 30);
  }
  for (const key of [
    "title",
    "summary",
    "knowledge_type",
    "crop",
    "variety",
    "growth_stage",
    "cultivation_method",
    "region",
    "greenhouse",
  ]) {
    fields[key] = String(fields[key] || "").trim() || null;
  }
  return fields;
}
async function suggestAnnotation() {
  await act(async () => {
    suggested.value = await call(
      `/documents/${doc.value.id}/annotation/suggest`,
      {},
    );
    annotationForm.value = formFromFields(suggested.value.fields);
    notice.value = `已填入 AI 建议（${suggested.value.model}），请逐项核对，未提供的字段请保留为空。`;
  });
}
async function saveAnnotation() {
  await act(async () => {
    const fields = fieldsFromForm();
    if (!fields.title) throw Error("标注标题不能为空");
    const a = annotation.value?.annotation || {
      revision: 0,
      document_revision: doc.value.revision,
    };
    const saved = await call(`/documents/${doc.value.id}/annotation`, {
      revision: a.revision,
      document_revision: doc.value.revision,
      fields,
    });
    annotation.value = { annotation: saved, stale: false };
    notice.value = "标注草稿已保存。";
  });
}
async function approveAnnotation() {
  await act(async () => {
    const a = annotation.value?.annotation;
    if (!a) throw Error("请先保存标注草稿");
    await call(`/documents/${doc.value.id}/annotation/approve`, {
      revision: a.revision,
      checked: true,
      evidence: annotationEvidence.value.trim() || "已对照原文核实",
    });
    await loadAnnotation();
    notice.value = "标注已确认，可用于知识资产包导出。";
  });
}
function mayReviewDoc(d) {
  return (
    admin.value ||
    (user.value?.role === "expert" && user.value.domains.includes(d.domain))
  );
}
async function documentAction(action) {
  await act(async () => {
    doc.value = await call(`/documents/${doc.value.id}/${action}`, {
      ...docForm.value,
      revision: doc.value.revision,
      ...(doc.value.blocking?.status === "blocked"
        ? { confirm_block: true }
        : {}),
    });
    notice.value =
      action === "publish"
        ? `已发布新版本 v${doc.value.revision}，该资料已参与问答检索。`
        : "资料已退回。";
    await refresh();
  });
}
async function makeTrainingQuestion() {
  await act(async () => {
    const t = await call(`/documents/${doc.value.id}/training-question`, {
      question: docQuestion.value,
      request_id: crypto.randomUUID(),
    });
    page.value = "chat";
    conversationId.value = t.conversation_id;
    await refresh();
  });
}
function openNewUser() {
  resetUser();
  panelOpen.value = true;
}
function openEditUser(u) {
  editUser(u);
  panelOpen.value = true;
}
function closeUserPanel() {
  panelOpen.value = false;
  resetUser();
}
function resetEmpFilters() {
  empSearch.value = "";
  empRole.value = "";
  empStatus.value = "";
  deptFilter.value = "all";
  empPage.value = 1;
}
function addAccountDept(id) {
  if (!id) return;
  if (!account.value.dept_ids.includes(id))
    account.value.dept_ids = [...account.value.dept_ids, id];
}
function removeAccountDept(id) {
  account.value.dept_ids = account.value.dept_ids.filter((x) => x !== id);
}
function openNewDept() {
  editingDept.value = null;
  deptForm.value = { name: "" };
  deptDialog.value = true;
}
function openEditDept(d) {
  editDept(d);
  deptMenu.value = "";
  deptDialog.value = true;
}
function editUser(u) {
  account.value = {
    ...u,
    domains: [...(u.domains || [])],
    dept_ids: [...(u.dept_ids || [])],
    password: "",
  };
}
function resetUser() {
  account.value = {
    username: "",
    name: "",
    password: "",
    role: "employee",
    dept_ids: [],
    scope_all: false,
    active: true,
  };
}
async function saveUser() {
  await act(async () => {
    if (account.value.role === "manager" && !(account.value.dept_ids || []).length)
      throw Error("部门管理员至少选择一个所属部门");
    await call("/users", account.value);
    panelOpen.value = false;
    resetUser();
    await refresh();
    notice.value = "员工账号已保存。";
  });
}
function deptNames(u) {
  const ids = Array.isArray(u?.dept_ids) ? u.dept_ids : [];
  return (
    ids
      .map((id) => departments.value.find((d) => d.id === id)?.name)
      .filter(Boolean)
      .join("、") || "未分配部门"
  );
}
function deptName(id) {
  return departments.value.find((d) => d.id === id)?.name || id;
}
function manualCheckUpdate() {
  const n = voiceNative();
  if (n && typeof n.checkUpdate === "function") {
    notice.value = "正在检查更新…";
    try {
      n.checkUpdate();
    } catch (e) {
      notice.value = "检查更新失败";
    }
  } else {
    notice.value = "请在「京阳智农」安卓应用内检查更新";
  }
}
function roleBadge(role) {  return role === "admin"
    ? "danger"
    : role === "manager"
      ? "amber"
      : role === "expert"
        ? "cloud"
        : "neutral";
}
function permissionText(u) {
  if (u.role === "admin") return "账号、部门、模型规则";
  if (u.scope_all) return "全部部门（含新增）· 管理员工";
  if (u.role === "manager") return "管理本部门员工";
  if (u.role === "expert") return "问答、评审、资料";
  return "问答与资料";
}
function resetDeptForm() {
  editingDept.value = null;
  deptForm.value = { name: "" };
}
function editDept(d) {
  editingDept.value = d;
  deptForm.value = { name: d.name };
}
async function saveDept() {
  await act(async () => {
    if (!deptForm.value.name.trim()) throw Error("请填写部门名称");
    if (editingDept.value)
      await call("/departments", { id: editingDept.value.id, name: deptForm.value.name }, "PUT");
    else await call("/departments", { name: deptForm.value.name });
    notice.value = editingDept.value ? "部门已更新。" : "部门已新增。";
    deptDialog.value = false;
    resetDeptForm();
    await refresh();
  });
}
async function toggleDept(d) {
  await act(async () => {
    await call("/departments", { id: d.id, active: !(d.active !== false) }, "PUT");
    notice.value = d.active !== false ? "部门已停用。" : "部门已启用。";
    await refresh();
  });
}
async function deleteDept(d) {
  await act(async () => {
    await call("/departments", { id: d.id }, "DELETE");
    notice.value = "部门已删除。";
    await refresh();
  });
}
function openDept(d) {
  entryForm.value = {
    dept_id: d.id,
    name: "",
    code: "",
    status: "",
    owner: "",
    note: "",
  };
}
function resetEntry() {
  entryForm.value = {};
}
function editEntry(e) {
  entryForm.value = { ...e };
}
async function saveEntry() {
  await act(async () => {
    const body = { ...entryForm.value };
    if (!body.dept_id) throw Error("请选择部门");
    if (body.id) await call("/entries", body, "PUT");
    else await call("/entries", body);
    resetEntry();
    await refresh();
    notice.value = "条目已保存。";
  });
}
async function deleteEntry(e) {
  await act(async () => {
    await call("/entries", { id: e.id }, "DELETE");
    resetEntry();
    await refresh();
    notice.value = "条目已删除。";
  });
}
async function saveModel(role) {
  await act(async () => {
    models.value = (
      await call("/models", { [role]: models.value[role] })
    ).models;
    notice.value = "模型配置已保存，新任务使用新配置。";
  });
}
async function saveRules() {
  await act(async () => {
    rules.value = await call("/rules", rules.value);
    notice.value = "分流规则已保存。";
  });
}
async function saveBlockRule() {
  await act(async () => {
    if (!ruleForm.value.name.trim() || !ruleForm.value.pattern.trim())
      throw Error("请填写规则名称和规则内容");
    await call("/block-rules", ruleForm.value);
    ruleForm.value = {
      name: "",
      kind: "keyword",
      pattern: "",
      action: "block",
      note: "",
    };
    blockRules.value = (await call("/block-rules")).items;
    notice.value = "拦截规则已保存，新上传资料立即生效。";
  });
}
async function updateBlockRule(r) {
  await act(async () => {
    await call(`/block-rules/${r.id}`, r);
    blockRules.value = (await call("/block-rules")).items;
    notice.value = "规则已更新。";
  });
}
async function deleteBlockRule(r) {
  await act(async () => {
    await call(`/block-rules/${r.id}`, {}, "DELETE");
    blockRules.value = (await call("/block-rules")).items;
    notice.value = "规则已删除。";
  });
}
async function retryJob(j) {
  await act(async () => {
    await call(`/jobs/${j.id}/retry`, {});
    jobs.value = (await call("/jobs")).items;
    notice.value = "裁判已重新排队。";
  });
}
// ── 语音通话 v2：服务端语音 + 流式回答 ─────────────────
const voiceSetupOpen = ref(false);
const voiceSetupSteps = ref([]);
const voiceAnswerText = ref("");
const voiceLevel = ref(0);
let voiceHistory = [];
let voiceConversationId = "";
let voiceQueue = [];
let voiceSpeaking = false;
let voiceStreamDone = true;
let voiceCapture = null;
let voiceAudio = null;
let voiceSpeakResolve = null;
let voiceServer = { ok: false, asr: false, tts: false };

function showVoiceSetup(steps) {
  voiceSetupSteps.value = steps;
  voiceSetupOpen.value = true;
  voiceState.value = "idle";
}

function startCall() {
  voiceMode.value = true;
  voiceError.value = "";
  voiceText.value = "";
  voiceAnswerText.value = "";
  voiceSetupOpen.value = false;
  voiceHistory = [];
  voiceConversationId = "";
  voiceQueue = [];
  voiceSpeaking = false;
  voiceStreamDone = true;
  probeAndStart();
}

async function probeAndStart() {
  const n = voiceNative();
  let diag = null;
  if (n && typeof n.diagnose === "function") {
    try {
      diag = JSON.parse(n.diagnose());
    } catch (e) {}
  }
  try {
    const r = await fetch("/api/v2/voice/status", {
      headers: { "X-Workbench": "1" },
    });
    voiceServer = r.ok ? await r.json() : { ok: false, asr: false, tts: false };
  } catch (e) {
    voiceServer = { ok: false, asr: false, tts: false };
  }

  const nativeAsr = Boolean(diag && diag.asr);
  const mic = diag ? diag.mic : "unknown";

  if (nativeAsr && mic === "denied") {
    if (n.requestMic) {
      try {
        n.requestMic();
      } catch (e) {}
    }
    showVoiceSetup([
      "语音通话需要麦克风权限。",
      "点「授权麦克风」，在系统弹窗里选择「允许」。",
      "若之前拒绝过：点「打开应用设置」→ 权限 → 麦克风 → 允许。",
    ]);
    return;
  }
  if (nativeAsr) {
    startNativeListening();
    return;
  }
  if (diag && diag.rec) {
    startNativeRec();
    return;
  }
  if (voiceServer.asr) {
    startCapture();
    return;
  }

  showVoiceSetup([
    "这台设备没有可用的语音识别服务。",
    voiceServer.ok
      ? "服务器语音模型正在加载，请稍等十几秒再试。"
      : "服务器语音服务未启动，请联系管理员。",
    "仍可用文字输入提问，或安装最新安卓应用。",
  ]);
}

function startNativeRec() {
  voiceState.value = "listening";
  voiceText.value = "";
  voiceError.value = "";
  const n = voiceNative();
  try {
    n.recStart();
  } catch (e) {
    voiceError.value = "无法启动录音：" + e;
    voiceState.value = "idle";
  }
}

async function uploadAudio(blob, ext) {
  voiceState.value = "thinking";
  try {
    const r = await fetch("/api/v2/voice/asr?ext=" + ext, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Workbench": "1" },
      body: blob,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || "识别失败");
    const text = String(j.text || "").trim();
    if (!text) {
      voiceError.value = "没有听清，请再说一次";
      resumeListening();
      return;
    }
    voiceText.value = text;
    await askStreaming(text);
  } catch (e) {
    voiceError.value = e.message || "识别失败";
    voiceState.value = "idle";
  }
}

function base64ToBlob(b64, ext) {
  const bin = window.atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: ext === "m4a" ? "audio/mp4" : "audio/webm" });
}

function startNativeListening() {
  voiceState.value = "listening";
  voiceText.value = "";
  voiceError.value = "";
  const n = voiceNative();
  try {
    n.startListening();
  } catch (e) {
    voiceError.value = "无法启动麦克风";
    voiceState.value = "idle";
  }
}

async function startCapture() {
  if (!voiceMode.value) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    voiceError.value = "当前页面环境不支持录音";
    showVoiceSetup([
      "浏览器在 http:// 页面下禁止调用麦克风，所以不会弹授权框。",
      "请使用「京阳智农」安卓应用进行语音通话（应用内可直接录音）。",
      "电脑上请用 localhost 访问，或让管理员配置 HTTPS 域名。",
    ]);
    return;
  }
  voiceState.value = "listening";
  voiceText.value = "";
  voiceError.value = "";
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    src.connect(analyser);
    const chunks = [];
    const mime =
      window.MediaRecorder &&
      MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : "audio/webm";
    let rec;
    try {
      rec = new MediaRecorder(stream, { mimeType: mime });
    } catch (e) {
      rec = new MediaRecorder(stream);
    }
    rec.ondataavailable = (e) => {
      if (e.data && e.data.size) chunks.push(e.data);
    };
    rec.start();
    const cap = { stream, ctx, rec, chunks, raf: 0, speech: false, silence: 0, stopped: false };
    voiceCapture = cap;
    const data = new Uint8Array(analyser.fftSize);
    const tick = () => {
      if (!voiceMode.value || cap.stopped) return;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const x = (data[i] - 128) / 128;
        sum += x * x;
      }
      const rms = Math.sqrt(sum / data.length);
      voiceLevel.value = Math.min(1, rms * 14);
      const now = performance.now();
      if (rms > 0.02) {
        cap.speech = true;
        cap.silence = 0;
      } else if (cap.speech) {
        if (!cap.silence) cap.silence = now;
        else if (now - cap.silence > 900) {
          finishCapture();
          return;
        }
      }
      cap.raf = requestAnimationFrame(tick);
    };
    cap.raf = requestAnimationFrame(tick);
  } catch (e) {
    voiceError.value =
      e && e.name === "NotAllowedError" ? "麦克风权限被拒绝" : e.message || "无法打开麦克风";
    showVoiceSetup([
      "浏览器没有拿到麦克风权限。",
      "安卓应用内：设置 → 应用 → 京阳智农 → 权限 → 麦克风 → 允许。",
      "电脑浏览器：点地址栏左侧的锁图标 → 麦克风 → 允许。",
    ]);
  }
}

function finishCapture() {
  const cap = voiceCapture;
  if (!cap || cap.stopped) return;
  cap.stopped = true;
  try {
    cancelAnimationFrame(cap.raf);
  } catch (e) {}
  const done = async () => {
    const blob = new Blob(cap.chunks, { type: "audio/webm" });
    cleanupCapture();
    if (blob.size < 2500) {
      if (voiceMode.value) startCapture();
      return;
    }
    await uploadAudio(blob, "webm");
  };
  try {
    cap.rec.onstop = done;
    cap.rec.stop();
  } catch (e) {
    done();
  }
}

function cleanupCapture() {
  const cap = voiceCapture;
  voiceCapture = null;
  voiceLevel.value = 0;
  if (!cap) return;
  try {
    cancelAnimationFrame(cap.raf);
  } catch (e) {}
  try {
    cap.stream.getTracks().forEach((t) => t.stop());
  } catch (e) {}
  try {
    cap.ctx.close();
  } catch (e) {}
}

async function askStreaming(text) {
  voiceState.value = "thinking";
  voiceAnswerText.value = "";
  voiceQueue = [];
  voiceSpeaking = false;
  voiceStreamDone = false;
  let full = "";
  let pending = "";
  try {
    const chosenDomain =
      domain.value && allowedDomainOptions.value.includes(domain.value)
        ? domain.value
        : allowedDomainOptions.value[0];
    const res = await fetch("/api/v2/voice/turn", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workbench": "1" },
      body: JSON.stringify({
        request_id:
          (window.crypto &&
            typeof window.crypto.randomUUID === "function" &&
            window.crypto.randomUUID()) ||
          "voice-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
        question: text,
        conversation_id: voiceConversationId || undefined,
        domain: chosenDomain,
      }),
    });
    if (!res.ok || !res.body) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || "服务返回 " + res.status);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const part = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (!part.startsWith("data:")) continue;
        const raw = part.slice(5).trim();
        if (!raw) continue;
        let obj;
        try {
          obj = JSON.parse(raw);
        } catch (e) {
          continue;
        }
        if (obj.type === "meta") {
          if (obj.conversation_id) voiceConversationId = obj.conversation_id;
          continue;
        }
        if (obj.error) throw new Error(obj.error);
        if (obj.delta) {
          full += obj.delta;
          pending += obj.delta;
          voiceAnswerText.value = full;
          let m;
          while ((m = pending.match(/^([\s\S]*?[。！？!?；;\n])([\s\S]*)$/))) {
            const sentence = m[1].trim();
            pending = m[2];
            if (sentence) enqueueSpeech(sentence);
          }
        }
      }
    }
    if (pending.trim()) enqueueSpeech(pending.trim());
    voiceHistory.push({ role: "user", content: text }, { role: "assistant", content: full });
    voiceHistory = voiceHistory.slice(-8);
    voiceStreamDone = true;
    refresh().catch(() => {});
    if (!voiceSpeaking && voiceQueue.length === 0) resumeListening();
  } catch (e) {
    voiceError.value = e.message || "生成失败";
    voiceState.value = "idle";
    voiceStreamDone = true;
  }
}

function enqueueSpeech(text) {
  const t = stripForSpeech(text);
  if (!t) return;
  voiceQueue.push(t);
  if (!voiceSpeaking) playNext();
}

async function playNext() {
  const text = voiceQueue.shift();
  if (!text) {
    voiceSpeaking = false;
    if (voiceStreamDone && voiceMode.value) resumeListening();
    return;
  }
  voiceSpeaking = true;
  voiceState.value = "speaking";
  let ok = false;
  if (voiceServer.tts) {
    try {
      await playServerTts(text);
      ok = true;
    } catch (e) {
      ok = false;
    }
  }
  if (!ok) {
    try {
      await playFallbackTts(text);
    } catch (e) {}
  }
  voiceSpeaking = false;
  playNext();
}

function playServerTts(text) {
  return new Promise((resolve, reject) => {
    fetch("/api/v2/voice/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Workbench": "1" },
      body: JSON.stringify({ text }),
    })
      .then((r) => {
        if (!r.ok) throw new Error("TTS " + r.status);
        return r.blob();
      })
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        voiceAudio = audio;
        audio.onended = () => {
          URL.revokeObjectURL(url);
          voiceAudio = null;
          resolve();
        };
        audio.onerror = () => {
          URL.revokeObjectURL(url);
          voiceAudio = null;
          reject(Error("播放失败"));
        };
        audio.play().catch(reject);
      })
      .catch(reject);
  });
}

function playFallbackTts(text) {
  return new Promise((resolve) => {
    const n = voiceNative();
    if (n && typeof n.speak === "function") {
      voiceSpeakResolve = resolve;
      try {
        n.speak(text);
      } catch (e) {
        resolve();
      }
      return;
    }
    if (window.speechSynthesis) {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = "zh-CN";
      u.onend = resolve;
      u.onerror = resolve;
      window.speechSynthesis.speak(u);
      return;
    }
    resolve();
  });
}

function resumeListening() {
  if (!voiceMode.value || voiceCapture) return;
  window.setTimeout(() => {
    if (!voiceMode.value || voiceCapture) return;
    const n = voiceNative();
    if (n && typeof n.diagnose === "function") {
      let d = null;
      try {
        d = JSON.parse(n.diagnose());
      } catch (e) {}
      if (d && d.asr) {
        startNativeListening();
        return;
      }
      if (d && d.rec) {
        startNativeRec();
        return;
      }
    }
    if (voiceServer.asr) startCapture();
  }, 250);
}

function handleVoiceEvent(ev) {
  if (typeof ev === "string") {
    try {
      ev = JSON.parse(ev);
    } catch (e) {
      return;
    }
  }
  if (!ev || !voiceMode.value) return;
  if (ev.type === "audio") {
    uploadAudio(base64ToBlob(ev.data || "", ev.ext || "m4a"), ev.ext || "m4a");
    return;
  }
  if (ev.type === "partial") {
    voiceText.value = ev.text || "";
  } else if (ev.type === "result") {
    const text = String(ev.text || "").trim();
    voiceText.value = text;
    if (text) askStreaming(text);
  } else if (ev.type === "error") {
    const msg = ev.message || "语音识别失败";
    if (msg.indexOf("忙") >= 0) {
      window.setTimeout(() => {
        if (voiceMode.value) startNativeListening();
      }, 800);
      return;
    }
    voiceError.value = msg;
    if (msg.indexOf("权限") >= 0) {
      showVoiceSetup([
        "麦克风权限被拒绝。",
        "点「打开应用设置」→ 权限 → 麦克风 → 允许，然后重新发起通话。",
      ]);
    } else if (voiceState.value === "listening") {
      voiceState.value = "idle";
    }
  } else if (ev.type === "speakEnd") {
    if (voiceSpeakResolve) {
      const fn = voiceSpeakResolve;
      voiceSpeakResolve = null;
      fn();
    }
  }
}

function stopSpeaking() {
  voiceQueue = [];
  if (voiceAudio) {
    try {
      voiceAudio.pause();
      voiceAudio.currentTime = 0;
    } catch (e) {}
    voiceAudio = null;
  }
  const n = voiceNative();
  try {
    n && n.stopSpeaking();
  } catch (e) {}
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  if (voiceSpeakResolve) {
    const fn = voiceSpeakResolve;
    voiceSpeakResolve = null;
    fn();
  }
  voiceSpeaking = false;
  if (voiceMode.value) resumeListening();
}

function endCall() {
  voiceMode.value = false;
  voiceState.value = "idle";
  voiceSetupOpen.value = false;
  voiceQueue = [];
  voiceSpeaking = false;
  cleanupCapture();
  if (voiceAudio) {
    try {
      voiceAudio.pause();
    } catch (e) {}
    voiceAudio = null;
  }
  const n = voiceNative();
  try {
    n && n.stopListening();
  } catch (e) {}
  try {
    n && n.recCancel();
  } catch (e) {}
  try {
    n && n.stopSpeaking();
  } catch (e) {}
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  if (voiceSpeakResolve) {
    const fn = voiceSpeakResolve;
    voiceSpeakResolve = null;
    fn();
  }
}

function nativeRequestMic() {
  const n = voiceNative();
  if (n && n.requestMic) {
    voiceSetupOpen.value = false;
    try {
      n.requestMic();
    } catch (e) {}
    window.setTimeout(() => {
      voiceMode.value = true;
      probeAndStart();
    }, 1200);
  }
}

function nativeOpenSettings() {
  const n = voiceNative();
  if (n && n.openAppSettings) {
    try {
      n.openAppSettings();
    } catch (e) {}
  }
}

function stripForSpeech(value) {
  return String(value || "")
    .replace(/```[\s\S]*?```/g, " 代码块 ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~]/g, "")
    .replace(/^\s*[-·]\s+/gm, "")
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1200);
}

// 问题领域跟随所属部门，不再让员工手选
watch(
  [departments, user],
  () => {
    if (!user.value || admin.value) return;
    if (!allowedDomainOptions.value.length) {
      domain.value = "";
      upload.value.domain = "";
      return;
    }
    if (!allowedDomainOptions.value.includes(domain.value))
      domain.value = allowedDomainOptions.value[0];
    if (!allowedDomainOptions.value.includes(upload.value.domain))
      upload.value.domain = allowedDomainOptions.value[0];
  },
  { immediate: true }
);

defineExpose({navigate: go});

onMounted(async () => {
  loadGhStatus();
  // 加载角色列表（含客户自定义角色）。失败不阻断：兜底用内置角色名。
  call("/roles")
    .then((r) => { if (r?.items) customRoles.value = r.items; })
    .catch(() => {});
  // 探测测试环境标识。失败就当生产环境，静默忽略——不能让这个请求影响主流程。
  fetch("/preview-env.json", { credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((d) => { if (d?.demo) previewEnv.value = d; })
    .catch(() => {});
  // 接收安卓壳的语音事件
  window.__qingheVoice = handleVoiceEvent;
  try {
    const status = await call("/auth/status");
    setup.value = status.setup_required;
    user.value = status.user;
    if (user.value) {
      await loadDepartments();
      await refresh();
      if (page.value === 'team') await Promise.all([loadTeamUsers(),loadTeam()]);
    }
  } catch (e) {
    error.value = e.message;
  } finally {
    ready.value = true;
  }
  timer = setInterval(poll, 3000);
  clock = setInterval(() => (nowTick.value = Date.now()), 1000);
});
onUnmounted(() => {
  disposed = true;
  clearInterval(timer);
  clearInterval(clock);
  if (window.__qingheVoice === handleVoiceEvent) delete window.__qingheVoice;
  endCall();
});
</script>

<template>
  <div v-if="!user" class="login-screen">
    <section class="login-card">
      <div class="brand-line">
        <Sprout :size="32" /><strong>京阳智农 · 农业 AI 工作台</strong>
      </div>
      <p class="subtle">日常使用积累经验，让专家把关农业知识。</p>
      <h1>
        {{ !ready ? "连接工作台…" : setup ? "创建管理员账号" : "欢迎回来" }}
      </h1>
      <form v-if="ready && !props.embedded" @submit.prevent="authenticate">
        <label
          >账号<input
            v-model="login.username"
            autocomplete="username"
            required
            minlength="3"
            placeholder="字母、数字或下划线" /></label
        ><label v-if="setup"
          >显示名<input
            v-model="login.name"
            placeholder="可用昵称或工号" /></label
        ><label
          >密码<input
            v-model="login.password"
            type="password"
            :autocomplete="setup ? 'new-password' : 'current-password'"
            required
            minlength="10"
            maxlength="128"
        /></label>
        <p v-if="setup" class="subtle">
          首次创建管理员，之后由管理员添加员工和专家。反馈时无需再填写姓名。
        </p>
        <button class="primary" :disabled="busy">
          {{ setup ? "创建并进入" : "登录" }}
        </button>
      </form>
      <p v-if="error" class="error" role="alert">{{ error }}</p>
    </section>
  </div>
  <div v-else class="wb-layout" :class="{'wb-embedded':props.embedded}">
    <aside v-if="!props.embedded" class="wb-sidebar" :class="{ open: menuOpen }">
      <div class="brand-line">
        <Sprout :size="27" /><strong
          >京阳智农 <small>AGRI INTELLIGENCE</small></strong
        >
      </div>
      <div class="workspace-label">
        农业 AI 工作空间<small>问答 · 知识 · 专家协作</small>
      </div>

      <!-- 工作空间切换：两个产品各自独立，通过明确入口跳转，不用 iframe 硬嵌 -->
      <div class="ws-switch">
        <button class="ws-current" @click="wsMenuOpen = !wsMenuOpen">
          <Sprout :size="15" />
          <span>京阳 AI</span>
          <ChevronDown :size="14" />
        </button>
        <div v-if="wsMenuOpen" class="ws-menu">
          <div class="ws-menu-title">切换工作空间</div>
          <button class="ws-item current" disabled>
            <Sprout :size="16" />
            <span><b>京阳 AI</b><small>农业问答 · 知识 · 专家</small></span>
          </button>
          <a class="ws-item" :href="greenhousePlatformUrl" target="_blank" rel="noopener noreferrer">
            <Leaf :size="16" />
            <span><b>温室管理</b><small>实时数据 · 告警 · 设备</small></span>
            <ExternalLink :size="13" />
          </a>
          <div class="ws-hint">两个系统账号独立，首次进入需分别登录。</div>
        </div>
      </div>

      <nav>
        <template v-for="g in navGroups" :key="g.key">
          <div v-if="g.label" class="nav-group-label">{{ g.label }}</div>
          <template v-for="n in g.items" :key="n.id">
            <!-- 有子项的分组：可折叠 -->
            <button
              v-if="n.children"
              class="nav-parent"
              :class="{ active: n.children.some((c) => c.id === page) }"
              @click="toggleGroup(n.id)"
            >
              <component :is="n.icon" :size="19" />{{ n.label }}
              <ChevronDown :size="14" class="nav-caret" :class="{ open: openGroups[n.id] }" />
            </button>
            <div v-if="n.children && openGroups[n.id]" class="nav-children">
              <button
                v-for="c in n.children"
                :key="c.id"
                :class="{ active: page === c.id }"
                @click="go(c.id)"
              >
                <component :is="c.icon" :size="17" />{{ c.label }}
              </button>
            </div>
            <button v-else-if="!n.children" :class="{ active: page === n.id }" @click="go(n.id)">
              <component :is="n.icon" :size="19" />{{ n.label }}
            </button>
          </template>
        </template>
      </nav>
      <div class="wb-profile">
        <strong>{{ user.name }}</strong
        ><span>{{ roleNames[user.role] }}</span
        ><button @click="manualCheckUpdate">
          <RefreshCw :size="16" />检查更新</button
        ><button @click="logout"><LogOut :size="16" />退出登录</button>
      </div>
    </aside>
    <div class="sidebar-mask" v-if="!props.embedded && menuOpen" @click="menuOpen = false"></div>
    <main class="wb-main">
      <header v-if="!props.embedded" class="wb-top">
        <button
          class="menu-btn"
          aria-label="菜单"
          @click="menuOpen = !menuOpen"
        >
          <Menu :size="18" />
        </button>
        <span class="crumb"
          ><span class="ws-tag">京阳 AI</span> / <strong>{{ title }}</strong></span
        ><!-- 测试环境标识：由服务端注入，静态构建里没有这个信息。
             这样同一份产物既能用于测试也能用于生产，标识不会漏带。 -->
        <span v-if="previewEnv" class="preview-badge" :title="previewEnv.label">测试 · 演示数据</span>
        <span class="badge success">{{ roleNames[user.role] }}</span>
      </header>
      <div class="wb-content">
        <div class="heading">
          <div>
            <h1>{{ title }}</h1>
          </div>
          <button class="outline" :disabled="busy" @click="act(refreshCurrent)">
            <RefreshCw :size="16" />刷新
          </button>
        </div>
        <p v-if="error" class="error" role="alert">{{ error }}</p>
        <p v-if="notice" class="success-message" role="status">{{ notice }}</p>
        <!-- 温室数据：AI 侧只读视图。未接通时显示"尚未接通"，不渲染任何数值。 -->
        <template v-if="page === 'greenhouse'">
          <GreenhousePage
            :api="call"
            :platform-url="greenhousePlatformUrl"
            :can-manage="canManageUsers"
            @ask="id=>{incomingContext={greenhouse_id:String(id)};reviewIncomingGreenhouse();}"
          />
        </template>

        <template v-if="page === 'chat'">
          <section v-if="incomingContext" class="incoming-greenhouse" role="status">
            <div><b>已从温室管理进入</b><p>可预览本棚的已授权数据，再决定是否用于本轮问题。当前尚未关联数据。</p></div>
            <div><button class="primary" @click="reviewIncomingGreenhouse">预览本棚数据</button><button @click="dismissIncomingGreenhouse">暂不关联</button></div>
          </section>
          <p class="subtle intro">
            正常提问，随手选择更有帮助的回答。无需填写标注表，也可以直接继续聊。
          </p>
          <div class="chat-layout">
            <section class="panel conversation-list">
              <button class="primary" @click="newConversation">
                <Plus :size="16" />新会话</button
              >
              <div
                v-for="c in conversations"
                :key="c.id"
                :class="['conversation', { selected: c.id === conversationId }]"
              >
                <button class="conv-open" @click="selectConversation(c)">
                  <strong>{{ c.title }}</strong
                  ><small>{{ c.domain }}</small>
                </button>
                <button
                  class="conv-delete"
                  :class="{ confirming: confirmingDelete === c.id }"
                  :title="confirmingDelete === c.id ? '再次点击确认删除' : '删除会话'"
                  @click.stop="deleteConversation(c)"
                  >{{ confirmingDelete === c.id ? "确认删除？" : "删除" }}</button
                >
              </div>
              <p v-if="!conversations.length" class="subtle">
                你的会话将保存在这里。
              </p>
            </section>
            <div class="conversation-body">
              <section v-if="!turns.length" class="panel welcome">
                <Sprout :size="36" />
                <h2>今天有什么农业问题？</h2>
                <p>
                  描述作物、生育期、现场环境和你的目标，能帮助模型给出更合适的建议。
                </p>
              </section>
              <article v-for="t in turns" :key="t.id" class="turn">
                <div class="question-bubble">
                  <small
                    >第 {{ t.sequence }} 轮 · {{
                      t.candidates.every((c) => c.status === "pending")
                        ? "排队中"
                        : statusNames[t.status]
                    }}</small
                  >
                  <button
                    v-if="
                      t.status === 'generating' &&
                      !t.feedback &&
                      !t.candidates.some((c) => c.status === 'stopped')
                    "
                    class="text-button stop"
                    :disabled="busy"
                    @click="cancelTurn(t)"
                  >
                    停止
                  </button>
                  <p>
                    <span v-if="t.source === 'voice'" class="badge amber"
                      >语音</span
                    >{{ t.question }}
                  </p>
                </div>
                <div
                  class="wb-answers"
                  :class="{ single: t.candidates.length === 1 }"
                >
                  <section
                    v-for="c in t.candidates"
                    :key="c.label"
                    class="panel candidate"
                  >
                    <h3>
                      <span class="letter">{{ c.label }}</span
                      >回答 {{ c.label
                      }}<small>{{
                        c.model
                          ? `${c.provider === "local" ? "本地" : "云端"} · ${c.model}`
                          : "来源暂隐藏"
                      }}</small>
                    </h3>
                    <p class="answer-content">
                      <template v-if="c.status === 'pending'">
                        <span style="display:block;font-size:13px;color:#94a3b8;">排队中，请稍候…</span>
                      </template>
                      <template v-else>
                        <span
                          v-if="c.status === 'generating' && t.deep && !c.text"
                          style="display:block;font-size:13px;color:#7c3aed;"
                        >深度思考中… {{ elapsedSeconds(t) }}s</span>
                        <span
                          v-else-if="c.status === 'generating'"
                          style="display:block;font-size:13px;color:#7c3aed;"
                        >正在回答…</span>
                        <span
                          v-else-if="c.status === 'failed'"
                          style="display:block;font-size:13px;color:#dc2626;"
                        >{{ c.error }}</span>
                        <span
                          v-else-if="c.status === 'stopped'"
                          style="display:block;font-size:13px;color:#64748b;"
                        >已停止</span>
                        <span
                          v-else-if="c.status === 'canceled'"
                          style="display:block;font-size:13px;color:#64748b;"
                        >已取消，未生成完整回答</span>
                        <span v-if="c.text" class="cand-text">{{ c.text }}</span>
                      </template>
                    </p>
                  </section>
                </div>
                <div v-if="t.imageTask" class="panel candidate image-card">
                  <h3>
                    配图<small>{{
                      imageStatus[t.imageTask.status] || t.imageTask.status
                    }}</small>
                  </h3>
                  <template
                    v-if="
                      t.imageTask.status === 'completed' &&
                      t.imageTask.filename
                    "
                  >
                    <img
                      :src="'/api/v2/images/' + t.imageTask.id + '/file'"
                      style="
                        max-width: 100%;
                        border-radius: 6px;
                        display: block;
                        margin: 6px 0;
                      "
                      alt="配图"
                    />
                    <a
                      :href="'/api/v2/images/' + t.imageTask.id + '/file'"
                      class="text-button"
                      target="_blank"
                      rel="noopener"
                    >下载图片</a>
                  </template>
                  <span
                    v-else-if="
                      ['queued', 'running'].includes(t.imageTask.status)
                    "
                    style="color:#94a3b8;font-size:13px;"
                  >
                    {{ imageStatus[t.imageTask.status] || t.imageTask.status }}…
                  </span>
                  <span v-else style="color:#dc2626;font-size:13px;">
                    {{ t.imageTask.error || "图片生成失败" }}
                  </span>
                </div>
                <div
                  v-if="
                    t.source !== 'voice' &&
                    t.status === 'generating' &&
                    t.candidates.some((c) => c.status === 'completed') &&
                    t.candidates.some(
                      (c) => !['completed', 'failed'].includes(c.status),
                    )
                  "
                  class="feedback-bar adopt-bar"
                >
                  <span>一条已完成，可先采用它并结束另一条：</span>
                  <button
                    v-for="c in t.candidates"
                    :key="'adopt' + c.label"
                    class="choice"
                    :disabled="busy || c.status !== 'completed'"
                    @click="adopt(t, c.label)"
                  >
                    采用 {{ c.label }} 并结束另一条
                  </button>
                </div>
                <!-- 温室数据依据：让用户能确认"模型确实收到了这份数据"。
                     之前只有前端 ghContext 在显示，模型根本收不到——
                     这个区块是修复后新增的证据位。 -->
                <details v-if="t.greenhouse_context" class="references gh-ref">
                  <summary>
                    本轮参考了温室数据：{{ t.greenhouse_context.greenhouse_name || t.greenhouse_context.greenhouse_id }}
                    <span class="gh-ref-status" :class="t.greenhouse_context.data_status">
                      {{ statusText(t.greenhouse_context.data_status) }}
                    </span>
                  </summary>
                  <div v-if="t.greenhouse_context.version_changed" class="gh-ref-changed">
                    <AlertTriangle :size="12" />
                    你确认后数据已更新，以下为<strong>提交时重新读取</strong>的读数
                  </div>
                  <pre class="gh-ref-digest">{{ t.greenhouse_context.digest }}</pre>
                  <p class="gh-ref-meta">
                    取数时间：{{ fmtFullTime(t.greenhouse_context.fetched_at) }}
                    <span v-if="!t.greenhouse_context.sampled_at"> · 采样时间未知</span>
                  </p>
                </details>
                <details v-if="t.references?.length" class="references">
                  <summary>
                    本轮参考了 {{ t.references.length }} 个已审核资料片段
                  </summary>
                  <p v-for="r in t.references">
                    {{ r.name }} · v{{ r.version }} · {{ r.location }}
                  </p>
                </details>
                <div
                  v-if="t.status !== 'generating' && t.source !== 'voice'"
                  class="feedback-bar"
                >
                  <span>哪个更有帮助？</span
                  ><button
                    v-for="(label, key) in choices"
                    :key="key"
                    :class="['choice', { chosen: t.feedback?.choice === key }]"
                    :disabled="
                      busy ||
                      (['A', 'B'].includes(key) &&
                        !t.candidates.some(
                          (c) => c.label === key && c.status === 'completed',
                        ))
                    "
                    @click="feedback(t, key)"
                  >
                    {{ label }}
                  </button>
                  <details>
                    <summary>补充意见（选填）</summary>
                    <textarea
                      v-model="comments[t.id]"
                      maxlength="2000"
                      rows="2"
                      placeholder="例如：缺少具体适用条件。填写后点击上面的选择保存。"
                    />
                  </details>
                </div>
              </article>
              <form class="panel composer-v3" @submit.prevent="ask">
                <!-- 关联温室数据：默认不附加，用户主动选才进上下文。
                     必须先预览再确认——不能"点一下就把棚里数据发给模型"。 -->
                <div v-if="ghStatus?.configured" class="gh-context-bar">
                  <button
                    v-if="!ghContext"
                    type="button"
                    class="gh-ctx-add"
                    @click="openGhPicker"
                  >
                    <Leaf :size="15" />关联温室数据
                  </button>
                  <div v-else class="gh-ctx-active">
                    <Leaf :size="14" />
                    <span>
                      已关联 <b>{{ ghContext.greenhouse_name || ghContext.greenhouse_id }}</b>
                      <em v-if="ghContext.data_status !== 'fresh'" class="gh-ctx-warn">
                        （{{ statusText(ghContext.data_status) }}）
                      </em>
                    </span>
                    <button type="button" class="gh-ctx-clear" title="清除本轮温室上下文" @click="clearGhContext">
                      <X :size="13" />
                    </button>
                  </div>
                </div>

                <label v-if="!conversationId && allowedDomainOptions.length > 1"
                  >问题领域<select v-model="domain">
                    <option v-for="d in allowedDomainOptions">{{ d }}</option>
                  </select></label
                ><div
                  v-else-if="!conversationId && singleDomain"
                  class="domain-note"
                >
                  问题领域：<strong>{{ singleDomain }}</strong>
                  <small>（按你的所属部门自动确定）</small>
                </div><div
                  v-else-if="!conversationId"
                  class="domain-warn"
                >
                  还没有分配部门，请联系管理员分配后再提问。
                </div><label
                  >{{ turns.length ? "继续追问" : "你的问题"
                  }}<textarea
                    v-model="question"
                    @keydown="onComposerKeydown"
                    @paste="onComposerPaste"
                    rows="3"
                    maxlength="4000"
                    required
                    placeholder="例如：大棚湿度持续偏高，调整通风前需要检查哪些数据？"
                  />
                </label>
                <div v-if="pendingImage" class="composer-image">
                  <img
                    :src="`data:${pendingImage.mime};base64,${pendingImage.data}`"
                    alt="提问图片"
                  />
                  <span>{{ pendingImage.name }}</span>
                  <button
                    type="button"
                    class="text-button"
                    @click="clearImage"
                  >
                    移除图片
                  </button>
                </div>
                <div class="form-bottom">
                  <div class="composer-tools">
                    <span class="image-pick">
                    <label class="inline-check"
                      ><input
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif"
                        @change="pickImage"
                      /><ImagePlus :size="16" />附图片（PNG/JPG/WEBP/GIF，≤8MB，随问题发给模型）</label
                    >
                    </span>
                  <button
                    type="button"
                    class="deep-toggle"
                    :class="{ active: deep }"
                    :disabled="busy"
                    :title="deep ? '已开启：本轮使用 27B 深度思考，响应会变慢' : '开启后本轮使用 27B 深度思考，响应会变慢'"
                    @click="deep = !deep"
                  >
                    <Sparkles :size="15" />深度思考
                    <span class="deep-state">{{ deep ? "开" : "关" }}</span>
                  </button>
                </div>
                <small
                  >追问使用你采用的回答；未选择时优先沿用本地有效回答。选择修改不改写已生成的历史。</small
                ><button
                  type="button"
                  class="voice-entry"
                    :disabled="busy || turns.some((t) => t.status === 'generating')"
                    @click="startCall"
                  >
                    <Mic :size="16" />语音通话
                  </button
                  ><button
                    class="primary"
                    :disabled="
                      busy ||
                      !question.trim() ||
                      turns.some((t) => t.status === 'generating')
                    "
                  >
                    发送问题
                  </button>
                </div>
              </form>
            </div>
          </div>
        </template>
        <template v-if="page === 'reviews' && expert">
          <p class="subtle intro">
            集中处理实质分歧、负面反馈、关键操作和抽查案例。普通相似回答不常规送审。
          </p>
          <div v-if="admin" class="toolbar">
            <button
              v-for="kind in ['sft', 'dpo', 'eval']"
              class="outline"
              :disabled="busy"
              @click="exportSet(kind)"
            >
              导出 {{ kind.toUpperCase() }}
            </button>
          </div>
          <template v-if="detail"
            ><button class="text-button" @click="detail = null">
              ← 返回队列
            </button>
            <section class="panel block">
              <h2>{{ detail.review.question }}</h2>
              <p class="subtle">
                {{ detail.review.domain }} ·
                {{ statusNames[detail.review.status] }} · 合并
                {{ detail.review.turn_ids.length }} 次 · v{{
                  detail.review.revision
                }}
              </p>
              <div class="tags">
                <span
                  v-for="reason in detail.review.reasons"
                  class="badge amber"
                  >{{ reason }}</span
                >
              </div>
              <p>
                {{
                  detail.review.critical
                    ? "该案例需另一位领域专家复审。"
                    : "常规案例可由当前专家确认，后续通过抽查检查质量。"
                }}
              </p>
              <button
                class="outline"
                :disabled="
                  busy ||
                  ['approved', 'excluded'].includes(detail.review.status)
                "
                @click="reviewAction('claim')"
              >
                领取任务（30 分钟）
              </button>
            </section>
            <div class="wb-answers">
              <section
                v-for="c in detail.turn.candidates"
                class="panel candidate"
              >
                <h3>回答 {{ c.label }}</h3>
                <p class="answer-content">{{ c.text || c.error }}</p>
                <button
                  class="text-button"
                  :disabled="
                    ['approved', 'excluded'].includes(detail.review.status)
                  "
                  @click="reviewForm.answer = c.text"
                >
                  用此回答作为修订起点
                </button>
              </section>
            </div>
            <details v-if="detail.related.length" class="panel block">
              <summary>查看合并案例的不同回答</summary>
              <div v-for="t in detail.related">
                <strong>{{ t.question }}</strong>
                <p v-for="c in t.candidates" class="answer-content">
                  {{ c.label }}：{{ c.text || c.error }}
                </p>
              </div>
              <p class="subtle">
                本次审核仅发布主案例，其他出现记录用于辅助判断。
              </p>
            </details>
            <section class="panel block">
              <button class="outline" @click="showAnalysis = !showAnalysis">
                {{ showAnalysis ? "收起" : "查看" }} AI 差异分析与来源
              </button>
              <div v-if="showAnalysis">
                <p v-for="c in detail.turn.candidates">
                  {{ c.label }}：{{ c.provider }} / {{ c.model || "失败" }}
                </p>
                <p>
                  裁判：{{ statusNames[detail.turn.judge.status] }}
                  {{ detail.turn.judge.error?.message }}
                </p>
                <template v-if="detail.turn.judge.result"
                  ><p>
                    模型：{{ detail.turn.judge.result.model }} ·
                    {{
                      detail.turn.judge.result.degraded
                        ? "降级参考，不代表审核通过"
                        : ""
                    }}{{
                      detail.turn.judge.result.self_judging
                        ? " · 与回答模型相同，可能有自评偏差"
                        : ""
                    }}
                  </p>
                  <p>{{ detail.turn.judge.result.reason }}</p>
                  <p>
                    依据状态：{{ detail.turn.judge.result.evidence_status }}
                  </p>
                  <ul>
                    <li
                      v-for="s in [
                        ...detail.turn.judge.result.differences,
                        ...detail.turn.judge.result.conflicts,
                        ...detail.turn.judge.result.missing_conditions,
                      ]"
                    >
                      {{ s }}
                    </li>
                  </ul></template
                >
              </div>
              <details>
                <summary>问题依据与资料片段</summary>
                <p
                  v-for="(m, i) in detail.turn.context"
                  :key="i"
                  class="answer-content"
                >
                  {{ m.role === "user" ? "提问" : "此前采用的回答" }}：{{
                    m.content
                  }}
                </p>
                <p v-for="r in detail.turn.references" class="answer-content">
                  {{ r.name }} · {{ r.location }}：{{ r.content }}
                </p>
                <p v-if="!detail.turn.references.length">
                  本轮没有检索到已审核资料，请独立核实。
                </p>
              </details>
            </section>
            <section class="panel block">
              <h2>专家答案</h2>
              <details v-if="detail.versions?.length">
                <summary>
                  已保存的修订历史（{{ detail.versions.length }} 版）
                </summary>
                <div v-for="v in detail.versions">
                  <strong>v{{ v.revision }} · {{ v.expert.at }}</strong>
                  <p class="answer-content">{{ v.expert.answer }}</p>
                  <p>{{ v.expert.evidence }}</p>
                </div>
              </details>
              <label
                >确认原答案或修订<textarea
                  v-model="reviewForm.answer"
                  rows="7"
                  :disabled="
                    ['approved', 'excluded'].includes(detail.review.status)
                  "
                /></label
              ><label
                >依据与适用条件<textarea
                  v-model="reviewForm.evidence"
                  rows="3"
                /></label
              ><label
                >优化意见 / 排除原因<textarea
                  v-model="reviewForm.notes"
                  rows="2"
                />
              </label>
              <div
                class="toolbar"
                v-if="!['approved', 'excluded'].includes(detail.review.status)"
              >
                <button
                  class="outline"
                  :disabled="busy || !reviewForm.notes.trim()"
                  @click="reviewAction('exclude')"
                >
                  排除案例</button
                ><button
                  class="primary"
                  :disabled="
                    busy ||
                    !reviewForm.answer.trim() ||
                    !reviewForm.evidence.trim()
                  "
                  @click="reviewAction('save')"
                >
                  保存答案
                </button>
              </div>
              <div
                v-if="detail.review.status === 'awaiting_review'"
                class="approval"
              >
                <p>确认的是已保存的答案版本；修改后请先保存。</p>
                <label
                  >原始回答偏好<select v-model="reviewForm.preferred">
                    <option value="">仅标准答案，不生成 DPO</option>
                    <option value="A">原始 A 合格且优于 B</option>
                    <option value="B">原始 B 合格且优于 A</option>
                  </select></label
                ><label v-if="reviewForm.preferred" class="inline-check"
                  ><input
                    type="checkbox"
                    v-model="reviewForm.original_acceptable"
                  />已核实原始优选答案本身正确</label
                ><label class="inline-check"
                  ><input
                    type="checkbox"
                    v-model="reviewForm.issue_confirmed"
                  />本次确实发现了事实或实质质量问题（用于统计）</label
                ><button
                  class="primary"
                  :disabled="
                    busy ||
                    (!!reviewForm.preferred && !reviewForm.original_acceptable)
                  "
                  @click="reviewAction('approve')"
                >
                  确认已保存版本
                </button>
              </div>
              <p v-if="detail.review.approval" class="subtle">
                审核时间：{{ detail.review.approval.at }} · v{{
                  detail.review.approval.revision
                }}
              </p>
            </section>
          </template>
          <section v-else class="panel block">
            <div class="toolbar">
              <h2>领域评审队列</h2>
              <select v-model="reviewFilter">
                <option value="pending">待处理</option>
                <option value="all">全部</option>
              </select>
            </div>
            <button
              v-for="r in filteredReviews"
              class="list-row"
              @click="openReview(r)"
            >
              <div>
                <strong>{{ r.question }}</strong
                ><small
                  >{{ r.domain }} · {{ r.reasons.join(" / ") }} ·
                  {{ r.turn_ids.length }} 次出现</small
                >
              </div>
              <span class="badge neutral">{{ statusNames[r.status] }}</span>
            </button>
            <p v-if="!filteredReviews.length" class="empty">
              暂无需要你处理的案例。
            </p>
          </section>
        </template>
        <template v-if="page === 'images'">
          <section class="panel block">
            <h2>生成图片</h2>
            <p class="subtle intro">
              输入提示词生成图片（本地 FLUX 模型，1024×1024 约 10–20 秒）。
              建议使用英文提示词，贴合度更佳；含精确中文文字的海报请后期排版叠加。
            </p>
            <div class="field-grid">
              <label
                >尺寸<select v-model.number="imageForm.size">
                  <option :value="768">768×768</option>
                  <option :value="1024">1024×1024</option>
                </select></label
              >
            </div>
            <textarea
              v-model="imageForm.prompt"
              rows="3"
              maxlength="2000"
              style="
                width: 100%;
                box-sizing: border-box;
                padding: 10px 12px;
                font: inherit;
                border: 1px solid #d5ddd4;
                border-radius: 6px;
              "
              placeholder="例如：smart greenhouse interior, tomato plants on hydroponic gutters, ripe red fruits, bright daylight"
            ></textarea>
            <button
              class="primary"
              :disabled="imageSubmitting"
              @click="submitImage"
            >
              <ImagePlus :size="16" />{{ imageSubmitting ? "提交中…" : "生成图片" }}
            </button>
          </section>
          <section class="panel block">
            <h2>我的任务</h2>
            <p v-if="!imageTasks.length" class="empty">还没有图片任务。</p>
            <div v-for="t in imageTasks" :key="t.id" class="list-row">
              <div style="flex: 0 0 128px">
                <img
                  v-if="t.status === 'completed'"
                  :src="imageUrl(t.id)"
                  :alt="t.prompt"
                  loading="lazy"
                  style="
                    width: 128px;
                    height: 128px;
                    object-fit: cover;
                    border-radius: 6px;
                    display: block;
                  "
                />
                <span v-else class="badge neutral">
                  {{ imageStatus[t.status] || t.status }}
                </span>
              </div>
              <div style="flex: 1">
                <strong>{{ t.prompt }}</strong>
                <small>
                  {{ t.width }}×{{ t.height }}
                  <span v-if="t.status === 'completed'">
                    · {{ new Date(t.completed_at).toLocaleString() }}
                  </span>
                  <span v-if="t.error" class="badge danger">{{ t.error }}</span>
                </small>
              </div>
              <div style="flex: 0 0 auto">
                <a
                  v-if="t.status === 'completed'"
                  class="text-button"
                  :href="imageUrl(t.id)"
                  :download="'qhe_' + t.id + '.png'"
                  >下载</a
                >
                <button
                  v-if="['queued', 'running'].includes(t.status)"
                  class="text-button"
                  @click="cancelImage(t.id)"
                >
                  取消
                </button>
              </div>
            </div>
          </section>
        </template>
        <template v-if="page === 'documents'">
          <p class="subtle intro">
            上传经验资料，解析清洗后交由领域专家审核。只有已发布文本参与问答检索。
          </p>
          <section class="panel block" v-if="!doc">
            <h2>上传资料</h2>
                <div class="field-grid">
                  <label v-if="allowedDomainOptions.length > 1"
                    >领域<select v-model="upload.domain">
                      <option v-for="d in allowedDomainOptions">{{ d }}</option>
                    </select></label
                  ><label v-else-if="singleDomain"
                    >领域<input :value="singleDomain" readonly /></label
                  ><label v-else
                    >领域<input value="未分配部门，请联系管理员" readonly /></label
                  ><label
                >来源 / 版本<input
                  v-model="upload.source"
                  placeholder="如：园区种植 SOP 2026.10" /></label
              ><label
                >农业标签<input
                  v-model="upload.tags"
                  placeholder="作物、品种、生育期、棚号" /></label
              ><label
                >文件<input
                  type="file"
                  accept=".txt,.md,.csv,.jsonl,.docx,.pdf,.xlsx"
                  @change="file = $event.target.files[0]"
              /></label>
            </div>
            <p class="subtle">
              支持 TXT、MD、CSV、JSONL、DOCX、文字 PDF、XLSX，单个最大 8
              MB。扫描 PDF 需先 OCR。
            </p>
                            <button
                  class="primary"
                  :disabled="busy || !file || !allowedDomainOptions.length"
                  @click="uploadFile"
                >
                  <Upload :size="16" />上传并清洗
                </button>
          </section>
          <template v-if="doc"
            ><button class="text-button" @click="doc = null">← 返回资料</button>
            <section class="panel block">
              <h2>{{ doc.name }}</h2>
              <p>
                <span
                  class="badge"
                  :class="docStatusClass(doc.status)"
                  >{{ statusNames[doc.status] }}</span
                >
                · {{ doc.domain }} · {{ doc.source }} · v{{ doc.revision }}
              </p>
              <p class="subtle">标签：{{ doc.tags || "未填写" }}</p>
              <details v-if="doc.versions?.length">
                <summary>已发布版本（{{ doc.versions.length }} 版）</summary>
                <div v-for="v in doc.versions">
                  <strong>v{{ v.revision }} · {{ v.review.at }}</strong>
                  <pre class="document-text">{{ v.text }}</pre>
                </div>
              </details>
              <a
                v-if="doc.owner === user.id || mayReviewDoc(doc)"
                class="text-button"
                :href="`/api/v2/documents/${doc.id}/original`"
                >下载原文件</a
              >
              <p class="error" v-if="doc.error">{{ doc.error }}</p>
              <p v-for="w in doc.warnings" class="warning">{{ w }}</p>
              <p v-if="doc.near_duplicates?.length" class="warning">
                疑似相似资料：{{
                  doc.near_duplicates.map((d) => d.name).join("、")
                }}；请人工核实。
              </p>
              <p v-if="doc.blocking" class="warning">
                {{
                  doc.blocking.status === "blocked"
                    ? "被拦截规则命中，暂不能发布，需人工核实后处理"
                    : "命中提示规则，发布前请留意"
                }}：{{
                  doc.blocking.hits
                    .map((h) => `「${h.name}」命中「${h.matched}」`)
                    .join("、")
                }}
              </p>
              <details v-if="doc.cleaned_text">
                <summary>查看自动清洗结果（含原始位置）</summary>
                <pre class="document-text">{{ doc.cleaned_text }}</pre>
              </details>
              <template
                v-if="
                  mayReviewDoc(doc) &&
                  ['pending', 'published', 'rejected', 'blocked'].includes(
                    doc.status,
                  )
                "
                ><p v-if="doc.status === 'blocked'" class="warning">
                  发布或退回将视为人工处理被拦截资料，处理后拦截标记清除。
                </p>
                <label
                  >审核文本<textarea v-model="docForm.text" rows="14" /></label
                ><label
                  >来源核实与适用条件<textarea
                    v-model="docForm.evidence"
                    rows="2"
                  /></label
                ><label class="inline-check"
                  ><input
                    v-model="docForm.checked"
                    type="checkbox"
                  />已核实资料来源、适用范围及敏感信息</label
                ><button
                  class="primary"
                  :disabled="
                    busy ||
                    !docForm.checked ||
                    !docForm.text ||
                    !docForm.evidence
                  "
                  @click="documentAction('publish')"
                >
                  审核并发布新版本</button
                ><label>退回原因<input v-model="docForm.reason" /></label
                ><button
                  class="outline"
                  :disabled="busy || !docForm.reason"
                  @click="documentAction('reject')"
                >
                  退回资料
                </button>
                <div v-if="doc.status === 'published'" class="approval">
                  <label
                    >根据这份资料提出一个案例问题<textarea
                      v-model="docQuestion"
                      rows="2"
                      maxlength="4000"
                    /></label
                  ><button
                    class="outline"
                    :disabled="busy || !docQuestion.trim()"
                    @click="makeTrainingQuestion"
                  >
                    生成候选问答
                  </button>
                  <p class="subtle">问答仍需经过专家审核才能进入训练集。</p>
                </div></template
              >
              <template
                v-if="
                  mayReviewDoc(doc) &&
                  ['pending', 'published', 'rejected', 'blocked'].includes(
                    doc.status,
                  )
                "
                ><section class="panel block">
                  <div class="toolbar">
                    <h2>结构化农业标注</h2>
                    <span
                      class="badge"
                      :class="annotationStatus.class"
                      >{{ annotationStatus.text }}</span
                    >
                  </div>
                  <p class="subtle">
                    用统一字段描述每条知识：作物、生育期、栽培方式、适用条件、来源位置与核实状态。原文没有的信息保留为空（未提供），不要猜测。
                  </p>
                  <button
                    class="outline"
                    :disabled="busy || suggesting"
                    @click="suggestAnnotation"
                  >
                    生成 AI 建议标注
                  </button>
                  <p v-if="suggested" class="subtle">
                    已按 AI 建议（{{ suggested.model }}，基于
                    {{ suggested.source_used === "cleaned" ? "清洗文本" : "审核文本"
                    }}）填入表单，请逐项核对。
                  </p>
                  <div class="field-grid">
                    <label
                      >标题（必填）<input
                        v-model="annotationForm.title"
                        maxlength="200" /></label
                    ><label
                      >知识类型<select v-model="annotationForm.knowledge_type">
                        <option value="">未提供</option>
                        <option
                          v-for="k in [
                            '种植知识',
                            '操作规程',
                            '设备说明',
                            '销售知识',
                            '案例记录',
                          ]"
                        >
                          {{ k }}
                        </option>
                      </select></label
                    ><label
                      >作物<input
                        v-model="annotationForm.crop"
                        maxlength="120" /></label
                    ><label
                      >品种<input
                        v-model="annotationForm.variety"
                        maxlength="120" /></label
                    ><label
                      >生育期<input
                        v-model="annotationForm.growth_stage"
                        maxlength="120" /></label
                    ><label
                      >栽培方式<input
                        v-model="annotationForm.cultivation_method"
                        maxlength="200" /></label
                    ><label
                      >地区<input
                        v-model="annotationForm.region"
                        maxlength="200" /></label
                    ><label
                      >大棚 / 设施<input
                        v-model="annotationForm.greenhouse"
                        maxlength="120"
                    /></label>
                  </div>
                  <label
                    >要点概述<textarea
                      v-model="annotationForm.summary"
                      rows="2"
                      maxlength="4000" /></label
                  ><label
                    >适用条件（每行一条）<textarea
                      v-model="annotationForm.applicable_conditions"
                      rows="2" /></label
                  ><label
                    >不适用 / 排除情况（每行一条）<textarea
                      v-model="annotationForm.exclusions"
                      rows="2" /></label
                  ><label
                    >关键词（每行一条）<textarea
                      v-model="annotationForm.keywords"
                      rows="2" /></label
                  ><label
                    >来源位置（段落 / 片段，每行一条）<textarea
                      v-model="annotationForm.evidence_locations"
                      rows="2" /></label
                  ><label
                    >待核实事项（每行一条）<textarea
                      v-model="annotationForm.verification_notes"
                      rows="2" /></label
                  >
                  <div class="button-row">
                    <button
                      class="primary"
                      :disabled="busy || !annotationForm.title"
                      @click="saveAnnotation"
                    >
                      保存草稿
                    </button>
                    <button
                      class="outline"
                      :disabled="busy || !annotation?.annotation"
                      @click="approveAnnotation"
                    >
                      确认标注
                    </button>
                    <label class="inline-check"
                      ><input
                        v-model="annotationEvidence"
                      />已对照原文核实，未提供的字段未被猜测</label
                    >
                  </div>
                  <p v-if="annotation?.stale" class="warning">
                    资料已更新版本，需重新核对标注后再确认。
                  </p>
                </section></template
              >
              <pre v-else-if="doc.approved_text" class="document-text">{{
                doc.approved_text
              }}</pre>
            </section></template
          >
          <section v-else class="panel block">
            <h2>资料库</h2>
            <button class="list-row" v-for="d in docs" @click="openDoc(d)">
              <div>
                <strong>{{ d.name }}</strong
                ><small
                  >{{ d.domain }} · {{ d.source }} ·
                  {{ Math.ceil(d.size / 1024) }} KB</small
                >
              </div>
              <span
                class="badge"
                :class="docStatusClass(d.status)"
                >{{ statusNames[d.status] }}</span
              >
            </button>
            <p v-if="!docs.length" class="empty">还没有可见资料。</p>
          </section>
        </template>
        <template v-if="page === 'team'">
          <div class="team-page">
            <header class="team-head">
              <p class="subtle team-sub">
                只读查看员工问答 · {{ admin || user.scope_all ? "全部部门" : "本部门" }}
              </p>
              <div class="team-kpis">
                <div><strong>{{ teamStats.conversations || 0 }}</strong><span>会话</span></div>
                <div><strong>{{ teamStats.turns || 0 }}</strong><span>提问</span></div>
                <div><strong>{{ teamStats.people || 0 }}</strong><span>参与人</span></div>
                <div><strong>{{ teamStats.today || 0 }}</strong><span>今日</span></div>
                <div><strong>{{ teamStats.voice || 0 }}</strong><span>语音会话</span></div>
              </div>
            </header>

            <div class="team-filters">
              <input
                v-model="teamFilters.q"
                placeholder="搜索问题标题…"
                @keyup.enter="loadTeam()"
              />
              <div class="sel">
                <button type="button" class="sel-btn" @click.stop="toggleTeamFilter('dept')">
                  <span>{{ teamFilters.dept || "全部部门" }}</span>
                </button>
                <div v-if="teamOpen === 'dept'" class="sel-menu">
                  <button type="button" :class="{ active: !teamFilters.dept }" @click.stop="pickTeamFilter('dept', '')">全部部门</button>
                  <button
                    v-for="d in teamDepartments"
                    :key="d.id"
                    type="button"
                    :class="{ active: teamFilters.dept === d.name }"
                    @click.stop="pickTeamFilter('dept', d.name)"
                  >{{ d.name }}</button>
                </div>
              </div>
              <div class="sel">
                <button type="button" class="sel-btn" @click.stop="toggleTeamFilter('owner')">
                  <span>{{ teamOwnerName }}</span>
                </button>
                <div v-if="teamOpen === 'owner'" class="sel-menu">
                  <button type="button" :class="{ active: !teamFilters.owner }" @click.stop="pickTeamFilter('owner', '')">全部成员</button>
                  <button
                    v-for="u in teamUsers"
                    :key="u.id"
                    type="button"
                    :class="{ active: teamFilters.owner === u.id }"
                    @click.stop="pickTeamFilter('owner', u.id)"
                  >{{ u.name }}</button>
                </div>
              </div>
              <div class="sel">
                <button type="button" class="sel-btn" @click.stop="toggleTeamFilter('range')">
                  <span>{{ teamRangeLabel }}</span>
                </button>
                <div v-if="teamOpen === 'range'" class="sel-menu">
                  <button
                    v-for="r in teamRanges"
                    :key="r.value"
                    type="button"
                    :class="{ active: teamFilters.range === r.value }"
                    @click.stop="pickTeamFilter('range', r.value)"
                  >{{ r.label }}</button>
                </div>
              </div>
              <div v-if="teamOpen" class="sel-mask" @click="teamOpen = ''"></div>
            </div>

            <div class="team-layout">
              <section class="team-list panel">
                <div v-if="teamLoading" class="team-empty">加载中…</div>
                <template v-else>
                  <button
                    v-for="c in teamConvs"
                    :key="c.id"
                    :class="['team-row', { active: teamConv && teamConv.id === c.id }]"
                    @click="openTeamConv(c)"
                  >
                    <span class="team-avatar">{{ (c.owner_name || "?").slice(0, 1) }}</span>
                    <span class="team-row-main">
                      <span class="team-row-top">
                        <strong>{{ c.owner_name }}</strong>
                        <small>{{ relativeTime(c.last_at) }}</small>
                      </span>
                      <span class="team-row-title">{{ c.title }}</span>
                      <span class="team-row-meta">
                        <span class="chip">{{ c.domain }}</span>
                        <span v-if="c.has_voice" class="chip amber">语音</span>
                        <span class="chip">{{ c.turn_count }} 轮</span>
                      </span>
                    </span>
                  </button>
                  <p v-if="!teamConvs.length" class="team-empty">没有符合条件的提问。</p>
                  <div class="team-pager">
                    <button
                      class="outline"
                      :disabled="teamPage <= 1"
                      @click="teamPage--; loadTeam(false)"
                    >上一页</button>
                    <span>{{ teamPage }} / {{ Math.max(1, Math.ceil(teamTotal / 20)) }}</span>
                    <button
                      class="outline"
                      :disabled="teamPage >= Math.ceil(teamTotal / 20)"
                      @click="teamPage++; loadTeam(false)"
                    >下一页</button>
                  </div>
                </template>
              </section>

              <section class="team-detail panel">
                <template v-if="teamConv">
                  <header class="team-detail-head">
                    <div>
                      <h2>{{ teamConv.title }}</h2>
                      <p class="subtle">
                        {{ teamConv.owner_name }} · {{ teamConv.domain }} ·
                        {{ teamConv.turn_count }} 轮 · {{ formatTime(teamConv.created_at) }}
                      </p>
                    </div>
                    <span class="chip">只读</span>
                  </header>
                  <div class="team-thread">
                    <div v-for="t in teamTurns" :key="t.id" class="team-msg">
                      <div class="team-bubble q">
                        <div class="team-who">{{ t.owner_name }}</div>
                        {{ t.question }}
                      </div>
                      <div v-for="c in t.candidates" :key="c.label" class="team-bubble a">
                        <div class="team-who">
                          AI · {{ statusNames[t.status] || t.status }}
                          <span v-if="t.source === 'voice'" class="chip amber">语音</span>
                        </div>
                        <div class="team-answer">{{ c.text || statusNames[c.status] || "无内容" }}</div>
                      </div>
                    </div>
                  </div>
                </template>
                <div v-else class="team-empty">从左侧选择一条会话查看。</div>
              </section>
            </div>
          </div>
        </template>
        <template v-if="page === 'users' && canManageUsers">
          <div class="org-page">
            <header class="org-head">
              <div>
                <p class="subtle">
                  按部门筛选员工，编辑角色与账号状态。{{
                    admin ? "部门可新增、重命名、停用。" : "仅显示你负责的部门。"
                  }}
                </p>
              </div>
              <button class="primary" @click="openNewUser">＋ 新增员工</button>
            </header>

            <!-- ── 角色管理 ──
                 放在员工列表之前：角色是"先定义再分配"的东西，
                 客户通常先想清楚要哪些角色，再给人分配。 -->
            <section class="panel role-block">
              <header class="role-head">
                <div>
                  <h2>角色与权限</h2>
                  <p class="subtle">
                    内置 4 个角色由系统保证语义，不可修改或删除。自定义角色可以自由组合权限点。
                  </p>
                </div>
                <button class="ghost" @click="openNewRole">＋ 新建角色</button>
              </header>

              <p v-if="roleErr" class="role-alert bad">{{ roleErr }}</p>
              <p v-if="roleMsg" class="role-alert ok">{{ roleMsg }}</p>

              <div class="role-grid">
                <article
                  v-for="r in roles"
                  :key="r.key"
                  class="role-card"
                  :class="{ builtin: r.builtin }"
                >
                  <header>
                    <strong>{{ r.name }}</strong>
                    <span class="chip" :class="r.builtin ? '' : 'amber'">
                      {{ r.builtin ? "内置" : "自定义" }}
                    </span>
                  </header>
                  <code class="role-key">{{ r.key }}</code>
                  <p class="role-perms">
                    <template v-if="!r.permissions.length">
                      <span class="subtle">无附加权限（只能看自己部门）</span>
                    </template>
                    <template v-else>
                      <span v-for="p in r.permissions" :key="p" class="perm-tag">
                        {{ permLabel(p) }}
                      </span>
                    </template>
                  </p>
                  <footer v-if="!r.builtin">
                    <button class="ghost sm" @click="openEditRole(r)">编辑</button>
                    <button class="ghost sm danger" @click="removeRole(r)">删除</button>
                  </footer>
                  <footer v-else class="role-locked">内置角色不可改</footer>
                </article>
              </div>

              <!-- 编辑面板：用行内展开而不是弹窗，避免多层遮罩 -->
              <div v-if="roleEditing" class="role-editor">
                <header>
                  <strong>{{ roleEditing.key ? "编辑角色" : "新建角色" }}</strong>
                  <button class="ghost sm" @click="roleEditing = null">收起</button>
                </header>
                <div class="role-form">
                  <label>
                    <span>角色标识（英文，创建后不可改）</span>
                    <input
                      v-model="roleEditing.key"
                      :disabled="!!roles.find((x) => x.key === roleEditing.key)"
                      placeholder="例如 auditor"
                    />
                  </label>
                  <label>
                    <span>显示名称</span>
                    <input v-model="roleEditing.name" placeholder="例如 只读审计员" />
                  </label>
                </div>
                <div class="role-perm-picker">
                  <div class="role-perm-label">权限点</div>
                  <label
                    v-for="p in permCatalog"
                    :key="p.key"
                    class="perm-check"
                    :class="{ on: roleEditing.permissions.includes(p.key) }"
                  >
                    <input
                      type="checkbox"
                      :checked="roleEditing.permissions.includes(p.key)"
                      @change="togglePerm(p.key)"
                    />
                    <span>{{ permLabel(p.key) }}</span>
                    <code>{{ p.key }}</code>
                  </label>
                </div>
                <footer class="role-editor-foot">
                  <button class="primary" @click="saveRole">保存</button>
                  <button class="ghost" @click="roleEditing = null">取消</button>
                </footer>
              </div>
            </section>

            <div class="org-layout">
              <aside class="panel org-side">
                <button
                  class="org-side-item"
                  :class="{ active: deptFilter === 'all' }"
                  @click="deptFilter = 'all'"
                >
                  <span>全部员工</span
                  ><span class="org-side-count">{{ users.length }}</span>
                </button>
                <button
                  class="org-side-item"
                  :class="{ active: deptFilter === 'none' }"
                  @click="deptFilter = 'none'"
                >
                  <span>未分配部门</span
                  ><span class="org-side-count">{{ unassignedCount }}</span>
                </button>
                <div class="org-side-sep"></div>
                <div class="org-side-label">部门</div>
                <div
                  v-for="d in activeDepts"
                  :key="d.id"
                  class="org-side-row"
                >
                  <button
                    class="org-side-item"
                    :class="{ active: deptFilter === d.id }"
                    @click="deptFilter = d.id"
                  >
                    <span>{{ d.name }}</span
                    ><span class="org-side-count">{{ deptCount(d.id) }}</span>
                  </button>
                  <div v-if="admin" class="org-more">
                    <button
                      class="org-more-btn"
                      @click.stop="deptMenu = deptMenu === d.id ? '' : d.id"
                    >
                      ⋯
                    </button>
                    <div v-if="deptMenu === d.id" class="org-menu">
                      <button @click.stop="openEditDept(d)">重命名</button>
                      <button
                        @click.stop="
                          toggleDept(d);
                          deptMenu = '';
                        "
                      >
                        {{ d.active !== false ? "停用" : "启用" }}
                      </button>
                      <button
                        class="danger"
                        :disabled="d.user_count > 0 || d.entry_count > 0"
                        :title="
                          d.user_count > 0 || d.entry_count > 0
                            ? '有员工或条目，只能停用'
                            : '删除部门'
                        "
                        @click.stop="
                          deleteDept(d);
                          deptMenu = '';
                        "
                      >
                        删除
                      </button>
                    </div>
                  </div>
                </div>
                <template v-if="inactiveDepts.length">
                  <div class="org-side-label">已停用</div>
                  <div
                    v-for="d in inactiveDepts"
                    :key="d.id"
                    class="org-side-row"
                  >
                    <button
                      class="org-side-item muted"
                      :class="{ active: deptFilter === d.id }"
                      @click="deptFilter = d.id"
                    >
                      <span>{{ d.name }}</span
                      ><span class="org-side-count">{{ deptCount(d.id) }}</span>
                    </button>
                    <div v-if="admin" class="org-more">
                      <button
                        class="org-more-btn"
                        @click.stop="deptMenu = deptMenu === d.id ? '' : d.id"
                      >
                        ⋯
                      </button>
                      <div v-if="deptMenu === d.id" class="org-menu">
                        <button @click.stop="openEditDept(d)">重命名</button>
                        <button
                          @click.stop="
                            toggleDept(d);
                            deptMenu = '';
                          "
                        >
                          启用
                        </button>
                        <button
                          class="danger"
                          :disabled="d.user_count > 0 || d.entry_count > 0"
                          @click.stop="
                            deleteDept(d);
                            deptMenu = '';
                          "
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  </div>
                </template>
                <button v-if="admin" class="org-add-dept" @click="openNewDept">
                  ＋ 新增部门
                </button>
              </aside>

              <section class="panel org-main">
                <div class="org-toolbar">
                  <input v-model="empSearch" placeholder="搜索姓名 / 账号" />
                  <select v-model="empRole">
                    <option value="">全部角色</option>
                    <option value="employee">普通员工</option>
                    <option value="expert">领域专家</option>
                    <option value="manager">部门管理员</option>
                    <option value="admin">系统管理员</option>
                  </select>
                  <select v-model="empStatus">
                    <option value="">全部状态</option>
                    <option value="active">启用</option>
                    <option value="inactive">停用</option>
                  </select>
                  <button class="outline" @click="resetEmpFilters">重置</button>
                </div>

                <div class="org-table">
                  <div class="org-thead">
                    <span>姓名 / 账号</span><span>所属部门</span
                    ><span>角色</span><span>状态</span><span>操作</span>
                  </div>
                  <div v-for="u in pagedEmployees" :key="u.id" class="org-trow">
                    <div class="org-cell-name">
                      <strong>{{ u.name || u.username }}</strong>
                      <small v-if="u.name && u.name !== u.username">{{
                        u.username
                      }}</small>
                    </div>
                    <div class="org-cell-depts">
                      <template v-if="(u.dept_ids || []).length">
                        <span
                          v-for="id in (u.dept_ids || []).slice(0, 2)"
                          :key="id"
                          class="org-dept-chip"
                          >{{ deptName(id) }}</span
                        >
                        <span
                          v-if="u.dept_ids.length > 2"
                          class="org-dept-more"
                          :title="u.dept_ids.map(deptName).join('、')"
                          >+{{ u.dept_ids.length - 2 }}</span
                        >
                      </template>
                      <span v-else class="org-dept-none">待分配</span>
                    </div>
                    <div class="org-cell-role">
                      <span class="badge" :class="roleBadge(u.role)">{{
                        roleNames[u.role]
                      }}</span>
                      <span
                        v-if="u.scope_all"
                        class="badge amber"
                        title="数据范围：全部部门（含以后新增）"
                        >全部部门</span
                      >
                    </div>
                    <div class="org-cell-status" :class="{ off: !u.active }">
                      <i></i>{{ u.active ? "启用" : "停用" }}
                    </div>
                    <div class="org-cell-actions">
                      <button class="link" @click="openEditUser(u)">编辑</button>
                    </div>
                  </div>
                  <p v-if="!filteredEmployees.length" class="empty-inline">
                    没有符合条件的员工。
                  </p>
                </div>

                <div class="org-pager">
                  <span>共 {{ filteredEmployees.length }} 人</span>
                  <span class="org-pager-pages">
                    <button
                      class="outline"
                      :disabled="empPage <= 1"
                      @click="empPage--"
                    >
                      上一页
                    </button>
                    <span>第 {{ empPage }} / {{ empPageCount }} 页</span>
                    <button
                      class="outline"
                      :disabled="empPage >= empPageCount"
                      @click="empPage++"
                    >
                      下一页
                    </button>
                  </span>
                </div>
              </section>
            </div>

            <div
              v-if="panelOpen"
              class="org-drawer-mask"
              @click="closeUserPanel"
            ></div>
            <aside v-if="panelOpen" class="org-drawer">
              <header class="org-drawer-head">
                <div>
                  <h3>{{ account.id ? "编辑员工" : "新增员工" }}</h3>
                  <small>{{ account.id ? account.username : "创建一个新账号" }}</small>
                </div>
                <button class="org-drawer-close" @click="closeUserPanel">×</button>
              </header>
              <form class="org-drawer-body" @submit.prevent="saveUser">
                <section class="drawer-section">
                  <h4>基本信息</h4>
                  <label
                    >显示姓名<input
                      v-model="account.name"
                      placeholder="昵称或工号" /></label
                  ><label
                    >登录账号<input v-model="account.username" required /></label
                  >
                  <div class="drawer-inline">
                    <span>账号状态</span>
                    <label class="inline-check"
                      ><input
                        type="radio"
                        :value="true"
                        v-model="account.active"
                      />启用</label
                    >
                    <label class="inline-check"
                      ><input
                        type="radio"
                        :value="false"
                        v-model="account.active"
                      />停用</label
                    >
                  </div>
                </section>

                <section class="drawer-section">
                  <h4>部门与权限</h4>
                  <div class="drawer-field">
                    <span>所属部门</span>
                    <div class="dept-chips">
                      <span
                        v-for="id in account.dept_ids"
                        :key="id"
                        class="dept-chip"
                        >{{ deptName(id)
                        }}<button
                          type="button"
                          @click="removeAccountDept(id)"
                        >
                          ×
                        </button></span
                      >
                      <select
                        class="dept-add"
                        :disabled="account.scope_all"
                        @change="
                          addAccountDept($event.target.value);
                          $event.target.value = '';
                        "
                      >
                        <option value="">＋ 选择部门</option>
                        <option
                          v-for="d in accountDeptOptions"
                          :key="d.id"
                          :value="d.id"
                        >
                          {{ d.name }}
                        </option>
                      </select>
                    </div>
                  </div>
                  <label
                    >角色<select v-model="account.role">
                      <option
                        v-for="(label, key) in assignableRoles"
                        :key="key"
                        :value="key"
                      >
                        {{ label }}
                      </option>
                    </select></label
                  >
                  <label v-if="admin" class="inline-check scope-check">
                    <input type="checkbox" v-model="account.scope_all" />
                    全部部门（含以后新增）
                  </label>
                  <p v-if="admin" class="drawer-hint">
                    这是数据范围，可查看和管理全部部门的员工与资料，不等同于系统管理员。
                  </p>
                  <p class="drawer-hint">
                    {{
                      account.role === "manager"
                        ? "可管理所选部门内的员工与资料，不能授予超出范围的权限。"
                        : "可访问所选部门的问答与资料。"
                    }}
                  </p>
                </section>

                <section class="drawer-section">
                  <h4>账号安全</h4>
                  <label
                    >{{
                      account.id ? "重置密码（留空不改）" : "初始密码"
                    }}<input
                      v-model="account.password"
                      type="password"
                      autocomplete="new-password"
                      :required="!account.id"
                      minlength="10"
                      maxlength="128" /></label
                  >
                </section>
              </form>
              <footer class="org-drawer-foot">
                <button type="button" class="outline" @click="closeUserPanel">
                  取消</button
                ><button
                  type="button"
                  class="primary"
                  :disabled="busy"
                  @click="saveUser"
                >
                  保存
                </button>
              </footer>
            </aside>

            <div
              v-if="deptDialog"
              class="org-modal-mask"
              @click.self="deptDialog = false"
            >
              <div class="org-modal">
                <h3>{{ editingDept ? "重命名部门" : "新增部门" }}</h3>
                <input
                  v-model="deptForm.name"
                  placeholder="部门名称"
                  @keyup.enter="saveDept"
                />
                <div class="org-modal-foot">
                  <button class="outline" @click="deptDialog = false">
                    取消</button
                  ><button class="primary" :disabled="busy" @click="saveDept">
                    保存
                  </button>
                </div>
              </div>
            </div>
          </div>
        </template>
        <template v-if="page === 'settings' && admin"
          ><p class="subtle intro">
            回答和裁判分别配置。密钥仅保存在服务器，不回传浏览器。兼容接口填写包含
            /v1 等前缀的基础地址，不含 /chat/completions。
          </p>
          <section v-for="(model, role) in models" class="panel block">
            <h2>
              {{
                {
                  local: "本地回答",
                  cloud: "云端回答",
                  judge: "独立 AI 裁判",
                  fallback: "备用本地裁判",
                }[role]
              }}
            </h2>
            <p class="subtle">
              {{
                model.configured
                  ? "已配置，实际连通性以调用结果为准"
                  : "待配置"
              }}{{ role === "judge" ? "；建议使用不同于回答模型的模型" : "" }}
            </p>
            <div class="field-grid">
              <label
                >接口类型<select v-model="model.adapter">
                  <option value="ollama">Ollama</option>
                  <option value="compatible">OpenAI 兼容格式</option>
                </select></label
              ><label
                >基础地址<input
                  v-model="model.base_url"
                  placeholder="https://供应商地址/v1" /></label
              ><label>模型名称<input v-model="model.model" /></label
              ><label v-if="model.adapter === 'compatible'"
                >API 密钥<input
                  v-model="model.api_key"
                  type="password"
                  autocomplete="new-password"
                  :placeholder="
                    model.key_configured ? '已保存，留空不修改' : '尚未配置'
                  "
              /></label>
            </div>
            <div class="field-grid">
              <label
                >输入单价（元 / 百万 token，选填）<input
                  v-model="model.input_price"
                  type="number"
                  min="0"
                  step="any"
                  placeholder="留空不估算" /></label
              ><label
                >输出单价（元 / 百万 token，选填）<input
                  v-model="model.output_price"
                  type="number"
                  min="0"
                  step="any"
                  placeholder="留空不估算"
              /></label>
            </div>
            <label v-if="role === 'fallback'" class="inline-check"
              ><input
                type="checkbox"
                v-model="model.enabled"
              />云端裁判失败后启用（结果始终标记为降级）</label
            ><label v-if="model.key_configured" class="inline-check"
              ><input
                type="checkbox"
                v-model="model.clear_key"
              />清除已保存密钥</label
            ><button class="primary" :disabled="busy" @click="saveModel(role)">
              保存此配置
            </button>
          </section>
          <section class="panel block">
            <h2>自动分流规则</h2>
            <div class="field-grid">
              <label
                >普通样本抽查比例（0–1）<input
                  type="number"
                  v-model.number="rules.sample_rate"
                  min="0"
                  max="1"
                  step="0.01" /></label
              ><label
                >每日普通新评审预算<input
                  type="number"
                  v-model.number="rules.review_daily_limit"
                  min="1"
                  max="1000" /></label
              ><label
                >云端裁判最多尝试次数<input
                  type="number"
                  v-model.number="rules.judge_attempts"
                  min="1"
                  max="5"
              /></label>
            </div>
            <p class="subtle">
              关键冲突和操作不受普通预算限制；超额案例保留在待分配队列。
            </p>
            <button class="primary" :disabled="busy" @click="saveRules">
              保存分流规则
            </button>
          </section>
          <section class="panel block">
            <h2>入库拦截规则</h2>
            <p class="subtle">
              资料上传清洗完成后自动匹配；命中「拦截」的文档不能发布，需专家人工核实后处理；命中「提示」仅标记提醒。关键词按空格或逗号分隔，任一命中即触发。
            </p>
            <div class="field-grid">
              <label
                >规则名称<input v-model="ruleForm.name" placeholder="如：联系方式泄露" /></label
              ><label
                >类型<select v-model="ruleForm.kind">
                  <option value="keyword">关键词</option>
                  <option value="regex">正则表达式</option>
                </select></label
              ><label
                >规则内容<input
                  v-model="ruleForm.pattern"
                  placeholder="关键词用空格或逗号分隔；正则直接填写表达式" /></label
              ><label
                >命中动作<select v-model="ruleForm.action">
                  <option value="block">拦截（不能发布）</option>
                  <option value="flag">提示（仅标记）</option>
                </select></label
              ><label
                >备注（选填）<input v-model="ruleForm.note" /></label
              >
            </div>
            <button
              class="primary"
              :disabled="busy || !ruleForm.name.trim() || !ruleForm.pattern.trim()"
              @click="saveBlockRule"
            >
              添加规则
            </button>
            <div v-for="r in blockRules" class="list-row">
              <div>
                <strong>{{ r.name }}</strong
                ><small
                  >{{ r.kind === "regex" ? "正则" : "关键词" }} ·
                  {{ r.action === "block" ? "拦截" : "提示" }} ·
                  {{ r.enabled ? "启用" : "停用" }} · {{ r.pattern }}
                  {{ r.note ? "· " + r.note : "" }}</small
                >
              </div>
              <button
                class="outline"
                :disabled="busy"
                @click="
                  r.enabled = !r.enabled;
                  updateBlockRule(r);
                "
              >
                {{ r.enabled ? "停用" : "启用" }}
              </button>
              <button
                class="outline"
                :disabled="busy"
                @click="deleteBlockRule(r)"
              >
                删除
              </button>
            </div>
            <p v-if="!blockRules.length" class="empty">
              暂无拦截规则。未配置规则时资料不会触发拦截。
            </p>
          </section>
          <section class="panel block">
            <h2>运行任务与异常</h2>
            <div class="list-row" v-for="j in jobs.slice(0, 40)">
              <div>
                <strong>{{ j.type }} · {{ statusNames[j.status] }}</strong
                ><small
                  >{{ j.error?.message || j.id }} · 尝试
                  {{ j.attempts }} 次</small
                >
              </div>
              <button
                v-if="
                  j.type === 'judge' &&
                  ['failed', 'degraded'].includes(j.status)
                "
                class="outline"
                :disabled="busy"
                @click="retryJob(j)"
              >
                重新评估
              </button>
            </div>
            <p v-if="!jobs.length" class="empty">暂无任务。</p>
          </section>
          <details class="panel block">
            <summary>旧版历史记录（只读保留，{{ legacy.length }} 条）</summary>
            <button
              class="outline"
              @click="
                download(JSON.stringify(legacy, null, 2), 'legacy-records.json')
              "
            >
              导出历史备份
            </button>
            <p v-for="r in legacy">{{ r.question }} · {{ r.review_status }}</p>
          </details></template
        >
        <template v-if="page === 'metrics' && expert"
          ><p class="subtle intro">
            仅统计你有权查看的领域。当前统计用于校准裁判和分流规则，不代表模型已完成训练。
          </p>
          <div v-if="metrics" class="metric-grid">
            <section
              v-for="(label, key) in {
                turns: '问答轮数',
                feedback: '收到反馈',
                review_cases: '评审案例',
                pending: '待处理',
                approved: '已审核',
                confirmed_issues: '确认存在问题',
                sampled_reviewed: '已审核抽查样本',
                sampled_issues: '抽查发现问题',
                judge_failures: '裁判失败或降级',
                model_failures: '回答失败',
                tokens: '回答 token 用量',
              }"
              class="panel metric"
            >
              <span>{{ label }}</span
              ><strong>{{ metrics[key] }}</strong>
            </section>
          </div>
          <section v-if="metrics" class="panel block">
            <p>
              裁判与专家原始偏好一致：{{
                metrics.judge_agreement
                  ? `${metrics.judge_agreement.matched} / ${metrics.judge_agreement.total}`
                  : "暂无足够的已审核样本"
              }}
            </p>
            <p>
              平均送审到确认耗时：{{
                metrics.average_review_hours === null
                  ? "暂无数据"
                  : metrics.average_review_hours.toFixed(2) + " 小时"
              }}（包含等待时间）
            </p>
            <p>
              已知成功调用估算费用：{{ metrics.cost.amount.toFixed(6) }} 元；{{
                metrics.cost.unknown
              }}
              次成功调用缺少单价或用量。未计失败、重试及额外供应商收费，以账单为准。存储：{{
                metrics.storage
              }}。
            </p>
            <p class="subtle">
              抽查用于发现漏判；不要只根据已送审的案例推断全部回答准确率。
            </p>
          </section></template
        >
      </div>
</main>
</div>

<!-- 语音通话浮层 -->
<div v-if="voiceMode" class="voice-overlay">
  <div class="voice-card">
    <template v-if="voiceSetupOpen">
      <div class="voice-orb is-idle"><Mic :size="30" /></div>
      <h2 class="voice-title">语音通话需要准备一下</h2>
      <ul class="voice-steps">
        <li v-for="(step, i) in voiceSetupSteps" :key="i">{{ step }}</li>
      </ul>
      <div class="voice-actions">
        <button
          v-if="voiceNative()"
          type="button"
          class="primary"
          @click="nativeRequestMic"
        >
          授权麦克风
        </button>
        <button
          v-if="voiceNative()"
          type="button"
          class="outline"
          @click="nativeOpenSettings"
        >
          打开应用设置
        </button>
        <button type="button" class="outline" @click="endCall">关闭</button>
      </div>
      <p class="voice-tip">授权完成后重新点「语音通话」即可</p>
    </template>

    <template v-else>
      <div class="voice-orb" :class="'is-' + voiceState"><Mic :size="30" /></div>
      <h2 class="voice-title">{{ voiceStateText }}</h2>
      <p class="voice-sub">
        <template v-if="voiceState === 'listening'">说完停顿一下，我会自动提交</template>
        <template v-else-if="voiceState === 'thinking'">正在生成回答，听到第一句就会开念</template>
        <template v-else-if="voiceState === 'speaking'">正在朗读，可随时停止</template>
        <template v-else>点击「再说一次」继续</template>
      </p>
      <div v-if="voiceState === 'listening'" class="voice-level">
        <i :style="{ width: Math.round(voiceLevel * 100) + '%' }"></i>
      </div>
      <div v-if="voiceText" class="voice-transcript">
        <span class="voice-role">你说</span>{{ voiceText }}
      </div>
      <div v-if="voiceAnswerText" class="voice-transcript answer">
        <span class="voice-role">回答</span>{{ voiceAnswerText }}
      </div>
      <p v-if="voiceError" class="voice-error">{{ voiceError }}</p>
      <div class="voice-actions">
        <button
          type="button"
          class="outline"
          :disabled="voiceState === 'listening' || voiceState === 'thinking'"
          @click="resumeListening"
        >
          <Mic :size="16" />再说一次
        </button>
        <button
          v-if="voiceState === 'speaking'"
          type="button"
          class="outline"
          @click="stopSpeaking"
        >
          <Volume2 :size="16" />停止播报
        </button>
        <button type="button" class="voice-hangup" @click="endCall">
          <PhoneOff :size="16" />挂断
        </button>
      </div>
      <p class="voice-tip">说完停顿一下自动提交；回答边生成边朗读</p>
    </template>

  </div>



</div>

    <!-- 温室数据选择器：选棚 → 预览 → 确认。三步缺一不可。 -->
    <div v-if="ghPicker.open" class="gh-modal-mask" @click.self="closeGhPicker">
      <div class="gh-modal">
        <header class="gh-modal-head">
          <div>
            <h3>关联温室数据</h3>
            <p>选择要带入本次对话的棚区。确认前不会发送任何数据给模型。</p>
          </div>
          <button class="gh-modal-close" @click="closeGhPicker"><X :size="16" /></button>
        </header>

        <div v-if="ghPicker.err" class="gh-modal-err">{{ ghPicker.err }}</div>

        <div v-if="!ghPreview" class="gh-modal-body">
          <div v-if="ghPicker.loading" class="gh-modal-loading">正在读取…</div>
          <div v-else-if="!ghPicker.list.length" class="gh-modal-empty">
            没有可关联的棚区。需要管理员在「组织与权限」里分配棚权限。
          </div>
          <button
            v-for="g in ghPicker.list"
            :key="g.id"
            class="gh-modal-item"
            @click="previewGh(g.id)"
          >
            <Leaf :size="16" />
            <span class="gh-mi-name">{{ g.name || g.id }}</span>
            <span class="gh-mi-status" :class="g.summary ? g.summary.data_status : 'no_data'">
              {{ g.summary ? statusText(g.summary.data_status) : "未知" }}
            </span>
            <ChevronRight :size="15" />
          </button>
        </div>

        <div v-else class="gh-modal-body">
          <div class="gh-preview-title">将要发送给模型的内容</div>
          <pre class="gh-preview-text">{{ ghPreview.digest }}</pre>
          <div class="gh-preview-lists">
            <div>
              <div class="gh-pl-head ok"><Check :size="13" />会发送</div>
              <div class="gh-pl-items">{{ ghPreview.will_send.join("、") }}</div>
            </div>
            <div>
              <div class="gh-pl-head no"><X :size="13" />不会发送</div>
              <div class="gh-pl-items">{{ ghPreview.will_not_send.join("、") }}</div>
            </div>
          </div>
          <div class="gh-preview-note">
            这些数值只作为本轮问答的背景，不写入知识库，也不会长期保存。
          </div>
        </div>

        <footer class="gh-modal-foot">
          <template v-if="ghPreview">
            <button class="gh-btn" @click="ghPreview = null">返回重选</button>
            <button class="gh-btn primary" @click="confirmGhContext">
              <Check :size="14" />确认关联
            </button>
          </template>
          <button v-else class="gh-btn" @click="closeGhPicker">取消</button>
        </footer>
      </div>
    </div>
</template>

<style scoped>
.incoming-greenhouse {display:flex;flex-wrap:wrap;gap:16px;justify-content:space-between;padding:18px;margin-bottom:18px;background:#edf6ef;border:1px solid #c8dfce;border-radius:12px;}
.incoming-greenhouse p {margin:6px 0;color:#52665a;font-size:13px;}
.incoming-greenhouse button {min-height:42px;margin:4px;}

.login-screen {
  min-height: 100vh;
  display: grid;
  place-items: center;
  background:
    radial-gradient(ellipse at top left, #e4efde, transparent 60%), #f5f7f5;
  padding: 24px;
}
.login-card {
  background: white;
  border: 1px solid #e0e8e2;
  border-radius: 18px;
  padding: 40px;
  max-width: 470px;
  width: 100%;
  box-shadow: 0 18px 60px #173e3410;
}
.login-card h1 {
  margin: 26px 0 20px;
}
.login-card .primary {
  width: 100%;
  margin-top: 20px;
}
.brand-line {
  display: flex;
  align-items: center;
  gap: 12px;
  color: #216b50;
  font-size: 20px;
}
.brand-line small {
  display: block;
  font-size: 10px;
  letter-spacing: 1.5px;
  margin-top: 5px;
}
.subtle {
  color: #718278;
  font-size: 13px;
  line-height: 1.9;
}
.login-card > .subtle {
  margin-top: 18px;
}
.wb-layout {
  display: flex;
  min-height: 100vh;
}
.wb-sidebar {
  width: 240px;
  flex-shrink: 0;
  background: #fff;
  border-right: 1px solid #e1e8e4;
  position: fixed;
  height: 100vh;
  padding: 30px 20px;
  display: flex;
  flex-direction: column;
  z-index: 10;
}
.workspace-label {
  margin: 24px 0 14px;
  font-weight: 600;
}

/* ── 工作空间切换 ── */
.ws-switch { position: relative; margin-bottom: 14px; }
.ws-current {
  display: flex; align-items: center; gap: 7px; width: 100%;
  padding: 9px 12px; border: 1px solid #dfe6df; border-radius: 9px;
  background: #f7faf7; color: #2f3d2f; font-size: 13px; font-weight: 500;
  cursor: pointer;
}
.ws-current:hover { background: #f0f6f0; }
.ws-current span { flex: 1; text-align: left; }
.ws-menu {
  position: absolute; z-index: 30; top: calc(100% + 6px); left: 0; right: 0;
  background: #fff; border: 1px solid #e3e8e3; border-radius: 11px;
  box-shadow: 0 8px 24px rgba(40, 60, 40, 0.11); padding: 7px;
}
.ws-menu-title { font-size: 11px; color: #9aa79a; padding: 5px 8px 7px; }
.ws-item {
  display: flex; align-items: center; gap: 9px; width: 100%;
  padding: 9px 9px; border: none; background: transparent; border-radius: 8px;
  cursor: pointer; text-decoration: none; color: #2f3d2f; text-align: left;
}
.ws-item:hover { background: #f5f9f5; }
.ws-item.current { background: #eef6ee; cursor: default; }
.ws-item span { display: flex; flex-direction: column; gap: 2px; flex: 1; }
.ws-item b { font-size: 13px; font-weight: 500; }
.ws-item small { font-size: 11px; color: #8a968a; }
.ws-hint { font-size: 10.5px; color: #9aa79a; padding: 8px 9px 4px; border-top: 1px solid #f2f6f2; margin-top: 5px; line-height: 1.6; }

/* ── 分组导航 ── */
.nav-group-label { font-size: 10.5px; color: #9aa79a; padding: 12px 12px 5px; letter-spacing: 0.04em; }
.nav-parent { position: relative; }
.nav-caret { margin-left: auto; transition: transform 0.15s; }
.nav-caret.open { transform: rotate(180deg); }
.nav-children { display: flex; flex-direction: column; }
.nav-children button { padding-left: 34px !important; font-size: 13px; }
.crumb { display: flex; align-items: center; gap: 7px; }

/* ── 问答里的温室上下文 ── */
/* 注意：style.css 里有 `.composer>div{display:flex;justify-content:space-between}`，
   我的温室上下文条也是 composer 的直接子 div，会被那条规则命中，
   导致内部按钮被挤成一条竖线。这里显式覆盖掉。 */
.composer-v3 > .gh-context-bar {
  display: block !important;
  justify-content: flex-start !important;
  margin-top: 0;
  margin-bottom: 12px;
}
.gh-context-bar { margin-bottom: 12px; }
.gh-ref { border-left: 3px solid #7ba87b; }
.gh-ref-status { font-size: 10.5px; padding: 1px 7px; border-radius: 10px; margin-left: 6px; }
.gh-ref-status.fresh { background: #e8f5e9; color: #2e7d32; }
.gh-ref-status.stale { background: #fff4e0; color: #a06b00; }
.gh-ref-status.offline { background: #fdecea; color: #b4442c; }
.gh-ref-status.no_data { background: #f0f2f0; color: #7b8a7b; }
.gh-ref-digest {
  white-space: pre-wrap; font-family: inherit; font-size: 12px; line-height: 1.8;
  background: #fafcfa; padding: 9px 11px; border-radius: 7px; margin: 6px 0 4px; color: #3c4a3c;
}
.gh-ref-meta { font-size: 11px; color: #8a968a; margin: 0; }
.gh-ref-changed {
  display: flex; align-items: center; gap: 5px; font-size: 11.5px;
  color: #a06b00; background: #fffaf0; border-radius: 6px;
  padding: 6px 9px; margin-bottom: 7px;
}
.gh-ctx-add {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 7px 13px; border: 1px dashed #cfdccf; border-radius: 8px;
  background: #fafcfa; color: #4a6b4a; font-size: 12.5px; cursor: pointer;
}
.gh-ctx-add:hover { background: #f2f8f2; border-color: #a9c4a9; }
.gh-ctx-active {
  display: flex; align-items: center; gap: 8px;
  padding: 8px 12px; border: 1px solid #cde3cd; border-radius: 8px;
  background: #f2f9f2; color: #2f4d2f; font-size: 12.5px;
}
.gh-ctx-active b { font-weight: 600; }
.gh-ctx-warn { color: #a06b00; font-style: normal; }
.gh-ctx-clear {
  margin-left: auto; border: none; background: transparent; cursor: pointer;
  color: #7b8a7b; padding: 2px; border-radius: 4px; display: flex;
}
.gh-ctx-clear:hover { background: #e4efe4; color: #4a6b4a; }

/* ── 选择器弹窗 ── */
.gh-modal-mask {
  position: fixed; inset: 0; z-index: 60; background: rgba(28, 40, 28, 0.34);
  display: flex; align-items: center; justify-content: center; padding: 20px;
}
.gh-modal {
  background: #fff; border-radius: 14px; width: min(560px, 100%);
  max-height: min(80vh, 640px); display: flex; flex-direction: column;
  box-shadow: 0 18px 48px rgba(24, 40, 24, 0.2);
}
.gh-modal-head { display: flex; justify-content: space-between; gap: 12px; padding: 18px 20px 14px; border-bottom: 1px solid #eef2ee; }
.gh-modal-head h3 { margin: 0; font-size: 15.5px; color: #263026; }
.gh-modal-head p { margin: 6px 0 0; font-size: 12.5px; color: #7b8a7b; line-height: 1.6; }
.gh-modal-close { border: none; background: transparent; cursor: pointer; color: #8a968a; padding: 4px; border-radius: 6px; align-self: flex-start; }
.gh-modal-close:hover { background: #f2f6f2; }
.gh-modal-body { padding: 12px 20px; overflow: auto; flex: 1; }
.gh-modal-loading, .gh-modal-empty { padding: 30px 10px; text-align: center; color: #8a968a; font-size: 13px; line-height: 1.7; }
.gh-modal-err { margin: 12px 20px 0; padding: 9px 12px; background: #fdecea; color: #b4442c; border-radius: 8px; font-size: 12.5px; }
.gh-modal-item {
  display: flex; align-items: center; gap: 10px; width: 100%;
  padding: 12px 10px; border: none; background: transparent; border-radius: 9px;
  cursor: pointer; text-align: left; color: #2f3d2f;
}
.gh-modal-item:hover { background: #f5faf5; }
.gh-mi-name { flex: 1; font-size: 13.5px; }
.gh-mi-status { font-size: 11px; padding: 2px 8px; border-radius: 20px; }
.gh-mi-status.fresh { background: #e8f5e9; color: #2e7d32; }
.gh-mi-status.stale { background: #fff4e0; color: #a06b00; }
.gh-mi-status.offline { background: #fdecea; color: #b4442c; }
.gh-mi-status.no_data { background: #f0f2f0; color: #7b8a7b; }
.gh-modal-foot { display: flex; justify-content: flex-end; gap: 9px; padding: 14px 20px; border-top: 1px solid #eef2ee; }
.gh-btn { display: inline-flex; align-items: center; gap: 5px; padding: 8px 15px; border: 1px solid #dde5dd; background: #fff; border-radius: 8px; font-size: 13px; color: #3c4a3c; cursor: pointer; }
.gh-btn:hover { background: #f7faf7; }
.gh-btn.primary { background: #3f7d3f; border-color: #3f7d3f; color: #fff; }
.gh-btn.primary:hover { background: #366d36; }
.gh-preview-title { font-size: 12px; color: #7b8a7b; margin-bottom: 8px; }
.gh-preview-text {
  background: #f8faf8; border: 1px solid #eef2ee; border-radius: 9px;
  padding: 12px 14px; font-size: 12.5px; line-height: 1.85; color: #2f3d2f;
  white-space: pre-wrap; font-family: inherit; margin: 0 0 14px;
}
.gh-preview-lists { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.gh-pl-head { display: flex; align-items: center; gap: 5px; font-size: 11.5px; font-weight: 600; margin-bottom: 5px; }
.gh-pl-head.ok { color: #2e7d32; }
.gh-pl-head.no { color: #8a968a; }
.gh-pl-items { font-size: 11.5px; color: #6b7a6b; line-height: 1.7; }
.gh-preview-note { margin-top: 14px; font-size: 11.5px; color: #9aa79a; line-height: 1.7; padding-top: 11px; border-top: 1px dashed #eef2ee; }
.preview-badge {
  font-size: 11px; padding: 3px 9px; border-radius: 5px;
  background: #fff4e0; color: #a06b00; border: 1px solid #f0d9a8;
  font-weight: 500; white-space: nowrap;
}
.ws-tag {
  font-size: 11px; padding: 2px 7px; border-radius: 5px;
  background: #eef6ee; color: #2e7d32; font-weight: 500;
}
.workspace-label small {
  display: block;
  font-weight: 400;
  color: #859187;
  margin-top: 8px;
}
.wb-sidebar nav {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.wb-sidebar nav button {
  padding: 13px 15px;
  justify-content: flex-start;
  border-radius: 8px;
  color: #687b71;
}
.wb-sidebar nav button.active {
  background: #eaf3eb;
  color: #216b50;
  font-weight: 600;
}
.wb-profile {
  margin-top: auto;
  display: grid;
  gap: 8px;
  border-top: 1px solid #e9eeea;
  padding-top: 20px;
}
.wb-profile span {
  font-size: 12px;
  color: #7c8b81;
}
.wb-profile button {
  justify-content: flex-start;
  font-size: 12px;
  margin-top: 8px;
}
.wb-main {
  margin-left: 240px;
  min-width: 0;
  width: calc(100% - 240px);
}
.wb-top {
  height: 70px;
  background: #fff;
  border-bottom: 1px solid #e6ece8;
  padding: 0 38px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  color: #7c8b81;
}
.wb-content {
  padding: 20px 38px 30px;
  max-width: 1600px;
  margin: auto;
}
.heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 14px;
}
.heading .eyebrow {
  margin-bottom: 8px;
}
.intro {
  margin-bottom: 24px;
}
.block {
  padding: 25px;
  margin: 20px 0;
}
.block h2 {
  margin-bottom: 15px;
}
.block > p {
  margin: 10px 0;
}
.block > button {
  margin-top: 12px;
}
label {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 15px 0;
  font-size: 13px;
}
input,
select {
  width: 100%;
}
.inline-check {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
}
.inline-check input {
  width: 17px;
  height: 17px;
}
.field-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0 20px;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
  margin: 15px 0;
}
.toolbar select {
  width: auto;
}
.error,
.success-message,
.warning {
  padding: 13px 17px;
  border-radius: 8px;
  margin: 15px 0;
  overflow-wrap: anywhere;
}
.error {
  background: #fff0ec;
  color: #9c4132;
}
.success-message {
  background: #e8f4e8;
  color: #316941;
}
.warning {
  background: #fff6df;
  color: #805c20;
}
.chat-layout {
  display: grid;
  grid-template-columns: 210px minmax(0, 1fr);
  gap: 23px;
}
.conversation-list {
  align-self: start;
  padding: 15px;
  position: sticky;
  top: 20px;
  max-height: 75vh;
  overflow: auto;
}
.conversation-list > .primary {
  width: 100%;
  margin-bottom: 15px;
}
.conversation {
  position: relative;
  width: 100%;
  border-radius: 7px;
}
.conversation .conv-open {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  width: 100%;
  text-align: left;
  padding: 12px;
  gap: 7px;
  background: transparent;
  border: 0;
  cursor: pointer;
  font: inherit;
  color: inherit;
}
.conv-delete {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 2;
  background: transparent;
  border: 0;
  color: #b0483c;
  font-size: 12px;
  cursor: pointer;
  padding: 2px 7px;
  border-radius: 4px;
  opacity: 0;
  transition: opacity 0.15s;
}
.conversation:hover .conv-delete,
.conv-delete:focus-visible,
.conv-delete.confirming {
  opacity: 1;
}
.conv-delete:hover {
  background: #f6e3e0;
}
.conv-delete.confirming {
  background: #d94f3d;
  color: #fff;
}
.conv-delete.confirming:hover {
  background: #c73e2d;
}
.conversation strong {
  font-weight: 500;
  font-size: 13px;
  overflow-wrap: anywhere;
}
.conversation small {
  color: #809085;
}
.conversation.selected {
  background: #edf4ec;
}
.conversation-body {
  min-width: 0;
}
.welcome {
  text-align: center;
  padding: 55px 30px;
  color: #62806b;
}
.welcome svg {
  margin-bottom: 20px;
}
.welcome p {
  margin-top: 15px;
}
.question-bubble {
  background: #e7efe6;
  border-radius: 12px;
  padding: 18px 22px;
  margin-bottom: 18px;
}
.question-bubble small {
  color: #718278;
}
.question-bubble p {
  white-space: pre-wrap;
  margin-top: 8px;
  overflow-wrap: anywhere;
}
.wb-answers {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.wb-answers.single {
  grid-template-columns: 1fr;
}
.candidate {
  padding: 20px;
  min-width: 0;
}
.candidate h3 {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.candidate h3 small {
  font-size: 11px;
  font-weight: 400;
  color: #819085;
  display: block;
  width: 100%;
  margin-top: 5px;
}
.letter {
  background: #eaf2e7;
  padding: 3px 8px;
  border-radius: 5px;
  color: #487d4e;
}
.answer-content {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font-size: 14px;
  line-height: 1.95;
  margin-top: 16px;
  max-height: 520px;
  overflow: auto;
}
.candidate .text-button {
  margin-top: 18px;
}
.feedback-bar {
  display: flex;
  align-items: center;
  gap: 9px;
  flex-wrap: wrap;
  padding: 16px 0 28px;
  font-size: 12px;
}
.feedback-bar > .choice {
  font-size: 12px;
  background: white;
  border: 1px solid #dbe5db;
  border-radius: 6px;
  padding: 8px 10px;
}
.feedback-bar > .choice.chosen {
  background: #276f4b;
  color: white;
  border-color: #276f4b;
}
.feedback-bar details {
  width: 100%;
  margin-top: 6px;
}
.composer-v3 {
  padding: 20px;
}
.composer-image {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  background: #f6f9f3;
  border: 1px solid #e4ecd9;
  border-radius: 8px;
  margin: 12px 0;
}
.composer-image img {
  width: 72px;
  height: 72px;
  object-fit: cover;
  border-radius: 6px;
  border: 1px solid #dfe7e3;
  flex-shrink: 0;
}
.composer-image span {
  flex: 1;
  font-size: 12px;
  color: #718260;
  overflow-wrap: anywhere;
}
.image-pick {
  display: inline-flex;
  align-items: center;
}
.image-pick .inline-check {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  margin: 2px 0;
  background: #e6f2ec;
  border: 2px solid #2f7d5f;
  border-radius: 999px;
  font-weight: 600;
  font-size: 14px;
  color: #1b5e45;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s, border-color 0.15s, transform 0.15s, box-shadow 0.15s;
  box-shadow: 0 1px 4px rgba(31, 94, 70, 0.18);
}
.image-pick .inline-check:hover {
  background: #d3eadd;
  border-color: #1b6b4f;
  transform: translateY(-1px);
  box-shadow: 0 3px 8px rgba(31, 94, 70, 0.22);
}
.image-pick .inline-check:active {
  transform: translateY(0);
}
.image-pick .inline-check input {
  position: absolute;
  width: 0;
  height: 0;
  opacity: 0;
}
.form-bottom {
  display: flex;
  gap: 14px;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
}
.form-bottom small {
  font-size: 11px;
  line-height: 1.8;
  color: #7f8b81;
  max-width: 75%;
  /* flex 项默认 min-width:auto，但中文没有断词点，会被压到 1 个字符宽后逐字竖排。
     这是基线就有的问题（原来这一行文字也在），顺手修掉。 */
  flex: 1 1 auto;
  min-width: 12em;
}
.references {
  font-size: 12px;
  padding: 12px 0;
  color: #718278;
}
summary {
  cursor: pointer;
  line-height: 1.8;
}
.list-row {
  display: flex;
  width: 100%;
  padding: 18px 0;
  border-bottom: 1px solid #eef1ed;
  justify-content: space-between;
  text-align: left;
  gap: 20px;
  overflow-wrap: anywhere;
}
.list-row div {
  min-width: 0;
}
.list-row strong {
  display: block;
  font-size: 14px;
  font-weight: 500;
  line-height: 1.7;
}
.list-row small {
  display: block;
  font-size: 12px;
  color: #829085;
  line-height: 1.8;
  margin-top: 7px;
}
.empty {
  text-align: center;
  padding: 40px;
  color: #829085;
}
.tags {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin: 14px 0;
}
.approval {
  border-top: 1px solid #e3e9e2;
  margin-top: 22px;
  padding-top: 20px;
}
.document-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 500px;
  overflow: auto;
  font-family: inherit;
  line-height: 1.9;
  font-size: 13px;
  background: #f5f7f3;
  padding: 20px;
}
.metric-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 16px;
}
.metric {
  padding: 24px;
  display: flex;
  flex-direction: column;
  gap: 15px;
}
.metric span {
  color: #758578;
  font-size: 13px;
}
.metric strong {
  font-size: 30px;
  font-weight: 600;
}
.badge {
  white-space: normal;
  flex-shrink: 0;
}
.button-row {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 14px;
  flex-wrap: wrap;
}
a.text-button {
  display: inline-flex;
  margin: 12px 0;
}
.wb-top .menu-btn {
  display: none;
}
.sidebar-mask {
  display: none;
}
@media (max-width: 1100px) {
  .chat-layout {
    grid-template-columns: 170px minmax(0, 1fr);
  }
  .wb-content {
    padding: 25px;
  }
  .wb-answers {
    grid-template-columns: 1fr;
  }
  .metric-grid {
    grid-template-columns: repeat(3, 1fr);
  }
}
@media (max-width: 760px) {
  .wb-layout {
    display: block;
  }
  .wb-top .menu-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 36px;
    height: 36px;
    border: none;
    background: transparent;
    color: inherit;
    cursor: pointer;
  }
  .sidebar-mask {
    display: block;
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.4);
    z-index: 50;
  }
  .wb-sidebar {
    position: fixed;
    top: 0;
    left: 0;
    bottom: 0;
    width: 240px;
    height: 100%;
    z-index: 60;
    padding: 20px;
    overflow-y: auto;
    box-shadow: 0 0 24px rgba(0, 0, 0, 0.18);
    transform: translateX(-100%);
    transition: transform 0.25s ease;
  }
  .wb-sidebar.open {
    transform: translateX(0);
  }
  .wb-sidebar > .brand-line {
    font-size: 18px;
  }
  .workspace-label {
    display: none;
  }
  .wb-sidebar nav {
    flex-direction: column;
    align-items: stretch;
    overflow: visible;
    margin-top: 18px;
    padding-bottom: 4px;
  }
  .wb-sidebar nav button {
    white-space: nowrap;
    padding: 12px 10px;
    font-size: 14px;
    width: 100%;
  }
  .wb-profile {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-top: 12px;
    padding-top: 12px;
  }
  .wb-profile button {
    margin: 0 0 0 auto;
  }
  .wb-main {
    margin-left: 0;
    width: 100%;
  }
  .wb-top {
    height: 52px;
    padding: 0 18px;
    font-size: 12px;
  }
  .wb-content {
    padding: 22px 16px;
  }
  .chat-layout {
    grid-template-columns: 1fr;
  }
  .conversation-list {
    position: static;
    max-height: 160px;
  }
  .conversation-list .conversation {
    padding: 8px;
  }
  .field-grid {
    grid-template-columns: 1fr;
  }
  .metric-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .block {
    padding: 18px;
  }
  .login-card {
    padding: 26px;
  }
  .heading h1 {
    font-size: 24px;
  }
  /* 移动端：追问区三列不换行会溢出，导致「发送问题」被挤出屏幕 */
  .form-bottom {
    flex-wrap: wrap;
    align-items: stretch;
    gap: 10px;
  }
  .form-bottom .image-pick {
    width: 100%;
    max-width: 100%;
  }
  .form-bottom .image-pick .inline-check {
    white-space: normal;
    width: 100%;
    max-width: 100%;
    justify-content: flex-start;
    text-align: left;
    line-height: 1.7;
    font-size: 13px;
    padding: 10px 14px;
    border-radius: 10px;
    overflow-wrap: anywhere;
  }
  .form-bottom small {
    width: 100%;
    max-width: 100%;
    flex: 1 1 100%;
  }
  .form-bottom .primary {
    width: 100%;
    white-space: nowrap;
  }
  .composer-v3,
  .composer-v3 .form-bottom {
    max-width: 100%;
    overflow-x: clip;
  }
  .list-row {
    gap: 10px;
  }
  .badge {
    font-size: 11px;
  }
  .candidate {
    padding: 17px;
  }
  .metric {
    padding: 17px;
  }
  .voice-entry {
    width: 100%;
  }
}

.composer-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.form-bottom small {
  flex: 1;
  min-width: 0;
}
.deep-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 36px;
  padding: 0 10px 0 12px;
  border-radius: 999px;
  border: 1px solid #dfe7db;
  background: #fff;
  color: #5f7468;
  font-size: 12.5px;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s, color 0.15s, box-shadow 0.15s;
}
.deep-toggle:hover {
  border-color: #b9d4c0;
  color: #216b50;
  background: #f7fbf5;
}
.deep-toggle.active {
  background: #216b50;
  border-color: #216b50;
  color: #fff;
  box-shadow: 0 2px 10px rgba(33, 107, 80, 0.22);
}
.deep-state {
  font-size: 10px;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 999px;
  background: #eef3ee;
  color: #7b8f82;
  font-weight: 600;
}
.deep-toggle.active .deep-state {
  background: rgba(255, 255, 255, 0.18);
  color: #d9f3e3;
}

/* ── 语音通话 ─────────────────────────── */
.voice-entry {
  border: 1px solid #cfe3d6;
  background: #eef7f1;
  color: #1f6b4c;
  border-radius: 8px;
  min-height: 40px;
  padding: 10px 14px;
  font-weight: 500;
  white-space: nowrap;
}
.voice-entry:hover:not(:disabled) {
  background: #e2f1e8;
}
.voice-overlay {
  position: fixed;
  inset: 0;
  z-index: 120;
  display: grid;
  place-items: center;
  padding: 20px;
  background: rgba(12, 34, 27, 0.92);
  backdrop-filter: blur(6px);
}
.voice-card {
  width: 360px;
  max-width: 100%;
  background: #fff;
  border-radius: 22px;
  padding: 30px 24px 22px;
  text-align: center;
  box-shadow: 0 24px 70px rgba(0, 0, 0, 0.35);
}
.voice-orb {
  width: 92px;
  height: 92px;
  margin: 0 auto 18px;
  border-radius: 50%;
  display: grid;
  place-items: center;
  background: #e6f2ec;
  color: #1f6b4c;
  position: relative;
}
.voice-orb::after {
  content: "";
  position: absolute;
  inset: -8px;
  border-radius: 50%;
  border: 2px solid rgba(33, 107, 80, 0.25);
  opacity: 0;
}
.voice-orb.is-listening {
  background: #d8efe3;
}
.voice-orb.is-listening::after {
  opacity: 1;
  animation: voicePulse 1.6s ease-out infinite;
}
.voice-orb.is-thinking {
  background: #f4f1e3;
  color: #8a7a35;
}
.voice-orb.is-thinking::after {
  opacity: 1;
  border-color: rgba(138, 122, 53, 0.3);
  animation: voicePulse 1.2s ease-out infinite;
}
.voice-orb.is-speaking {
  background: #e8f0e2;
}
.voice-orb.is-speaking::after {
  opacity: 1;
  border-color: rgba(80, 120, 60, 0.3);
  animation: voicePulse 1.4s ease-out infinite;
}
@keyframes voicePulse {
  0% {
    transform: scale(1);
    opacity: 0.8;
  }
  100% {
    transform: scale(1.35);
    opacity: 0;
  }
}
.voice-title {
  font-size: 18px;
  color: #21443a;
}
.voice-sub {
  font-size: 12px;
  color: #8d9c95;
  margin-top: 8px;
}
.voice-level {
  height: 6px;
  width: 70%;
  margin: 14px auto 0;
  background: #eef3ee;
  border-radius: 99px;
  overflow: hidden;
}
.voice-level i {
  display: block;
  height: 100%;
  width: 0;
  background: linear-gradient(90deg, #8fd3a8, #216b50);
  border-radius: 99px;
  transition: width 80ms linear;
}
.voice-transcript {
  margin-top: 16px;
  padding: 12px 14px;
  background: #f6f9f3;
  border: 1px solid #e6ece0;
  border-radius: 10px;
  font-size: 14px;
  line-height: 1.7;
  color: #3d5447;
  text-align: left;
  min-height: 44px;
  max-height: 160px;
  overflow: auto;
}
.voice-error {
  font-size: 12px;
  color: #b4473a;
  margin-top: 12px;
}
.voice-actions {
  display: flex;
  gap: 10px;
  justify-content: center;
  margin-top: 20px;
  flex-wrap: wrap;
}
.voice-actions .outline,
.voice-hangup {
  min-height: 40px;
  padding: 10px 16px;
  border-radius: 8px;
}
.voice-hangup {
  background: #b4473a;
  color: #fff;
}
.voice-hangup:hover {
  background: #9c3b30;
}
.voice-tip {
  font-size: 11px;
  color: #a2ada7;
  margin-top: 16px;
}
.voice-card {
  max-height: 86vh;
  overflow: auto;
}
.voice-steps {
  text-align: left;
  margin: 16px 0 4px;
  padding-left: 18px;
  color: #55705f;
  font-size: 13px;
  line-height: 1.9;
}
.voice-role {
  display: inline-block;
  font-size: 11px;
  color: #7e9187;
  background: #eef3ef;
  border-radius: 4px;
  padding: 1px 6px;
  margin-right: 8px;
  vertical-align: 1px;
}
.voice-transcript.answer {
  background: #f2f7ee;
  border-color: #e0ead7;
  max-height: 220px;
}
.domain-note {
  display: flex;
  align-items: baseline;
  gap: 6px;
  flex-wrap: wrap;
  font-size: 13px;
  color: #55705f;
  background: #f2f7ee;
  border: 1px solid #e0ead7;
  border-radius: 8px;
  padding: 10px 12px;
}
.domain-note strong {
  color: #2c6a4c;
}
.domain-note small {
  color: #8d9c95;
  font-size: 12px;
}
.domain-warn {
  font-size: 13px;
  color: #8a5a1f;
  background: #fdf6e7;
  border: 1px solid #f2e3c4;
  border-radius: 8px;
  padding: 10px 12px;
}
.users-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 14px;
}
.org-grid {
  display: grid;
  grid-template-columns: 260px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
.org-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: #f8faf6;
  border: 1px solid #eef2ed;
  border-radius: 10px;
  padding: 12px;
}
.org-form strong {
  font-size: 13px;
  color: #31493d;
}
.org-list {
  display: flex;
  flex-direction: column;
}
.org-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 4px;
  border-bottom: 1px solid #f1f4f0;
}
.org-row:last-child {
  border-bottom: 0;
}
.org-row-main strong {
  display: block;
  font-size: 13px;
  color: #31493d;
}
.org-row-main small {
  font-size: 11px;
  color: #8d9c95;
}
.org-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}
@media (max-width: 760px) {
  .org-grid {
    grid-template-columns: 1fr;
  }
}
.users-thead,
.users-trow {
  display: grid;
  grid-template-columns: minmax(130px, 1.2fr) minmax(100px, 0.9fr) minmax(200px, 1.8fr) 64px;
  gap: 12px;
  align-items: center;
  text-align: left;
  width: 100%;
}
.users-thead {
  font-size: 12px;
  color: #93a096;
  padding: 8px 10px;
  border-bottom: 1px solid #eef2ed;
}
.users-trow {
  padding: 14px 10px;
  border-bottom: 1px solid #f1f4f0;
  border-radius: 8px;
}
.users-trow:hover {
  background: #f7faf5;
}
.u-name strong {
  display: block;
  font-size: 14px;
  font-weight: 600;
  color: #31493d;
}
.u-name small {
  display: block;
  font-size: 11px;
  color: #93a096;
  margin-top: 3px;
}
.u-dept {
  font-size: 12px;
  color: #5f7268;
}
.u-perm {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
  min-width: 0;
}
.u-roles {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.u-roles .badge {
  font-size: 11px;
  line-height: 1.5;
  padding: 1px 8px;
  border-radius: 999px;
}
.u-perm small {
  font-size: 11px;
  color: #87968d;
  max-width: 100%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.u-status {
  justify-self: start;
  min-width: 52px;
  text-align: center;
}
@media (max-width: 760px) {
  .users-thead {
    display: none;
  }
  .users-trow {
    grid-template-columns: 1fr auto;
    grid-template-areas: "name status" "dept dept" "perm perm";
    gap: 6px 10px;
  }
  .u-name {
    grid-area: name;
  }
  .u-status {
    grid-area: status;
  }
  .u-dept {
    grid-area: dept;
  }
  .u-perm {
    grid-area: perm;
  }
}

.team-page { display: flex; flex-direction: column; gap: 14px; }
.team-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.team-head h1 { font-size: 20px; margin: 0 0 4px; color: #2c4a3b; }
.team-kpis { display: flex; gap: 10px; flex-wrap: wrap; }
.team-kpis > div { background: #f5f9f3; border: 1px solid #e6ede1; border-radius: 10px; padding: 8px 14px; text-align: center; min-width: 66px; }
.team-kpis strong { display: block; font-size: 18px; color: #216b50; }
.team-kpis span { font-size: 11px; color: #8d9c95; }
.team-filters { display: grid; grid-template-columns: minmax(180px, 1.4fr) repeat(3, minmax(120px, 1fr)) auto; gap: 8px; }
.sel { position: relative; }
.sel-btn { width: 100%; height: 36px; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; border: 1px solid #dfe7db; border-radius: 8px; background: #fff; font-size: 13px; color: #33453b; cursor: pointer; }
.sel-btn::after { content: ""; width: 7px; height: 7px; border-right: 1.5px solid #8d9c95; border-bottom: 1.5px solid #8d9c95; transform: rotate(45deg) translateY(-1px); margin-left: 8px; flex-shrink: 0; }
.sel-menu { position: absolute; top: 40px; left: 0; right: 0; background: #fff; border: 1px solid #e5ece1; border-radius: 10px; box-shadow: 0 8px 24px rgba(20, 60, 40, 0.12); padding: 6px; z-index: 40; max-height: 260px; overflow: auto; }
.sel-menu button { display: block; width: 100%; text-align: left; padding: 8px 10px; border-radius: 6px; font-size: 13px; color: #33453b; background: none; border: 0; cursor: pointer; }
.sel-menu button:hover, .sel-menu button.active { background: #eef6ec; color: #216b50; }
.sel-mask { position: fixed; inset: 0; z-index: 30; }
.team-filters input, .team-filters select { height: 36px; padding: 0 10px; }
.team-layout { display: grid; grid-template-columns: minmax(280px, 360px) 1fr; gap: 14px; align-items: start; }
.team-list { max-height: calc(100vh - 300px); overflow: auto; padding: 8px; }
.team-row { display: flex; gap: 10px; width: 100%; text-align: left; padding: 10px; border-radius: 10px; border: 1px solid transparent; background: transparent; }
.team-row:hover { background: #f7faf5; }
.team-row.active { background: #eef6ec; border-color: #d9e8d3; }
.team-avatar { width: 34px; height: 34px; border-radius: 50%; background: #dcebdc; color: #2c6a4c; display: inline-flex; align-items: center; justify-content: center; font-weight: 600; flex-shrink: 0; }
.team-row-main { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1; }
.team-row-top { display: flex; justify-content: space-between; gap: 8px; font-size: 13px; color: #31493d; }
.team-row-top small { color: #9aa8a0; font-size: 11px; font-weight: 400; }
.team-row-title { font-size: 12px; color: #6b7d72; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.team-row-meta { display: flex; gap: 5px; flex-wrap: wrap; margin-top: 2px; }
.team-row-meta .chip { font-size: 10px; padding: 1px 7px; }
.team-empty { color: #94a3a0; font-size: 13px; padding: 24px 12px; text-align: center; }
.team-pager { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 6px 4px; font-size: 12px; color: #7c8b82; }
.team-detail { min-height: 320px; padding: 16px; }
.team-detail-head { display: flex; justify-content: space-between; gap: 10px; align-items: flex-start; border-bottom: 1px solid #eef2ed; padding-bottom: 10px; margin-bottom: 12px; }
.team-detail-head .chip { flex-shrink: 0; white-space: nowrap; align-self: flex-start; }
.team-detail-head h2 { font-size: 16px; margin: 0 0 4px; color: #2c4a3b; }
.team-thread { display: flex; flex-direction: column; gap: 12px; max-height: calc(100vh - 380px); overflow: auto; padding-right: 4px; }
.team-msg { display: flex; flex-direction: column; gap: 8px; }
.team-bubble { border-radius: 12px; padding: 10px 12px; font-size: 14px; line-height: 1.7; }
.team-bubble.q { background: #f4f7f2; color: #33453b; }
.team-bubble.a { background: #fff; border: 1px solid #e9efe6; color: #33453b; }
.team-who { font-size: 11px; color: #8d9c95; margin-bottom: 4px; display: flex; gap: 6px; align-items: center; }
.team-answer { white-space: pre-wrap; }
@media (max-width: 900px) {
  .team-filters { grid-template-columns: 1fr 1fr; }
  .team-layout { grid-template-columns: 1fr; }
  .team-list { max-height: 46vh; }
  .team-thread { max-height: none; }
}

/* ── 角色管理 ───────────────────────── */
.role-block { padding: 14px; display: flex; flex-direction: column; gap: 12px; }
.role-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.role-head h2 { margin: 0 0 4px; font-size: 15px; }
.role-head .subtle { margin: 0; font-size: 12.5px; }
.role-alert { margin: 0; padding: 8px 10px; border-radius: 8px; font-size: 12.5px; }
.role-alert.bad { background: #fff4f2; color: #a33; border: 1px solid #f3d3cc; }
.role-alert.ok { background: #f2f9f1; color: #2d6b34; border: 1px solid #cfe6cc; }
.role-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 10px; }
.role-card { border: 1px solid #e4ebe1; border-radius: 10px; padding: 10px 12px; background: #fdfefd; display: flex; flex-direction: column; gap: 6px; }
.role-card.builtin { background: #f7f9f6; }
.role-card header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.role-card strong { font-size: 13.5px; color: #26382c; }
.role-key { font-size: 11.5px; color: #7c8c80; background: #f1f5ef; padding: 1px 6px; border-radius: 4px; align-self: flex-start; }
.role-perms { margin: 2px 0 0; display: flex; flex-wrap: wrap; gap: 4px; }
.perm-tag { font-size: 11.5px; padding: 2px 7px; border-radius: 999px; background: #eaf3e7; color: #3c6440; }
.role-card footer { display: flex; gap: 6px; margin-top: 4px; }
.role-locked { font-size: 11.5px; color: #9aa79d; }
.ghost.sm { padding: 3px 9px; font-size: 12px; }
.ghost.sm.danger { color: #a33; }
.role-editor { border: 1px solid #d8e5d4; border-radius: 10px; padding: 12px; background: #fbfdfa; display: flex; flex-direction: column; gap: 12px; }
.role-editor > header { display: flex; align-items: center; justify-content: space-between; }
.role-form { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
.role-form label { display: flex; flex-direction: column; gap: 4px; }
.role-form label span { font-size: 12px; color: #5c6f61; }
.role-form input { padding: 7px 10px; border: 1px solid #dbe5d7; border-radius: 8px; font-size: 13px; }
.role-form input:disabled { background: #f2f5f0; color: #8b9a8e; }
.role-perm-picker { display: flex; flex-direction: column; gap: 6px; }
.role-perm-label { font-size: 12px; color: #5c6f61; }
.perm-check { display: flex; align-items: center; gap: 8px; padding: 7px 10px; border: 1px solid #e4ebe1; border-radius: 8px; font-size: 13px; cursor: pointer; background: #fff; }
.perm-check.on { border-color: #9dc794; background: #f3faf0; }
.perm-check code { margin-left: auto; font-size: 11px; color: #9aa79d; }
.role-editor-foot { display: flex; gap: 8px; }

/* ── 组织与权限 ───────────────────────── */
.org-page { display: flex; flex-direction: column; gap: 14px; }
.org-head { display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.org-head .subtle { margin: 0; }
.org-layout { display: grid; grid-template-columns: 220px minmax(0, 1fr); gap: 14px; align-items: start; }
.org-side { padding: 10px; position: sticky; top: 12px; }
.org-side-item { display: flex; align-items: center; justify-content: space-between; width: 100%; padding: 8px 10px; border-radius: 8px; font-size: 13px; color: #40564a; background: none; border: 0; cursor: pointer; text-align: left; }
.org-side-item:hover { background: #f5f9f3; }
.org-side-item.active { background: #eaf4e7; color: #1f6b4c; font-weight: 600; }
.org-side-item.muted { color: #9aa8a0; }
.org-side-count { font-size: 11px; color: #8d9c95; background: #f1f4ef; border-radius: 9px; padding: 1px 7px; }
.org-side-item.active .org-side-count { background: #d9ebd3; color: #216b50; }
.org-side-sep { height: 1px; background: #eef2ed; margin: 8px 4px; }
.org-side-label { font-size: 11px; color: #9aa8a0; padding: 8px 10px 4px; }
.org-side-row { display: flex; align-items: center; gap: 2px; }
.org-side-row .org-side-item { flex: 1; min-width: 0; }
.org-more { position: relative; }
.org-more-btn { width: 24px; height: 24px; border: 0; background: none; color: #9aa8a0; cursor: pointer; border-radius: 6px; font-size: 14px; line-height: 1; }
.org-more-btn:hover { background: #eef3ec; color: #40564a; }
.org-menu { position: absolute; right: 0; top: 26px; z-index: 20; background: #fff; border: 1px solid #e6ede1; border-radius: 8px; box-shadow: 0 8px 24px rgba(20, 60, 40, 0.12); padding: 4px; min-width: 112px; }
.org-menu button { display: block; width: 100%; text-align: left; padding: 7px 9px; font-size: 12px; border: 0; background: none; color: #40564a; border-radius: 5px; cursor: pointer; }
.org-menu button:hover { background: #f5f9f3; }
.org-menu button.danger { color: #b4453a; }
.org-menu button:disabled { color: #c3ccc6; cursor: not-allowed; }
.org-add-dept { margin-top: 8px; width: 100%; border: 1px dashed #d9e3d5; background: #fbfdf9; color: #216b50; border-radius: 8px; padding: 8px; font-size: 12px; cursor: pointer; }
.org-main { padding: 12px; min-width: 0; }
.org-toolbar { display: grid; grid-template-columns: minmax(180px, 1fr) 150px 130px auto; gap: 8px; margin-bottom: 10px; }
.org-toolbar input, .org-toolbar select { height: 34px; padding: 0 10px; line-height: normal; }
.org-table { max-height: calc(100vh - 285px); overflow: auto; border: 1px solid #f0f3ef; border-radius: 10px; }
.org-thead, .org-trow { display: grid; grid-template-columns: minmax(150px, 1.3fr) minmax(130px, 1.1fr) minmax(110px, 0.9fr) 72px 64px; gap: 10px; align-items: center; padding: 0 12px; }
.org-thead { position: sticky; top: 0; z-index: 2; background: #f9fbf7; height: 36px; font-size: 11px; color: #93a096; border-bottom: 1px solid #eef2ed; }
.org-trow { height: 58px; border-bottom: 1px solid #f3f6f2; font-size: 13px; }
.org-trow:last-child { border-bottom: 0; }
.org-trow:hover { background: #fbfdf9; }
.org-cell-name { min-width: 0; }
.org-cell-name strong { display: block; font-size: 13px; color: #31493d; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.org-cell-name small { display: block; font-size: 11px; color: #9aa8a0; }
.org-cell-depts { display: flex; gap: 4px; flex-wrap: wrap; align-items: center; }
.org-dept-chip { font-size: 11px; background: #f1f5ef; color: #5f7268; border-radius: 5px; padding: 1px 6px; }
.org-dept-more { font-size: 10px; color: #7c8b82; background: #eef3ec; border-radius: 5px; padding: 1px 5px; }
.org-dept-none { font-size: 11px; color: #b98a3a; background: #fdf6e7; border-radius: 5px; padding: 1px 6px; }
.org-cell-role { display: flex; gap: 4px; flex-wrap: wrap; }
.org-cell-role .badge { font-size: 10px; padding: 1px 7px; border-radius: 999px; }
.org-cell-status { font-size: 12px; color: #2f7a52; display: flex; align-items: center; gap: 5px; }
.org-cell-status i { width: 6px; height: 6px; border-radius: 50%; background: #3fa46a; display: inline-block; }
.org-cell-status.off { color: #9aa8a0; }
.org-cell-status.off i { background: #c3ccc6; }
.org-cell-actions { text-align: right; }
.org-pager { display: flex; justify-content: space-between; align-items: center; padding: 10px 4px 2px; font-size: 12px; color: #7c8b82; }
.org-pager-pages { display: flex; align-items: center; gap: 8px; }
.org-pager-pages .outline { height: 28px; padding: 0 10px; font-size: 12px; }

.org-drawer-mask { position: fixed; inset: 0; background: rgba(20, 40, 30, 0.28); z-index: 60; }
.org-drawer { position: fixed; top: 0; right: 0; height: 100vh; width: min(520px, 100vw); background: #fff; z-index: 61; display: flex; flex-direction: column; box-shadow: -8px 0 30px rgba(20, 60, 40, 0.18); }
.org-drawer-head { display: flex; justify-content: space-between; align-items: flex-start; padding: 18px 20px 12px; border-bottom: 1px solid #eef2ed; }
.org-drawer-head h3 { margin: 0 0 3px; font-size: 16px; color: #2c4a3b; }
.org-drawer-head small { color: #9aa8a0; font-size: 11px; }
.org-drawer-close { border: 0; background: none; font-size: 22px; line-height: 1; color: #8d9c95; cursor: pointer; }
.org-drawer-body { flex: 1; overflow: auto; padding: 16px 20px; display: flex; flex-direction: column; gap: 18px; }
.drawer-section { display: flex; flex-direction: column; gap: 10px; }
.drawer-section h4 { margin: 0; font-size: 12px; color: #8d9c95; font-weight: 600; }
.drawer-section label { display: flex; flex-direction: column; gap: 5px; font-size: 12px; color: #5f7268; }
.drawer-section input, .drawer-section select { height: 34px; padding: 0 10px; line-height: normal; }
.drawer-inline { display: flex; align-items: center; gap: 14px; font-size: 12px; color: #5f7268; }
.drawer-inline .inline-check { flex-direction: row; gap: 5px; }
.drawer-field { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: #5f7268; }
.dept-chips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; min-height: 34px; }
.dept-chip { display: inline-flex; align-items: center; gap: 4px; background: #eef6ec; color: #216b50; border-radius: 999px; padding: 3px 8px; font-size: 12px; }
.dept-chip button { border: 0; background: none; color: #5f8a72; cursor: pointer; font-size: 13px; line-height: 1; padding: 0; }
.dept-add { height: 32px; border: 1px dashed #cfe0c9; border-radius: 999px; background: #fbfdf9; color: #216b50; font-size: 12px; padding: 0 10px; }
.scope-check { margin-top: 2px; }
.drawer-hint { margin: 0; font-size: 11px; line-height: 1.7; color: #8d9c95; }
.org-drawer-foot { display: flex; justify-content: flex-end; gap: 10px; padding: 12px 20px; border-top: 1px solid #eef2ed; }

.org-modal-mask { position: fixed; inset: 0; background: rgba(20, 40, 30, 0.28); z-index: 70; display: flex; align-items: center; justify-content: center; padding: 20px; }
.org-modal { background: #fff; border-radius: 12px; padding: 18px; width: min(360px, 100%); display: flex; flex-direction: column; gap: 12px; }
.org-modal h3 { margin: 0; font-size: 15px; color: #2c4a3b; }
.org-modal input { height: 36px; padding: 0 10px; }
.org-modal-foot { display: flex; justify-content: flex-end; gap: 8px; }

@media (max-width: 900px) {
  .org-layout { grid-template-columns: 1fr; }
  .org-side { position: static; display: grid; grid-template-columns: 1fr 1fr; gap: 2px; }
  .org-side-sep, .org-side-label, .org-side-row { grid-column: 1 / -1; }
  .org-toolbar { grid-template-columns: 1fr 1fr; }
  .org-thead { display: none; }
  .org-trow { grid-template-columns: 1fr auto; height: auto; padding: 10px 12px; gap: 4px 10px; }
  .org-cell-actions { text-align: left; }
}
@media (max-width:760px) {
  .wb-top {gap:8px;padding:0 12px;justify-content:flex-start;flex-wrap:wrap;height:auto;min-height:58px;}
  .wb-top .crumb {white-space:nowrap;flex:1;min-width:0;font-size:12px;}
  .wb-top .crumb strong {overflow:hidden;text-overflow:ellipsis;}
  .wb-top .ws-tag,.wb-top .preview-badge,.wb-top .badge {flex-shrink:0;white-space:nowrap;}
  .wb-top .preview-badge {font-size:10px;padding:3px 5px;}
}
</style>
