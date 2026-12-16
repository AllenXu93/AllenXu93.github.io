# AI Agent 沙箱运行时深潜：从隔离边界光谱，到 MicroVM 路线分化

*沙箱技术解析系列 · 第二篇*

![AI Agent 沙箱运行时光谱封面](./images/sandbox-runtimes-cover.png)

> 聊完沙箱的全局架构，这一篇往底层再沉一层，专门拆解最核心的安全基石——**运行时（Runtime）**。
>
> 市面上的沙箱底座从 `bwrap`、Wasm、容器一路跨到 gVisor、Firecracker、Cloud Hypervisor 和 QEMU，看似门派林立，本质上都在回答同一个问题：共享多少东西，把隔离边界画在哪一层。希望这份光谱梳理和 MicroVM 双雄拆解，能帮做底座选型的 Infra 同学少走弯路。

上一篇我们搭起了 AI Agent 沙箱的全局框架，聊到“运行时（Runtime）”解决的是最底层的安全边界问题。但真正翻开今天市面上活跃的 AI 产品，你会发现大家选的底座五花八门：

- **Claude Code / Codex CLI** 在你本地终端里敲命令，既没让你装 Docker 也没起虚拟机，却拦住了误删家目录和偷读 `~/.ssh`；
- **Cloudflare Workers** 在全球边缘节点微秒级拉起隔离环境跑一段代码；
- **Modal** 站在 Google 的用户态内核 **gVisor** 上跑无服务器任务，甚至把几十 GB GPU 显存做进了快照；
- **E2B / AgentENV** 选择了极简微型虚拟机 **Firecracker**，而不少对接 Kubernetes 生态的平台偏爱 **Cloud Hypervisor**；
- 到了 **DeepSeek DSec**，甚至同时混用了容器、Firecracker 和老牌全功能 **QEMU**。

为什么同样叫“沙箱”，底层能分出这么多门派？这一篇，我们把市面上主流的沙箱运行时按<strong>“从最轻到最重”</strong>排成一条完整光谱，沉到底层机制讲清每一类怎么画边界、真正贵在哪儿、又拦不住什么；最后再把云端绝对主力 **MicroVM** 拆透——回答一线选型最常争论的问题：**做 Agent 沙箱，到底该选 Firecracker 还是 Cloud Hypervisor？其他 Rust VMM 分支又各自在往什么方向演进？**

## 一、一张光谱看懂六类沙箱运行时

理解运行时，最怕死记名词，最有效的方法是沿着<strong>“共享多少东西、隔离边界画在哪一层”</strong>排开来看：

![AI 沙箱运行时光谱：从最轻的进程沙箱到全功能虚拟机](./images/runtime-spectrum.svg)

从左往右，隔离边界从“给本机单个进程套个规则罩”，一路升级到“语言级虚拟机”、“共享内核的容器”、“用户态内核替身”、“硬件虚拟化独立精简内核”，再到“完整模拟主板和显卡的全功能虚拟机”。越往左越轻快、越省钱，但能防住的风险或兼容的软件生态也越受限；越往右防线越硬、兼容性越全，但启动耗时和基础内存底噪也随之抬高。

下面按从轻到重的顺序，把每一类的底层机制和工程边界逐一拆开。

## 二、轻量前沿：进程沙箱与语言级沙箱

在很多人印象里，“搞隔离 = 起 Docker 或虚拟机”。但实际上，有两类比容器还要轻得多的运行时，在本地 Coding Agent 和边缘计算场景里用得非常广泛。

### 1. 进程沙箱：`bubblewrap`（`bwrap`）与 macOS Seatbelt

当你在本机跑自主编程 Agent（例如 Claude Code 或 Codex CLI 开启内置 `/sandbox`）时，你希望它能直接用本机装好的编译器、Node、Git 和本地缓存，但绝不许它执行 `rm -rf ~`、不许偷看 `~/.ssh` 或 `~/.aws` 凭证、也不许随随便便把环境变量发到陌生公网。如果每敲一条命令都要打包进 Docker 镜像，本地开发体验立刻就毁了。

这类场景的答案，是操作系统原生的**进程级沙箱**——不建容器镜像、不启常驻守护进程（Daemon），毫秒级直接给单条子进程套上一个“受限视野罩”：

