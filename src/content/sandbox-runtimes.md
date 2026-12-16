# AI Agent 沙箱运行时深潜：从隔离边界光谱，到 MicroVM 路线分化

*沙箱技术解析系列 · 第二篇*

![AI Agent 沙箱运行时光谱封面](./images/sandbox-runtimes-cover.png)

> 聊完沙箱的全局架构，这一篇往底层再沉一层，专门拆解最核心的安全基石——**运行时（Runtime）**。
>
> 市面上的沙箱底座从 `bwrap`、Wasm、容器一路跨到 gVisor、Firecracker、Cloud Hypervisor 和 QEMU，看似门派林立，本质上都在回答同一个问题：共享多少东西，把隔离边界画在哪一层。希望这份光谱梳理和 MicroVM 双雄拆解，能帮做底座选型的 Infra 同学少走弯路。

上一篇我们搭起了 AI Agent 沙箱的全局框架，聊到“运行时（Runtime）”解决的是最底层的安全边界问题。但真正翻开今天市面上活跃的 AI 产品，你会发现大家选的底座五花八门：

- **Claude Code / Codex CLI** 在你本地终端里敲命令，既没让你装 Docker 也没起虚拟机，却拦住了误删家目录和偷读 `~/.ssh`；
- **Cloudflare Workers** 在全球边缘节点微秒级拉起隔离环境跑一段代码；
- **Modal** 站在 Google 的用户态内核 **gVisor** 上跑无服务器任务；
- **E2B / AgentENV** 选择了极简微型虚拟机 **Firecracker**，而不少对接 Kubernetes 生态的平台偏爱 **Cloud Hypervisor**；
- 到了 **DeepSeek DSec**，甚至同时混用了容器、Firecracker 和老牌全功能 **QEMU**。

为什么同样叫“沙箱”，底层能分出这么多门派？这一篇，我们把市面上主流的沙箱运行时按<strong>“从最轻到最重”</strong>排成一条完整光谱，逐一讲清它们的隔离原理和能力边界，最后再把云端主力 **MicroVM** 里的双雄——**Firecracker 与 Cloud Hypervisor**——拉出来拆透它们的前世今生与真实差异。

## 一、一张光谱看懂六类沙箱运行时

理解运行时，最怕死记名词，最有效的方法是沿着<strong>“共享多少东西、隔离边界画在哪一层”</strong>排开来看：

![AI 沙箱运行时光谱：从最轻的进程沙箱到全功能虚拟机](./images/runtime-spectrum.svg)

从左往右，隔离边界从“给本机单个进程套个规则罩”，一路升级到“语言级虚拟机”、“共享内核的容器”、“用户态内核替身”、“硬件虚拟化独立精简内核”，再到“完整模拟主板和显卡的全功能虚拟机”。越往左越轻快、越省钱，但能防住的风险或兼容的软件生态也越受限；越往右防线越硬、兼容性越全，但启动耗时和基础内存底噪也随之抬高。

下面按从轻到重的顺序，把每一类逐一拆开看清楚。

## 二、轻量前沿：进程沙箱与语言级沙箱

在很多人印象里，“搞隔离 = 起 Docker 或虚拟机”。但实际上，有两类比容器还要轻得多的运行时，在本地开发和边缘计算场景里用得非常广泛。

### 1. 进程沙箱：`bubblewrap`（`bwrap`）与 macOS Seatbelt

当你在本机跑自主编程 Agent（例如 Claude Code 或 Codex CLI 开启内置 `/sandbox`）时，你希望它能直接用本机装好的编译器、Node、Git，但绝不许它执行 `rm -rf ~`、不许偷看 `~/.ssh` 或 `~/.aws` 凭证、也不许随随便便往陌生公网发请求。如果每敲一条命令都要打包进 Docker 镜像，本地开发体验立刻就毁了。

这类场景的答案，是操作系统原生的**进程级沙箱**——不建容器镜像、不启常驻守护进程（Daemon），毫秒级直接给单条子进程套上一个“受限视野罩”：

- **Linux 上的 `bwrap`（bubblewrap）**：最早由 Flatpak 桌面生态打造，是一个无需 root 权限的极简命令行包装器。它直接调用 Linux 内核的 **User Namespace**（让进程在沙箱里以为自己是 root，宿主机上仍是普通低权用户）、**Mount Namespace**（只把当前项目目录绑定为可读写，其余目录只读，把 `~/.ssh` 等敏感路径直接遮蔽成空目录）、**Network Namespace**（断掉裸公网，强制经由本地代理过滤域名）以及 **seccomp**，把一条命令关进临时笼子里。Linux 5.13+ 还可以配合非特权的 **Landlock** 安全模块，让进程主动把自己锁死在指定目录白名单内。
- **macOS 上的 Seatbelt（`sandbox-exec`）**：macOS 没有 Linux Namespace，苹果系统自带一套名为 Seatbelt 的强制访问控制机制，可以通过策略文件精确限制子进程能读写哪些路径、能否发起网络连接。

