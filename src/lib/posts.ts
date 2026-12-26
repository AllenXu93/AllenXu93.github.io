import type { MarkdownInstance } from 'astro';

interface Frontmatter {
  title?: string;
  description?: string;
  pubDate?: string;
}

const localMarkdown = import.meta.glob<MarkdownInstance<Frontmatter>>(
  '../content/*.md',
  { eager: true },
);

const groups = [
  {
    id: 'compute-foundations',
    title: '计算底座',
    icon: 'stack',
    description: '从 Linux 内核到容器和虚拟机，拆解计算资源如何分配与隔离。',
    entries: [],
  },
  {
    id: 'sandbox-and-inference',
    title: '沙箱与推理',
    icon: 'box',
    description: 'Agent 的执行环境、隔离边界，以及模型推理时的资源调度。',
    entries: [{
      slug: 'sandbox-intro',
      title: '万字拆解 AI Agent 沙箱：远未收敛的底座，与下一代基础设施之争',
      summary: '从虚拟化演进到工业实践，系统拆解 Agent 沙箱的隔离、调度、零凭据网络与未来方向。',
    }, {
      slug: 'sandbox-runtimes',
      title: '揭秘 AI Agent 沙箱运行时：隔离边界的演进，与底层路线之争',
      summary: '沿着「隔离边界画在哪一层」深拆六类主流沙箱运行时底层机制，回答 Firecracker vs Cloud Hypervisor 选型，并梳理 Rust VMM 家族的四条演进方向。',
    }, {
      slug: 'sandbox-image-loading',
      title: '揭秘 AI Agent 沙箱镜像加载：大镜像秒开背后的 Linux 内核演进',
      summary: '从 OCI 镜像结构与 MicroVM 双线引导讲起，深拆 EROFS over fscache 与 OverlayBD + ublk 两条内核懒加载路线、Copy-Up 与 virtio-pmem DAX 共享页破局，以及冷路径缓存与工程选型。',
    }, {
      slug: 'sandbox-memory-and-snapshot',
      title: '揭秘 AI Agent 沙箱内存管理：毫秒级快照分叉，与高密度超卖的底层博弈',
      summary: '从五类 AI 沙箱场景画像出发，沿着恢复与分叉、跨实例页共享、按需缺页装载与分级弹性回收四条工程主线，拆解快照、UFFD、DAX、气球/FPR 与 DAMON 的底层机制与业界路线水位。',
    }, {
      slug: 'sandbox-network-and-storage',
      title: '揭秘 AI Agent 沙箱网络与存储接入：从 1:1 云资源绑定到节点级池化复用',
      summary: '从单台沙箱宿主机的连接结构出发，拆解为什么绕开传统 CNI/PVC 的 1:1 云资源绑定，沿着网络控/出/进三条线与存储节点池/CSI 复用方式，梳理不同规模平台的网络与存储搭配。',
    }, {
      slug: 'sandbox-security-and-zero-credential',
      title: 'AI Agent 沙箱安全的深水区：装进虚拟机还不够，如何防住“意图偏离”？',
      summary: '当 Agent 带着合法权限被外部输入驱动，防逃逸与藏密钥只是底盘。从身份与动作授权、出网与防滥用、快照与工作区状态安全，以及 RL 独立判分四个维度拆解 AI 沙箱安全防线。',
    }, {
      slug: 'sandbox-control-plane-and-scheduling',
      title: 'AI Agent 沙箱的控制面与调度：从容器编排到会话调度，K8s 的能力边界与控制面重塑',
      summary: '拆解 K8s 在 AI 沙箱场景下的架构错配与近版补课，对比预热池、同步热路径与乐观并发调度，以及高并发下资源超卖和跨机单写保护（Fencing）。',
    }, {
      slug: 'sandbox-case-cubesandbox',
      title: 'CubeSandbox 架构解析：从单机隔离到集群底座，全栈沙箱的垂直整合之路',
      summary: '对照 CubeSandbox v0.9.0 源码拆解其全栈垂直整合设计：Cloud Hypervisor 四层内存优化与软脏页真增量快照、Cubestor FOLLOW 破解 Page Cache 悬崖、CubeVS 三段 eBPF 零凭据代理，以及 CubeMaster 调度与架构复盘。',
    }, {
      slug: 'sandbox-case-substrate',
      title: 'Agent Substrate 架构解析：把算力池还给 K8s，用对象存储承接百万级休眠会话',
      summary: '对照 Agent Substrate 源码拆解云原生解耦路线：K8s WorkerPool 与 PostgreSQL 双层状态、gVisor/MicroVM 三级快照保真度、对象存储 Sleep/Wake 与直连 CSI、Request Parking 与零信任出网，以及控制面与调度短板复盘。',
    }, {
      slug: 'deepseek-3fs-vnext',
      title: 'DeepSeek 3FS 重磅升级：EB 级 AI 存储底座的演进',
      summary: '结合 3FS 生产论文与 DSec 实践，梳理 3FS 在训练 Checkpoint、100 PiB KVCache、Smallpond、DSec 沙箱与 500 PiB 归档中的真实角色，并拆解 vnext 五项核心演进。',
    }],
  },
  {
    id: 'my-tools',
    title: '自己做的工具',
    icon: 'terminal',
    description: '从日常遇到的小麻烦出发，记录工具的设计、实现和使用方法。',
    entries: [],
  },
] as const;

export const series = groups.map(({ entries, ...group }) => ({
  ...group,
  entries: entries.map((entry) => {
    const markdown = localMarkdown[`../content/${entry.slug}.md`];
    const heading = markdown?.getHeadings()[0];

    return {
      ...entry,
      title: markdown?.frontmatter.title ?? (heading?.depth === 1 ? heading.text : entry.title),
      href: `/articles/${entry.slug}/`,
      markdown,
      hasTitleHeading: heading?.depth === 1,
      seriesId: group.id,
      seriesTitle: group.title,
    };
  }),
}));

export const posts = series.flatMap((group) => group.entries).filter((entry) => entry.markdown);