- **Linux 上的 `bwrap`（bubblewrap）**：最早由 Flatpak 桌面生态打造，是一个无需 root 权限的极简命令行包装器。它直接通过 `clone()`/`unshare()` 调用 Linux 内核原语把一条命令关进临时笼子：用 **User Namespace** 让进程在沙箱里拥有独立的 UID 映射（宿主机上仍是普通低权用户）；用 **Mount Namespace** 以只读方式绑定系统根目录，仅把当前项目目录绑定为可读写，同时用空目录或 `tmpfs` 把 `~/.ssh`、`~/.aws` 等敏感路径直接遮蔽（Mask）；网络侧更是干脆——创建一个**没有外网网卡的空 Network Namespace**，再通过挂载进来的 Unix Domain Socket（配合 `socat` 或内置桥接器）把所有 HTTP/HTTPS 流量强制导流到宿主机的本地过滤代理，彻底封死绕过代理直连 IP 的可能。在 Linux 5.13+ 上，进程还可以叠加非特权的 **Landlock LSM**，在进入业务代码前主动把文件系统访问范围锁死在白名单路径树内，一旦收紧不可撤销。
- **macOS 上的 Seatbelt（`sandbox-exec`）**：macOS 没有 Linux Namespace，苹果系统内核的 TrustedBSD MAC 框架内置了一套名为 Seatbelt 的强制访问控制机制。Coding CLI 会在拉起子进程前动态生成一份 Scheme 语法的策略文件（SBPL），在内核路径解析和 `socket()`/`connect()` 钩子处按白名单放行：只允许写入当前工作区和临时目录、禁止读取敏感凭据目录、并只允许连接本地环回代理端口。

**底层天花板很清晰**：进程沙箱极快、零镜像体积、和开发者本地工具链无缝贴合，非常适合**个人本地防误操作和防提示注入偷本地凭证**。但它本质上仍与宿主机共享整份操作系统内核与大量全局内核对象——在 Linux 上，非特权 User Namespace 反而会扩大普通用户可触达的内核攻击面（例如历史上的 `netfilter`/`nftables`、`io_uring` 提权漏洞，这也是 Ubuntu 24.04 默认通过 AppArmor 限制非特权 UserNS 的原因），且经常与嵌套容器或 Chromium 内置沙箱冲突。因此它**绝不能拿来跑云端多租户互不信任的强对抗代码**。

### 2. 语言 / 字节码沙箱：Wasm 与 V8 Isolates

如果任务根本不需要跑完整的 Linux 操作系统，只需要执行一段轻量的 JavaScript、Rust 或数据处理胶水逻辑，可以把隔离边界直接建在**语言运行时虚拟机**里，彻底绕开操作系统进程和内核隔离的开销：

- **Wasm（WebAssembly，以 Wasmtime 为代表）**：最初为浏览器设计的高性能二进制字节码格式，后来通过 **WASI（WebAssembly System Interface）** 走向服务端。它的核心安全机制是**受限线性内存 + 能力安全模型（Capability-based）**：Wasm 引擎在 64 位虚拟地址空间里为每个实例划出一段带大块不可访问保护页（Guard Page，常为 4 GB 虚拟保留区）的线性内存，靠硬件 MMU 缺页异常代替软件越界检查，让沙箱代码在物理上碰不到宿主机其他内存；同时它遵循严格的“默认零权限”原则——宿主机不通过 WASI 显式把某个目录句柄或网络套接字传给它，它连系统调用的门都摸不到。
- **V8 Isolates（以 Cloudflare Workers 为代表）**：直接复用 Chrome 的 V8 引擎，在**同一个操作系统进程内**划分出成千上万个彼此隔离的 JS 堆和执行上下文，连进程创建和内核态上下文切换都省掉了。

**优势与硬伤同样极端**：启动快到**微秒级**，单实例内存开销只有几 MB，单机能扛上万并发，是边缘计算、插件系统和轻量工具函数的绝佳底座。但它在 AI Agent 场景里有两道绕不过的墙：一是**生态兼容性**——Coding Agent 动不动要敲 `bash`、`git`、`pip install`、跑 C/C++ 编译甚至开无头浏览器，Wasm / V8 跑不了完整原生 Linux 工具链；二是**共享地址空间的微架构风险**——同进程跑多租户 V8 Isolate 必须严肃应对 Spectre 等 CPU 投机执行侧信道（往往要靠精度模糊化的时钟、指针压缩、跨租户分进程调度来兜底）。因此它只能做轻量工具执行层，没法替代完整 OS 沙箱。

## 三、云端四档底座：从共享内核到硬件隔离的底层机制