**适用边界很清晰**：进程沙箱极快、零镜像体积、和开发者本地环境无缝贴合，非常适合**个人本地防误操作和防提示注入偷本地凭证**。但它依然与宿主机共享整份操作系统内核和大部分系统状态（在较新 Linux 发行版上还常会撞上 AppArmor 限制非特权 User Namespace，也难跑嵌套容器或 Chromium 内置沙箱），因此**绝不能拿来跑云端多租户互不信任的强对抗代码**。

### 2. 语言 / 字节码沙箱：Wasm 与 V8 Isolates

如果任务根本不需要跑完整的 Linux 系统，只需要执行一段轻量的 JavaScript、Rust 或数据处理逻辑，可以把隔离边界再往上提一层——直接建在**语言虚拟机**里：

- **Wasm（WebAssembly，以 Wasmtime 等为代表）**：最初为浏览器设计的高性能二进制字节码格式，后来通过 **WASI（WebAssembly System Interface）** 走向服务端。Wasm 代码运行在严格受限的线性内存区间里，物理上碰不到宿主机其他内存；而且它遵循**能力安全模型（Capability-based）**——宿主机不显式把某个目录句柄或网络权限传给它，它连系统调用的门都摸不到。
- **V8 Isolates（以 Cloudflare Workers 为代表）**：直接复用 Chrome 的 V8 引擎，在同一个操作系统进程内划分出成千上万个彼此隔离的 JS 堆和执行上下文。

**优势与硬伤同样极端**：启动快到**微秒级**，单实例内存开销只有几 MB，单机能跑上万个并发，是边缘计算、插件系统和轻量函数胶水的绝佳底座。但它的硬伤在于**生态兼容性**——AI Coding Agent 动不动要敲 `bash`、`git`、`pip install`、跑 C/C++ 编译甚至开浏览器，而 Wasm / V8 跑不了完整的原生 Linux 工具链，因此没法取代完整的 OS 沙箱。

## 三、云端中坚：标准容器、用户态内核与全功能虚拟机

进入云端多租户场景，我们需要运行完整的 Linux 发行版和任意命令行工具，主流选择立刻聚焦到下面几类。

### 1. 标准容器（`runc` / Docker / containerd）

Linux 内核本身没有“容器”这个对象，标准容器就是被套上了 **Namespaces（切分进程、目录、网络视图）+ cgroups（限制 CPU、内存、进程数）+ Capabilities/seccomp（裁剪高危权限与系统调用）** 的普通宿主机进程。

它的优点是**性能几乎贴近裸机、镜像生态最庞大、兼容性最好**。软肋在于“共享内核”——所有被放行的三百多个系统调用最终都直接落入同一份宿主机 Linux 内核，一旦遇到类似 Dirty Pipe 或 `io_uring` 这类内核漏洞，就可能逃逸出容器危及整台宿主机。因此在 AI 沙箱里，标准容器要么用于内部可信任务，要么必须叠加强外围防线（如 AppArmor、eBPF 审计与物理网段断联，典型如 DSec 的软件工程容器档）。

### 2. 用户态内核（Google gVisor）

Google 开源的 **gVisor（`runsc`）** 走出了一条很巧的中间路线：既然宿主机 Linux 内核有数千万行 C 代码、容易出内存安全漏洞，不如用内存安全的 **Go 语言**在用户态重写一个“Linux 内核替身”——**Sentry**，再配一个独立的文件代理 **Gofer**。

容器应用发出的系统调用会被拦截（现代默认通过更高效的 `systrap` 机制）转交给 Sentry，进程调度、内存页表和 TCP/IP 网络协议栈全在 Go 用户态里消化掉，只有几十个最基础的底层操作才通过极窄的通道转给宿主机内核。

- **优势**：不需要云主机支持硬件嵌套虚拟化就能跑在标准 Kubernetes 节点上；没有第二份 Guest Linux 内核的开机引导耗时；而且容器全部内存由宿主机上的线性匿名文件（`/memfd`）统一管理，应用释放了内存宿主机立刻知晓，没有虚拟机的“内存语义鸿沟”，非常适合做进程快照。
- **代价**：每次系统调用多绕了一道弯。纯计算影响不大，但在 `npm install`、`cargo build` 这类海量小文件 `stat`/`open` 密集型场景下性能损耗明显；极少数偏门内核特性（如完整 `io_uring`）也无法支持。

