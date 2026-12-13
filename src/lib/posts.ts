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
      title: '沙箱介绍',
      summary: '从虚拟化演进讲起，拆解 AI Agent 沙箱在运行时隔离、控制面调度、零凭据网络、大镜像按需加载与快照超卖上的核心架构，并横向梳理业界代表方案。',
    }, {
      slug: 'sandbox-image-loading',
      title: '深入沙箱与 Linux 内核（一）：5–15 GB 大镜像如何做到按需秒开？',
      summary: '从 OCI 镜像结构与系统加载讲起，拆解文件级（FUSE → EROFS over fscache）与块级（DADI/TCMU → OverlayBD + ublk）两条懒加载路线，以及 AI 沙箱场景下的 Copy-Up 与 MicroVM 重复内存破局。',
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