进入云端多租户场景，Agent 需要运行完整的 Linux 发行版和任意命令行工具。围绕“安全边界画在哪一层”与“启动/密度代价怎么控”，云端逐渐形成了从轻到重的四档完整底座：**标准容器、用户态内核、微型虚拟机、全功能虚拟机**。

### 1. 标准容器（`runc` / containerd）：内核视图切分与共享内核的硬伤

Linux 内核本身并没有“容器”这个一级对象。当你执行 `docker run` 或 K8s 拉起一个 Pod，底层 OCI 运行时（如 `runc`）做的其实是给普通宿主机进程叠加三层内核约束：

- **Namespaces 切视野**：PID、Mount（配合 `OverlayFS` + `pivot_root` 切换根文件系统）、Net、IPC、UTS、User，让进程误以为自己独占一台机器；
- **cgroups 限资源**：通过 cgroup v2 限制 CPU 时间片、内存硬上限（触发 OOM 只杀容器内进程）、PID 数量和磁盘 IOPS，防资源耗尽型的“吵闹邻居”；
- **Capabilities + seccomp-bpf + LSM 砍权限**：剥离大部分 `CAP_*` 特权，通过 seccomp-bpf 过滤高危系统调用（Docker 默认禁用约 40 多个危险 syscall），再辅以 AppArmor/SELinux 限制敏感路径。

这套机制的优势无可争议：**计算与 I/O 性能几乎贴近裸机、镜像生态最庞大、兼容性接近 100%**。但拿它跑不可信 AI Agent 代码时，底层有两个硬伤绕不开：

- **共享内核的信任边界**：即便套满加固策略，正常编译和联网依然要放行 300 多个系统调用，这些请求全部直接进入同一份宿主机 Linux 内核（数千万行 C 代码）。更棘手的是，**`seccomp-bpf` 只能检查系统调用号和寄存器里的标量参数，看不到指针指向的字符串路径或结构体内容**——无法仅靠 seccomp 精细区分“读项目代码”还是“探测敏感路径”；一旦不可信代码触发内核越界漏洞（如历史上的 Dirty Pipe、`io_uring` 或 `netfilter` 漏洞），就能直接逃逸危及整台宿主机。
- **高频启停的编排损耗**：`runc` 为长周期服务设计，高频创建销毁时频繁操作 `OverlayFS` 挂载、NetNS 配置与 cgroup 树，在每秒数百上千次创建的节点上极易触发内核锁抖动。

因此在 AI 沙箱里，标准容器要么用于内部可信代码评测，要么必须叠加极强的外围纵深防线（非特权 UserNS + AppArmor/Landlock + eBPF 行为审计 + 物理网段彻底断联，典型如 DeepSeek DSec 面向软件工程的强化容器档）。

### 2. 用户态内核（Google gVisor）：Sentry 拦截、Gofer 文件税与 `nvproxy`

Google 开源的 **gVisor（`runsc`）** 走出了一条很巧的中间路线：既然宿主机 Linux 内核太庞大且用 C 语言编写、容易出内存安全漏洞，不如用内存安全的 **Go 语言**在用户态重写一个独立的“Linux 内核替身”——**Sentry**，再配一个独立的文件系统代理进程 **Gofer**。

理解 gVisor 的真实优缺点，关键要看它的三条内部路径：

- **系统调用拦截（`systrap` 平台）**：早期 gVisor 依赖 `ptrace` 拦截应用 syscall，每次调用要触发多次宿主机内核切换，慢得感人。现代 gVisor 默认改用自研的 **`systrap`** 机制——在容器进程地址空间里注入极简 stub 线程与共享内存环形缓冲区，通过 `SECCOMP_RET_TRAP` 将应用发出的系统调用快速交接给 Sentry 处理，进程调度、虚拟内存页表和完整的用户态 TCP/IP 网络协议栈（`netstack`）都在 Go 进程里消化掉，只有几十个经过严格裁剪的基础系统调用才会落向宿主机内核。
- **文件访问的“跨进程税”（Gofer 瓶颈）**：Sentry 本身刻意被剥夺了直接访问宿主机文件系统的权限，所有宿主机挂载目录的文件读写，都必须经由独立的 **Gofer** 进程通过 LISAFS（早期为 9P）协议跨进程转发。这就是为什么 gVisor 跑纯 CPU 计算损耗很低，但一碰到 `npm install`、`cargo build`、`git status` 这类**海量小文件高频 `stat`/`open`/`close`** 场景，IPC 往返累加起来性能立刻明显下滑；此外，极少数偏门内核特性（如完整 `io_uring`、部分 eBPF 特性）Sentry 并未实现。
- **独特红利：无“内存语义鸿沟”与 GPU 快照**：因为没有第二份 Guest Linux 内核，gVisor 不需要硬件嵌套虚拟化，能直接跑在任意公有云普通虚拟机和标准 K8s 节点上；而且容器内存直接落在宿主机管理的线性匿名文件（`/memfd`）上，应用释放了内存宿主机立刻知晓，非常适合高密度超卖和进程级 Checkpoint。更值得一提的是，gVisor 内置了 **`nvproxy`** 模块，专门代理和追踪容器向 `/dev/nvidia*` 发出的 CUDA `ioctl` 调用——这也正是 **Modal** 能够打通 NVIDIA `cuda-checkpoint`、把几十 GB GPU 显存推理现场冻结恢复的底层基石。

