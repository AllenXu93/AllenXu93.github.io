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
      title: '深入沙箱与 Linux 内核（二）：内存快照、瞬时分叉与高密度超卖',
      summary: '拆解 MicroVM 内存恢复的三重境界（Copy / MAP_PRIVATE / userfaultfd）、内存与磁盘同步 Fork 机制，以及用 virtio-pmem、气球/FPR 与 DAMON 打破虚拟化语义鸿沟实现高密度超卖。',
    }, {
      slug: 'deepseek-3fs-vnext',
      title: 'DeepSeek 3FS 大版本升级：从生产负载看 EB 级 AI 存储底座的演进',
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