### 3. 全功能虚拟机（QEMU / KVM）

老牌硬件虚拟化底座 **QEMU/KVM** 把防线建在 CPU 硅片指令集（Intel VT-x / AMD-V 与扩展页表 EPT）之上，每个沙箱跑一份完全独立的操作系统，同时用软件模拟出一整套完整的物理主板——BIOS/UEFI、PCIe 根桥、显卡、声卡、USB 控制器和触控总线。

它的冷启动动辄几秒到十几秒、内存底噪上百 MB，绝不可能拿来做高并发短任务；但它在 AI 沙箱谱系里依然有不可替代的**重型兜底生态位**——凡是轻量级沙箱跑不起来的 **Windows 桌面、完整 Linux 图形界面、Android 模拟器**，最终都得靠 QEMU Full VM 托底（比如 DeepSeek DSec 四级底座里的第 4 级）。

## 四、云端强隔离主力：MicroVM 与双雄演进（Firecracker vs Cloud Hypervisor）

前面看到，容器共享内核不放心，gVisor 密集小文件偏慢，QEMU 全硬件模拟又太重——于是云端多租户 AI 沙箱的绝对主力落在了 **MicroVM（微型虚拟机）** 身上：既保留 CPU 硬件虚拟化与独立 Linux 内核的硬隔离，又大刀阔斧砍掉老式 PC 的历史硬件模拟，并改用内存安全的 Rust 重写虚拟化监视器（VMM），把纯冷启动压进百毫秒、把快照恢复压进几毫秒。

### 1. 同宗同源的 Rust 虚拟化谱系

提到 MicroVM，最常被拿来对比的两个名字是 **Firecracker** 和 **Cloud Hypervisor**。它们其实算得上<strong>“同宗同源、分道扬镳”</strong>：

![Rust 轻量虚拟化家族谱系：从 crosvm、rust-vmm 到 Firecracker 与 Cloud Hypervisor](./images/rust-vmm-lineage-fc-vs-ch.svg)

整条 Rust 轻量虚拟化脉络的源头，是 Google 为 ChromeOS 打造的 **`crosvm`**——为了在 Chromebook 上安全运行 Linux 应用，Google 率先用 Rust 写出了第一个生产级 KVM 轻量 VMM，摆脱了用 C 语言写成、漏洞频发的庞大 QEMU。

2017–2018 年，AWS 为 Lambda 和 Fargate 打造 **Firecracker** 时，最初就是直接从 **`crosvm` fork** 出来的，随后大刀阔斧做减法，把桌面图形和所有跟云端无服务器函数无关的设备砍得干干净净。

很快，AWS、Google、Intel、Red Hat 等厂商发现大家都在重复造 Rust 虚拟化轮子、安全补丁来回搬运，于是在 2018 年底联合发起了 **`rust-vmm`** 开源组件库，把 KVM 接口封装（`kvm-ioctls`）、内存管理（`vm-memory`）、内核加载器（`linux-loader`）和 VirtIO 设备拆成公共积木。随后 Intel 发起、如今托管在 Linux 基金会的 **Cloud Hypervisor**，便没有 fork Firecracker，而是原生基于这套 `rust-vmm` 积木从零搭起来的。

### 2. Firecracker vs Cloud Hypervisor：设计哲学与核心差异

虽然共享同一套底层 Rust 基因，Firecracker 和 Cloud Hypervisor 今天已经彻底分化成了两种定位截然不同的引擎：

- **Firecracker（AWS）：极致极简主义，“删减即安全，开机即锁定”**
  - **设备极简到极致**：刻意砍掉复杂的 PCI 总线枚举，通过极简静态 MMIO 只暴露固定几种必要设备（`virtio-blk` 块盘、`virtio-net` 网卡、`virtio-vsock` 通道、串口和内存气球）。
  - **大刀阔斧做减法**：遵循 **One-Shot 铁律**，开机瞬间硬件拓扑与资源上限永久锁死——**刻意不支持 `virtio-fs` 与 `virtio-pmem`、不支持 CPU/内存/设备热插拔、不支持在线热迁移、不支持 VFIO 硬件直通、不支持 `qcow2`（只认裸块盘）、不支持 `vhost-user`、不支持 UEFI/Windows、不支持机密计算与大规格 Virtual NUMA，也不模拟图形显卡和音视频外设**。
  - **换来的极致回报**：极窄的攻击面（配合 Jailer 降权和仅约 40 个系统调用的 Seccomp 白名单）、不到 **5 MB** 的 VMM 额外内存底噪、约 **125 ms** 的纯冷启动，以及开箱即用的本地 `MAP_PRIVATE` 毫秒级快照恢复。这让它成了 AWS Lambda、E2B、AgentENV、Vercel Sandbox 等标准云端微沙箱的首选引擎。

