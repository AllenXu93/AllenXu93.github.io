// 按合并时间从近到远排列。
export const contributions = [
  {
    project: 'ModelExpress',
    year: 2026,
    summary: '让新启动的 SGLang 实例复用其他实例的 JIT 缓存，减少重复编译。',
    href: 'https://github.com/ai-dynamo/modelexpress/pull/490',
    number: 490,
  },
  {
    project: 'Dynamo',
    year: 2026,
    summary: '补齐 SGLang 对话请求的首个 token 延迟、生成间隔和缓存命中量等指标。',
    href: 'https://github.com/ai-dynamo/dynamo/pull/10779',
    number: 10779,
  },
  {
    project: 'Node Feature Discovery',
    year: 2025,
    summary: '修复节点拓扑更新时的 CPU 信息上报问题。',
    href: 'https://github.com/kubernetes-sigs/node-feature-discovery/pull/1979',
    number: 1979,
  },
  {
    project: 'HAMi-core',
    year: 2025,
    summary: '修复同一个容器内多个进程的显存用量统计错误。',
    href: 'https://github.com/Project-HAMi/HAMi-core/pull/34',
    number: 34,
  },
  {
    project: 'Kubernetes',
    year: 2024,
    summary: '调整 kubelet 重启后的检查顺序，避免首次同步时把正常节点误报为 NotReady。',
    href: 'https://github.com/kubernetes/kubernetes/pull/124430',
    number: 124430,
  },
  {
    project: 'KubeSkoop',
    year: 2024,
    summary: '给网络诊断命令增加自定义参数，支持指定 Calico 的宿主机网卡。',
    href: 'https://github.com/alibaba/kubeskoop/pull/148',
    number: 148,
  },
];
