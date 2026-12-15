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
      title: '沙箱运行时全景：从 bwrap、Wasm、容器到 MicroVM',
      summary: '按从轻到重的六阶光谱梳理进程沙箱（bwrap/Seatbelt）、Wasm/V8、容器、gVisor、MicroVM 与全功能 VM，并深拆 Firecracker、Cloud Hypervisor 及 Rust 虚拟化家族的差异与取舍。',
    }, {
      slug: 'sandbox-image-loading',
      title: '深入沙箱与 Linux 内核（一）：5–15 GB 大镜像如何做到按需秒开？',
      summary: '从 OCI 镜像结构与系统加载讲起，拆解文件级（FUSE → EROFS over fscache）与块级（DADI/TCMU → OverlayBD + ublk）两条懒加载路线，以及 AI 沙箱场景下的 Copy-Up 与 MicroVM 重复内存破局。',
    }, {
      slug: 'sandbox-memory-and-snapshot',
      title: '深入沙箱与 Linux 内核（二）：内存快照、瞬时分叉与高密度超卖',
      summary: '拆解 MicroVM 内存恢复的三重境界（Copy / MAP_PRIVATE / userfaultfd）、内存与磁盘同步 Fork 机制，以及用 virtio-pmem、气球/FPR 与 DAMON 打破虚拟化语义鸿沟实现高密度超卖。',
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