- **Cloud Hypervisor（Intel / Linux 基金会）：现代云原生多面手**
  - **砍掉老 PC 包袱，保留现代云能力**：同样扔掉了 BIOS、软驱、PS/2 鼠标等古董仿真，但它保留了 **VirtIO-PCI 总线**，面向更通用的现代云主机、持久化工作区与重度容器编排场景。
  - **完整支持 Firecracker 砍掉的高级特性**：原生支持 **`virtio-fs`** 共享宿主机目录、支持 **`virtio-pmem` DAX** 让多台 VM 共享只读物理页、支持 **CPU / 内存 / PCI 设备热插拔**、支持 **Live Migration 热迁移**、支持 **VFIO 硬件直通（GPU 与 SR-IOV 网卡）**、支持 `qcow2`、`vhost-user`、大规格 Virtual NUMA、机密计算（TDX / SEV-SNP），甚至支持运行 Windows Guest 与微软 Hypervisor（MSHV）后端。
  - **取舍**：功能更全、扩展性更强，代价是代码体量、攻击面和基础内存底噪略高于 Firecracker（但依然远轻于传统 QEMU）。

| 对比维度 | Firecracker（AWS） | Cloud Hypervisor（Intel / LF） |
| --- | --- | --- |
| **核心定位** | Serverless 函数、短周期/高频微沙箱 | 现代通用云 VM、持久化沙箱、Kata 容器底座 |
| **设备总线** | 极简静态 MMIO（无 PCI 总线） | VirtIO-PCI 总线（支持复杂设备拓扑） |
| **`virtio-fs` / `virtio-pmem`** | ❌ 上游默认不支持 | ✅ 原生支持 |
| **热插拔（CPU/内存/设备）** | ❌ 不支持（仅靠气球在上限内伸缩） | ✅ 原生支持 |
| **热迁移 / VFIO / `vhost-user`** | ❌ 不支持 | ✅ 原生支持 |
| **磁盘格式 / Guest OS** | 仅 Raw 裸盘 / 精简 Linux | `raw`、`qcow2`、`vhdx` / Linux、Windows |

落地选型时，有两点非常容易被忽略的真实影响值得单独拎出来：

- **没有 `virtio-fs`，本质上是没法共享宿主机文件系统。** 不管宿主机上是本地项目目录、K8s 动态更新的 `ConfigMap`/`Secret`，还是已经挂好的 NFS / CephFS / 3FS，Firecracker 统统共享不进去，宿主机只能递给它块存储；如果逼着虚拟机自己走网络去挂 NFS 或 Ceph，反而会把存储路由和认证凭据暴露给不可信沙箱。再加上静态锁死的块盘容量与无热插拔特性，Firecracker 天然更适合“单任务隔离、自建块盘与文件接口”的云沙箱，而 CH 更适合深度融入 K8s 卷生态与持久化开发机。
- **没有虚拟显卡，不代表跑不了 Browser Use 和桌面 Computer Use。** 网页自动化（Playwright / Browser Use）跑的是无头浏览器（CPU 软件渲染），常规 Linux 桌面（如 E2B Desktop）则在 Firecracker 里起纯内存虚拟屏 `Xvfb` + 轻量桌面 XFCE 照样跑得很顺；Firecracker 真正跑不了的，只有 **Windows 软件、Android 模拟器，以及重度吃 GPU 硬件加速的 3D/视频图形应用**。

### 3. 除了它俩，还有哪些代表性的 Rust VMM 分支？

围绕 Rust 虚拟化生态，还有几个定位各不相同的知名分支，刚好补齐了 Firecracker 和 Cloud Hypervisor 覆盖不到的空白：