### 3. 微型虚拟机（MicroVM）：EPT 硬边界、Direct Boot 与纵深防御

标准容器共享内核不放心，gVisor 密集小文件编译偏慢且有兼容性死角，传统虚拟机又太笨重——于是，今天云端多租户不可信 AI Agent 沙箱的绝对主力，落在了 **MicroVM（微型虚拟机）** 身上。

MicroVM 并不是某种“加强版容器”，而是**货真价实的硬件虚拟化虚拟机**。它之所以能同时拿到“虚拟机级硬隔离”和“接近容器的百毫秒速度”，靠的是四层环环相扣的底层设计：

1. **硬件级内存与指令隔离（KVM + VT-x/AMD-V + EPT）**：宿主机通过 Linux KVM 模块借用 CPU 硬件虚拟化扩展，为每个沙箱运行一份**完全独立的精简 Guest Linux 内核**。沙箱内应用发出的三百多个系统调用全部由自己的 Guest 内核消化，根本碰不到宿主机内核。哪怕攻击者用 0-day 漏洞攻破了 Guest 内核、拿到虚拟机里的 `root` 权限，它看到的也只是假物理地址（GPA）；CPU 硬件 MMU 在访问物理内存时会强制查第二层<strong>扩展页表（EPT / NPT）</strong>完成 GPA → 宿主机物理地址（HPA）翻译——只要宿主机没把别的内存划进这张硬件页表，沙箱在物理硅片层面就完全越不了界。
2. **把“10 秒开机税”砍到百毫秒（Direct Kernel Boot + 极简 VirtIO）**：传统虚拟机慢，不是慢在 CPU 虚拟化，而是慢在认真演了一遍物理 PC 上电——BIOS/UEFI 自检、读磁盘引导扇区 GRUB、解压压缩内核、枚举 PCIe 插槽、再拉起几十个 `systemd` 后台服务。MicroVM 彻底扔掉这套历史包袱：**VMM 直接在宿主机把未压缩的精简 `vmlinux` 加载到 Guest 内存，写好初始页表和寄存器，一步跳进内核启动入口**；虚拟设备只留基于半虚拟化 VirtIO 协议的极简核心（块盘 `virtio-blk`、网卡 `virtio-net`、宿主机直连通道 `virtio-vsock`、内存气球 `virtio-balloon`），PID 1 直接起极轻量的 Guest Agent（如 `envd`/`execd`）替代 `systemd`。一番瘦身下来，纯冷启压到 ~100 ms，再叠加内存快照甚至能压进个位数毫秒。
3. **VMM 自身的纵深防御（Rust + Jailer）**：虚拟机里唯一能走出 EPT 边界的路径，是通过虚拟磁盘、虚拟网卡发起的 I/O 请求（触发 VM-Exit 交由宿主机用户态 VMM 处理）。为了防止攻击者利用设备模拟漏洞攻破 VMM，新一代 MicroVM 全部改用内存安全的 **Rust** 编写 VMM（消灭 C 语言缓冲区溢出类漏洞），并在外层套上 **Jailer**——把每个 VMM 进程关进独立的 `chroot`、独立低权 UID/GID、独立 Namespace/cgroup，并挂上仅放行约 40 个系统调用的极严 seccomp 白名单。即使最坏情况下 VMM 失守，攻击者仍被锁死在宿主机死牢里。
4. **并非银弹——MicroVM 的三道真实工程代价**：
   - **挑宿主机算力**：强依赖硬件 KVM（`/dev/kvm`），在很多公有云普通虚机上默认不开放嵌套虚拟化，规模部署往往需要裸金属服务器（Bare Metal）或专用支持嵌套虚拟化的实例规格；
   - **引入“内存语义鸿沟”**：宿主机只看到给虚拟机分了一整块内存区间，不知道 Guest 内核里面哪些页早就被 Python 释放、哪些只是冷缓存，必须靠内存气球、空闲页上报、`virtio-pmem` DAX 等进阶手段协同回收（第四篇会专门拆解）；
   - **镜像与文件共享更复杂**：标准容器直接共享宿主机 `OverlayFS` 目录，而 MicroVM 拥有独立 Guest 内核，如何高效把 5–15 GB 业务镜像和宿主机目录“喂”进虚拟机，直接催生了下面第四章要拆的 **Firecracker 与 Cloud Hypervisor 两条技术路线的深刻分化**。

### 4. 全功能虚拟机（QEMU / KVM）：完整硬件仿真的代价与重型兜底生态位

老牌硬件虚拟化底座 **QEMU/KVM** 同样站在 CPU 硬件虚拟化与 EPT 防线之上，但它走的是“全兼容通用计算机”路线：用数百万行 C 代码在单个用户态地址空间里完整模拟出一套物理主板——SeaBIOS/OVMF UEFI 固件、完整的 PCIe 根桥、ACPI 电源表、显卡、声卡、USB 控制器和触控总线。

这意味着它的冷启耗时动辄几秒到十几秒、单实例内存底噪上百 MB，且庞大的 C 代码设备仿真层带来了更大的潜在攻击面（生产环境通常需配合 `libvirt` + sVirt/SELinux 强约束），绝不可能拿来做每秒数千次创建的高并发短任务。但它在 AI 沙箱谱系里依然守着不可替代的**重型兜底生态位**——凡是轻量级 MicroVM 刻意砍掉的能力，比如 **Windows 桌面应用操控、完整 Linux 硬件加速图形界面、Android 模拟器、复杂 PCIe/GPU 直通**，最终都得靠 QEMU Full VM 托底（典型如 DeepSeek DSec 四级底座里的第 4 级）。

## 四、MicroVM 路线分化：Firecracker、Cloud Hypervisor 与 Rust 虚拟化家族

既然 MicroVM 已经成为云端不可信 Agent 沙箱的主力底座，真正落到架构选型时，几乎每个 Infra 团队都会立刻撞上一道核心选择题：**同样是基于 KVM 和 Rust 写的微型虚拟机，为什么业界一边倒向 Firecracker，另一边却力推 Cloud Hypervisor？还有那么多基于 `rust-vmm` 的自研分支，到底谁更适合 Agent 沙箱？**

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
  - **换来的极致回报**：极窄的攻击面（配合 Jailer 降权和仅约 40 个系统调用的 Seccomp 白名单）、不到 **5 MB** 的 VMM 额外内存底噪、约 **125 ms** 的纯冷启动，以及开箱即用的本地 `MAP_PRIVATE` / 外置 UFFD 毫秒级快照恢复。这让它成了 AWS Lambda、E2B、AgentENV、Vercel Sandbox 等标准云端微沙箱的首选引擎。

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

### 3. 回到工程本质：做 AI Agent 沙箱，该选 Firecracker 还是 Cloud Hypervisor？

对比完能力清单，很多人会冒出一个直觉判断：*“Cloud Hypervisor 什么都支持、还一样是 Rust 写的，那做 Agent 沙箱是不是直接上 CH 就一劳永逸了？”*

**答案是否定的。** 在今天的工业界实践里，Cloud Hypervisor 并没有统一 Agent 沙箱，Firecracker 也远没有过时——两者其实精准对应了 **Agent 沙箱的两种典型业务形态**，再加上头部大厂正在走的**第三条路**：

- **场景 A：高并发、短周期、高频分叉的云端微沙箱（Code Interpreter、自主 Coding Agent、Agentic RL 探索）→ 首选依然是 Firecracker。**
  - 原因不在“冷启快几十毫秒”，而在**快照确定性与存储架构的契合度**。Firecracker 的静态 MMIO 设备树极小且不可变，设备状态序列化干净利落，围绕 `MAP_PRIVATE` 和外置 `userfaultfd`（UFFD）做的毫秒级快照恢复与高频 Fork，在 AWS Lambda、E2B、AgentENV 和 DeepSeek DSec 的 MicroVM 档上已经过超大规模生产验证。
  - 至于 Firecracker 最大的短板“不支持 `virtio-fs`”，现代大规模沙箱其实早就换了打法——用 **OverlayBD + `ublk`** 直接在块层把大镜像和增量快照做成 `virtio-blk` 裸块盘喂进去，既实现 64 KB 块级按需加载和跨物理机 Fork，还省掉了每台 VM 额外养一个 `virtiofsd` 进程的底噪和协议税。当你不需要共享宿主机目录时，CH 保留的 PCI 总线、热插拔和丰富设备模拟，反而会变成多余的复杂度与攻击面。