- **`crosvm`（Google，源头鼻祖）**：Firecracker 的老祖宗，但它自身一直独立演进，至今仍是 ChromeOS 与 Android 虚拟化框架（AVF）的主力。与 Firecracker 正好相反，它专精**端侧多外设隔离**，支持 `virtio-gpu` 3D 加速、音频、摄像头、USB、Wayland 窗口直通，并采用多进程架构把每个设备拆进独立低权进程。
- **`Dragonball`（阿里/蚂蚁，RunD / Kata `runtime-rs` 核心）**：基于 `rust-vmm` 构建，专攻**极高密度安全容器**。传统 Kata 每起一个沙箱要串联 `containerd-shim` + `virtiofsd` + `VMM` 三个独立进程（底噪高达 70–160 MB）；Dragonball 直接作为库与 `inline-virtio-fs` **三合一内嵌进同一个 Rust 进程空间**，消灭跨进程 IPC，把单实例结构内存开销压到 **~13.7–20 MB**。
- **`libkrun`（Red Hat 主导，Microsandbox / BoxLite 底座）**：同样基于 `rust-vmm`，但产品形态不是独立进程，而是一个**免 Root、原生跨平台的嵌入式动态库**（`.so`/`.dylib`），抹平了 Linux KVM 与 macOS Apple Silicon `Hypervisor.framework` 的差异，让开发者在自己的 MacBook 上无需 `sudo` 就能百毫秒拉起硬件级微虚机。
- **`StratoVirt`（华为 openEuler）**：纯 Rust 编写，特色是用一套统一底座通过切换主板模式**同时兼顾轻量化 MicroVM（对标 Firecracker）和标准通用 VM（支持 PCIe、UEFI、热插拔）**。
- **`CubeHypervisor`（腾讯云 CubeSandbox）**：基于 `rust-vmm` 自主构建（不直接套壳 Firecracker 黑盒二进制），把冷启压进 `<60 ms`、底噪 `<5 MB`，方便与自研存储克隆（Reflink）、eBPF 微隔离和零凭据网关深度整合。

*(顺带厘清一个常见误区：**Kata Containers** 本身并不是 VMM，而是“把微型虚拟机包装成标准 Kubernetes / containerd 容器接口的适配层”——它让上层沿用容器编排方式，底下则按配置去拉起 QEMU、Cloud Hypervisor、Firecracker 或内嵌的 Dragonball。)*

## 五、一屏总结：不同场景该怎么选运行时？

| 运行时类别 | 代表实现 | 隔离边界 | 启动延迟 | 额外开销 | 完整 Linux 兼容 | 最适合的 AI 场景 |
| --- | --- | --- | --- | --- | --- | --- |
| **进程沙箱** | `bwrap` / Seatbelt | 共享内核 + 进程视图/MAC | 毫秒级 | 极低（零镜像） | 复用本机环境 | 本地 Coding CLI 防误删与防盗本机凭证 |
| **语言沙箱** | Wasm / V8 Isolates | 线性内存虚拟机 + 能力授权 | 微秒级 | 几 MB | ❌ 不支持 Bash/编译 | 边缘轻量脚本、无状态插件与胶水函数 |
| **标准容器** | `runc` / containerd | 共享宿主机内核 | 百毫秒级 | 极低，近原生 | ✅ 极高 | 内部可信任务、强加固的 SWE 评测容器 |
| **用户态内核** | Google gVisor | Go 内核替身拦截 syscall | 百毫秒级 | 较低（小文件偏慢） | ⚠️ 较高（少数受限） | K8s 多租户隔离、无嵌套虚拟化的云主机 |
| **微型虚拟机** | Firecracker / CH / Kata | CPU 硬件虚拟化 + 独立内核 | 百 ms 冷启 / ms 快照 | 低（VMM `<5 MB` 起） | ✅ 极高 | 云端不可信 Agent、多租户云电脑、RL 探索 |
| **全功能 VM** | QEMU / KVM | 硬件虚拟化 + 全硬件模拟 | 数秒级 | 高（上百 MB） | ✅ 全系统兼容 | Windows、完整图形桌面、Android 模拟器 |

选运行时从来不是“越重越安全越好”，而是**拿刚好够用的隔离边界，换取最高的并发密度和最顺手的生态**——这也是为什么头部大规模平台（如 DSec）最终都走向了“按任务风险与形态分级路由”，而不是拿一种底座硬套所有场景。

彻底摸清了这些运行时各自怎么隔离、各自能接什么虚拟设备（比如为什么 Firecracker 只认 `virtio-blk` 而 Cloud Hypervisor 能接 `virtio-fs` 和 `virtio-pmem`），接下来的两篇——**《5–15 GB 大镜像如何做到按需秒开》**与**《内存快照、瞬时分叉与高密度超卖》**——所有底层的内核设计选择也就水到渠成了。