- **场景 B：长周期持久化云工作区、重度融合 Kubernetes 生态、或需要内存 DAX / 硬件直通 → 选 Cloud Hypervisor（通常配 Kata Containers）。**
  - 一旦你的沙箱出现下面四个信号之一，Firecracker 的 One-Shot 铁律就会变成紧箍咒，这时 CH 的优势会立刻反超：
    1. **强依赖 K8s 卷与共享存储**：必须直接把宿主机的 `ConfigMap`/`Secret`、NFS、CephFS 或分布式文件目录映射进沙箱（离不开 `virtio-fs`）；
    2. **追求同机只读物理页零重复（`virtio-pmem` DAX）**：把基础系统盘和公共依赖库通过 DAX 直接映射进同机数百台 VM，彻底消灭 Guest Page Cache 重复占用（实测能直接砍掉约 40% 峰值内存——Firecracker 上游并不原生提供 `virtio-pmem`）；
    3. **长会话规格弹性伸缩与无感迁移**：用户一个云端开发机沙箱可能上午只跑轻量脚本、下午突然要编译大型 C++/Rust 仓库，需要 **CPU/内存热插拔** 或宿主机维护时的 **Live Migration 热迁移**；
    4. **重型特化负载**：需要 **VFIO GPU 直通**、**机密计算（TDX / SEV-SNP）** 或运行 **Windows** 工作区。

- **场景 C：超大规模平台的“第三条路”——基于 `rust-vmm` 组装定向定制 VMM。**
  - 当集群规模冲上数万并发后，头部团队往往会发现自己既想要 Firecracker 的 `<5 MB` 底噪、极致安全面和毫秒快照，又偏偏眼馋 CH 里的某 1～2 项杀手级特性（比如 `virtio-pmem` DAX 共享页、内嵌式 `inline-virtio-fs`，或者更深的跨机 UFFD 流式拉页与脏页追踪）。这也是为什么腾讯云（CubeHypervisor）、阿里/蚂蚁（Dragonball）等大厂最终没有把上游二进制当黑盒用，而是直接站在 `rust-vmm` 公共积木上自己拼装。

**一句话落地决策**：**0 → 1 团队千万别上来就自研 VMM**——面向标准多租户 Agent 执行与 RL 采样，直接上 **Firecracker** 最稳、最快、生态最熟；面向重度 K8s 容器融合、持久化云工作区或需要 DAX/热插拔/GPU 直通，选 **Cloud Hypervisor（或 Kata + CH）**；只有到了需要压榨单机数倍成本护城河的万级并发阶段，才值得基于 `rust-vmm` 做定向裁剪或深度魔改。

### 4. 除了它俩，还有哪些代表性的 Rust VMM 分支？

围绕 `rust-vmm` 与 Rust 轻量虚拟化生态，还有几个定位各不相同的知名分支，刚好补齐了 Firecracker 和 Cloud Hypervisor 覆盖不到的空白：

- **`crosvm`（Google，源头鼻祖）**：Firecracker 的老祖宗，但它自身一直独立演进，至今仍是 ChromeOS 与 Android 虚拟化框架（AVF）的主力。与 Firecracker 正好相反，它专精**端侧多外设隔离**，支持 `virtio-gpu` 3D 加速、音频、摄像头、USB、Wayland 窗口直通，并采用多进程架构把每个设备拆进独立低权进程。
- **`Dragonball`（阿里/蚂蚁，RunD / Kata `runtime-rs` 核心）**：基于 `rust-vmm` 构建，专攻**极高密度安全容器**。传统 Kata 每起一个沙箱要串联 `containerd-shim` + `virtiofsd` + `VMM` 三个独立进程（底噪高达 70–160 MB）；Dragonball 直接作为库与 `inline-virtio-fs` **三合一内嵌进同一个 Rust 进程空间**，消灭跨进程 IPC，把单实例结构内存开销压到 **~13.7–20 MB**。
- **`libkrun`（Red Hat 主导，Microsandbox / BoxLite 底座）**：同样基于 `rust-vmm`，但产品形态不是独立进程，而是一个**免 Root、原生跨平台的嵌入式动态库**（`.so`/`.dylib`），抹平了 Linux KVM 与 macOS Apple Silicon `Hypervisor.framework` 的差异，让开发者在自己的 MacBook 上无需 `sudo` 就能百毫秒拉起硬件级微虚机。
- **`StratoVirt`（华为 openEuler）**：纯 Rust 编写，特色是用一套统一底座通过切换主板模式**同时兼顾轻量化 MicroVM（对标 Firecracker）和标准通用 VM（支持 PCIe、UEFI、热插拔）**。
- **`CubeHypervisor`（腾讯云 CubeSandbox）**：基于 `rust-vmm` 自主构建（不直接套壳 Firecracker 黑盒二进制），把冷启压进 `<60 ms`、底噪 `<5 MB`，方便与自研存储克隆（Reflink）、eBPF 微隔离和零凭据网关深度整合。

*(顺带厘清一个常见误区：**Kata Containers** 本身并不是 VMM，而是“把微型虚拟机包装成标准 Kubernetes / containerd 容器接口的适配层”——它让上层沿用容器编排方式，底下则按配置去拉起 QEMU、Cloud Hypervisor、Firecracker 或内嵌的 Dragonball。)*

### 5. 收敛与分化：各分支究竟在往哪个方向演进？

把上面整个 Rust VMM 家族摊在一张地图上看，你会发现大家绝不是在重复造轮子，而是沿着**四条非常清晰的工程坐标**各自迭代：

| 演进方向 | 代表分支 | 核心优化抓手 | 试图击穿的痛点 |
| --- | --- | --- | --- |
| **极简安全与云端闭环** | Firecracker、CubeHypervisor | 静态极简设备、`<5 MB` 底噪、UFFD 快照、与 Reflink/eBPF 深度耦合 | 高并发多租户的最小攻击面、毫秒级恢复与一体化安全闭环 |
| **消灭架构税与 K8s 密度** | Dragonball（RunD / `runtime-rs`） | VMM 库化 + `inline-virtio-fs`，把三进程拍平成单进程 | 传统安全容器跨进程 IPC 损耗与 70–160 MB 内存底噪 |
| **现代云原生全能力** | Cloud Hypervisor、StratoVirt | `virtio-pmem` DAX、热插拔、热迁移、VFIO、机密计算、双主板模式 | 长周期工作区的弹性扩缩、共享只读页、硬件直通与统一底座维护 |
| **端侧下沉与跨平台嵌入** | `libkrun`、`crosvm` | 免 Root 嵌入式库、抹平 KVM/Apple Silicon、多进程端侧 GPU/音视频外设 | 本地 Agent 摆脱 `bwrap` 共享内核风险，把硬件隔离带到个人电脑与端侧 |

更值得关注的是，在这些各自发力的分支背后，藏着一条**贯穿全行业的共同演进暗线**：过去几年，MicroVM 的军备竞赛几乎都卷在<strong>“怎么把冷启动再压快 20 毫秒”</strong>；而进入 AI Agent 时代，冷启动早已不是唯一瓶颈，几乎所有主流分支的下一轮迭代重心，都在向<strong>“把有状态沙箱的内存与 I/O 做薄”</strong>转移——包括跨物理机 UFFD 流式拉页、更细粒度的脏页增量追踪、打破宿主机与虚拟机内存语义鸿沟的协同回收，以及与 `virtio-pmem`、`ublk`、EROFS 等 Linux 内核新原语的深度咬合。

## 五、一屏总结：不同场景该怎么选运行时？

| 运行时类别 | 代表实现 | 隔离边界 | 启动延迟 | 额外开销 | 完整 Linux 兼容 | 最适合的 AI 场景 |
| --- | --- | --- | --- | --- | --- | --- |
| **进程沙箱** | `bwrap` / Seatbelt | 共享内核 + 进程视图/MAC | 毫秒级 | 极低（零镜像） | 复用本机环境 | 本地 Coding CLI 防误删与防盗本机凭证 |
| **语言沙箱** | Wasm / V8 Isolates | 线性内存虚拟机 + 能力授权 | 微秒级 | 几 MB | ❌ 不支持 Bash/编译 | 边缘轻量脚本、无状态插件与胶水函数 |
| **标准容器** | `runc` / containerd | 共享宿主机内核 | 百毫秒级 | 极低，近原生 | ✅ 极高 | 内部可信任务、强加固的 SWE 评测容器 |
| **用户态内核** | Google gVisor | Go 内核替身拦截 syscall | 百毫秒级 | 较低（小文件偏慢） | ⚠️ 较高（少数受限） | K8s 多租户隔离、无嵌套虚拟化云主机、GPU 快照 |
| **微型虚拟机** | Firecracker / CH / Kata | CPU 硬件虚拟化 + 独立内核 | 百 ms 冷启 / ms 快照 | 低（VMM `<5 MB` 起） | ✅ 极高 | 云端不可信 Agent、多租户云电脑、RL 探索 |
| **全功能 VM** | QEMU / KVM | 硬件虚拟化 + 全硬件模拟 | 数秒级 | 高（上百 MB） | ✅ 全系统兼容 | Windows、完整图形桌面、Android 模拟器 |

选运行时从来不是“越重越安全越好”，而是**拿刚好够用的隔离边界，换取最高的并发密度和最顺手的生态**。

## 结语：运行时之争的终局，与被低估的三个判断

如果把视野从单个工具的参数表里拔出来，站在整个 AI 基础设施演进的周期里回头看今天热闹的运行时混战，有三件事比“Firecracker 和 Cloud Hypervisor 谁跑分更快”更值得 Infra 团队想透：

**第一，“单一运行时一统天下”是伪命题，未来的终局是“统一协议 + 异构分级路由”。** 过去云原生时代，Docker 与 `runc` 几乎统一了所有线上微服务底座；但在 AI Agent 时代，任务谱系的跨度被拉开了整整六个数量级——一端是微秒级的轻量胶水函数与本地毫秒级 `bwrap`，中间是高密度自主编程与大规模 RL 探索，另一端是几十 GB 显存的 GPU 推理以及完整的 Windows / Android 桌面。**没有任何一种单一运行时，能同时吃下这六个数量级的跨度。** 真正会收敛的并不是底层 VMM，而是上层统一的沙箱生命周期与执行协议（类似当年 OCI 把容器编排与底层运行时解耦）；而底层的正确姿势，是像 DeepSeek DSec 那样把“选哪一种运行时”从静态技术选型题，变成控制面按任务风险、镜像形态与成本预算自动调度的动态路由题。

**第二，MicroVM 正在告别“黑盒调用期”，走向与存储、网络深度咬合的“白盒库化”。** 过去五年，大多数团队习惯把 QEMU 或 Firecracker 当作现成的黑盒二进制，通过配置文件和 REST API 去拉起它。但进入 AI Agent 沙箱深水区后，真正决定体验与成本的胜负手——跨物理机 UFFD 流式快照、亚毫秒脏页增量追踪、内嵌式文件系统、`virtio-pmem` DAX 只读页共享、eBPF 零凭据拦截——**全都卡在 VMM 与宿主机内核、存储、网络的接缝处**。无论是 Dragonball 把 VMM 做成 Rust 库与 `inline-virtio-fs` 拍平进单进程，还是 CubeHypervisor 基于 `rust-vmm` 深度耦合 Reflink 与 eBPF，背后都是同一个趋势：未来的沙箱运行时不再是孤立的“虚拟化进程”，而是直接融进平台底座的可组合内核积木。

**第三，硬件级隔离正在发生“双向延伸”——一端下沉到个人电脑，另一端抬升到机密计算与 GPU。** 过去我们默认硬件虚拟化只属于云端裸金属机房。但今天两端都在松动：向下看，随着本地自主 Agent 接管的目录与系统权限越来越重，`bwrap` / Seatbelt 共享宿主机内核的妥协迟早撞墙，以 `libkrun` 与 macOS 原生虚拟化框架为代表的免 Root 嵌入式微虚机，正在把硬件级边界直接塞进开发者的笔记本；向上看，当云端 Agent 开始深度读写企业核心代码库、触碰生产密钥并驱动昂贵的多模态推理时，沙箱隔离的命题也正在从单一的<strong>“防租户逃逸（保护平台）”</strong>，升级为<strong>“机密计算（TDX / SEV-SNP）+ GPU 显存隔离与快照（双向防窥与异构算力切分）”</strong>。

归根结底，选对运行时只是拿到了 AI Agent 沙箱安全隔离的“入场券”。一旦你把边界钉死在 MicroVM 或用户态内核上，真正拉开十倍成本与延迟代差的战场，立刻会从“怎么隔开它”转向<strong>“怎么把 10 GB 的大镜像瞬间喂进去，又怎么让成百上千个发呆的沙箱共享同一份物理内存”</strong>——这正是接下来两篇 **《5–15 GB 大镜像如何做到按需秒开》** 与 **《内存快照、瞬时分叉与高密度超卖》** 要潜入的 Linux 内核深水区。
