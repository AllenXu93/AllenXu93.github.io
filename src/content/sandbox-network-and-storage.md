# 揭秘 AI Agent 沙箱网络与存储接入：从 1:1 云资源绑定到节点级池化复用

*沙箱技术解析系列 · 第五篇*

![AI Agent 沙箱网络与存储接入封面](./images/sandbox-network-and-storage-cover.png)

> 第三篇讲完大镜像的按需加载，第四篇拆完完整快照与内存回收。沙箱跑起来之后，紧接着要解决两个接入问题：**网络怎么连通，持久化工作区和海量数据集怎么挂进去？**
>
> 在传统云原生里，这两件事基本是固定套路：给每个 Pod 分一个 VPC IP（CNI），再用 K8s PVC 走 CSI 挂一块云盘。但放到 AI Agent 沙箱上，这套「1:1 绑定云资源」的做法在很多环节走不通。这一篇先看一台沙箱宿主机的整体连接结构，再拆开看网络平面和存储平面的主流做法，最后结合不同平台规模聊聊选型搭配。

## 一、全局视角：为什么放弃“一实例一 IP + 一卷云盘 PVC”，转向节点级池化？

传统微服务实例通常运行几天甚至几个月，集群规模在几千个 Pod 左右，所以每个 Pod 独占一个 VPC 私有 IP、通过 Kubernetes **PV/PVC + CSI（Container Storage Interface）** 挂载一块独立云盘，延迟和配额都吃得消。

但到了单机塞进几百上千台短生命周期沙箱的 AI 场景，这套 1:1 绑定会遇到三个现实问题：

1. **分不起独立 VPC IP**：公有云单台宿主机可绑定的 ENI 与辅助私有 IP 通常只有几十到一两百个，且调用云 API 分配耗时百毫秒到数秒；更常见的情况是，从同一份模板快照克隆出的 50 台沙箱，醒来那一刻 Guest 内部写的还是**完全相同的静态 IP**；
2. **扛不住“一沙箱一 K8s 云盘 PVC”**：传统云盘走完 K8s PVC 声明、`ControllerPublish`（Attach 云盘）到 `NodeStage/NodePublish` 挂载通常要 **3–15 秒**，且单台云主机有 **16～40 块**云盘上限；百万级休眠工作区如果每个都建 PVC，高频休眠唤醒会直接给 `etcd` 与云存储管控面带来很大压力；
3. **MicroVM 多了一层跨内核边界**：即便存储挂到了宿主机上，有独立内核的 MicroVM 仍需通过 `virtio-fs` 或 `virtio-blk` 跨进 Guest，而控制面也需要一条不依赖公网 IP 的稳定通道。

因此，AI 沙箱在网络和存储上走了**同一个思路**：不再让每个沙箱去 1:1 绑定云网络 IP 和云盘 PVC，而是把重资源一次性收敛到**宿主机节点级池化**，再在沙箱边界上做毫秒级轻量化复用。单台沙箱宿主机的连接结构大致如下：

![单台 AI 沙箱宿主机的连接全景：节点级池化 + 边界轻量化复用](./images/sandbox-node-connectivity-overview.png)

从图里可以看到，单台宿主机托管了几百个仅持有局部私有 IP 的沙箱：左侧负责网络接入（控制、出网、预览），右侧负责存储接入（可写工作区、只读数据集），底层由虚拟化异步 I/O 机制（`ioeventfd` / `irqfd`）承接读写。下面先看左侧网络，再看右侧存储。

## 二、网络平面：控、出、进三条线与三条出网路线

### 1. 沙箱网络的三条线：控制、出网与预览

如果把命令执行、公网拉包和页面预览混在一条虚拟网卡里，上线后很容易互相影响。常见的做法是把沙箱网络拆成三条线：

- **控制线（宿主机 ↔ 沙箱）**：容器可以直接 `nsenter` 切进去，但有独立内核的 MicroVM 需要专门的控制通道下发 `exec`、传文件和推流式 PTY 终端。Firecracker、Cloud Hypervisor 等普遍采用 **`AF_VSOCK`（VirtIO Socket）**——它不经过 Guest 的 IP 协议栈，靠 `CID + 端口` 直接在宿主机和虚拟机间通信，哪怕沙箱断网、没有网卡或内部 `iptables` 被脚本改坏，宿主机依然能控制它。
- **预览入口线（公网浏览器 → 沙箱）**：Coding Agent 在沙箱里起了 `localhost:3000` 服务供用户预览，但沙箱没有公网 IP。主流做法是**边缘七层反向代理 + 节点隧道**：用户访问 `https://3000-sbx123.example.com` → 网关查路由定位宿主机 → 经内部隧道转进沙箱端口（如 Substrate 的 `atenet-router` + `atunnel` mTLS 隧道，以及 E2B / Fly.io 提供的 Preview URL）。
- **出网线（沙箱 → 公网 / API）**：各家架构差异最大的部分，是几百台没有独立 VPC IP 的沙箱怎么稳定、低开销地汇聚出网。

![沙箱网络“一控一进”：VSOCK 零 IP 控制通道 + Preview 端口反向预览](./images/sandbox-vsock-and-preview.png)

### 2. 无独立 VPC IP 如何稳定出网？三条演进路线

沙箱内部只拿到单机局部私有 IP（甚至同快照克隆出的相同地址 `169.254.0.21`），把这些流量送出外网，按规模大致有三条路线：

![沙箱不分配独立 VPC / 公网 IP，如何稳定出网？三种主流路径](./images/sandbox-no-ip-egress.png)

1. **单机 L3 复用（NetNS 1:1 映射 + 宿主机 SNAT）**：每台沙箱的 `TAP` 放进各自独立的宿主机 **NetNS**，先在 NetNS 出口做一层 1:1 无状态地址改写（把同快照醒来的相同 `169.254.0.21` 映成宿主机唯一的 `10.200.0.10` / `.11`），再由宿主机出口网卡做 SNAT 换上宿主 VPC IP 出公网。这套方案最通用，但高频启停时宿主机 `iptables` 容易锁表，也要留意 `conntrack` 与源端口耗尽。
2. **透明隧道代理与用户态协议栈（云端 Substrate / 端侧 `smoltcp`）**：跳过宿主机 L3 SNAT，直接由代理把连接送出去。
   - **云端代表（Substrate）**：每个沙箱只配私有 `netns` + `veth`，内部代码照常发普通 TCP/HTTP 请求；该 `netns` 内几条静态 **`nftables`** 规则把出站 TCP 透明重定向给宿主机内嵌的 **`atunnel`**，由 `atunnel` 挂上该沙箱专属的短期 SPIFFE X.509 证书，打包成 **mTLS + HTTP `CONNECT` 隧道**送往集群出口网关 **`atenet-egress`** 统一出网。顺带一提，它基本绕开了 `iptables` 的高频锁表问题，原因有两点：规则只写在每个沙箱自己独立的 `netns` 里（现代内核是 per-netns 锁，沙箱间互不抢表）且规则静态不变，动态策略全在用户态 `atenet-egress` 里热更——同时也把“出网”和“加密身份传递”合成了一步。
   - **端侧代表（Microsandbox）**：在开发者本机没有 root 权限建网桥和 `TAP`，直接用 Pure Rust 用户态协议栈 **`smoltcp`** 拆包后走宿主机普通 Socket 对外建连，无需特权网络配置。
3. **宿主机共享面下沉内核 eBPF（如腾讯云 `CubeVS`）**：当单机塞进千级沙箱、每秒高频启停且要在宿主机共享数据面做东西向微隔离时，连宿主机级 `nftables` 都会有事务与 RCU 等待开销；直接把转发下沉到内核 **XDP / TC 层 eBPF**，靠无锁 BPF Map 做 `O(1)` 哈希转发、丢弃同机东西向互访，并定向导流至集群出口网关，在高密云端平台上用得越来越多。

*(注：高并发网络收发包与磁盘读写之所以不会把 MicroVM 的虚拟 CPU 卡死，底层靠的是生产 VMM 标配的 **`ioeventfd` + `irqfd` + `epoll`/`io_uring` 异步 I/O 解耦**——Guest 敲门通知被留在 KVM 内核态直接唤醒独立 I/O 线程，vCPU 立刻继续跑，读写完再经 `irqfd` 注入虚拟中断，减少用户态切换等待。)*

![高并发沙箱的 I/O 与网络底座：KVM 异步解耦 + eBPF 微隔离](./images/ebpf-microseg-vs-iptables.png)

## 三、存储平面：绕开 K8s 云盘 PVC 后，节点池如何与 CSI 生态共存？

第三篇聊过只读系统镜像怎么按需秒开，而沙箱跑起来后接入**用户可写工作区**和**海量只读数据集**，第一步需要把 **「K8s 一 Pod 一云盘 PVC 循环」** 和 **「CSI 插件协议 / 驱动生态」** 区分开：

![为什么“一沙箱一 K8s 云盘 PVC”扛不住？节点级池化复用与直调/类 CSI 插件](./images/sandbox-csi-vs-storage-attach.png)

AI 沙箱扛不住的，是走 K8s PVC 声明式循环给每个沙箱 Attach 一块独立云盘；但 **CSI 的 Controller/Node 插件分层思想和现有存储驱动生态依然有用**。所以业界并不是直接抛弃 CSI，而是用两种方式把它融入节点级复用：

- **直调 CSI gRPC，甩掉 K8s PV/PVC（Substrate 路线）**：Substrate 支持通过 `CSIDriverConfig` 对接标准 CSI 驱动，但**不为每个沙箱建 K8s PVC**——由沙箱控制面 `ateapi` 绕开 `etcd` 和 K8s PV Controller 直接经网络 gRPC 调用 CSI Controller，再由节点代理 `atelet` 在预热好的 Worker 池里按需挂载；
- **类 CSI 插件框架 + 节点级引用计数复用（CubeSandbox 路线）**：CubeSandbox 借鉴 CSI 的双角色模型（Controller 管 `Create/Destroy/Presign`、Node 管 `Attach/Detach`），面向 **S3 / JuiceFS / NFS / COS** 等共享后端自建解耦式 Volume 插件。核心在于节点侧 **RefCount 引用计数**：同一卷在本机首次挂载（`refCount == 0`）才执行后端 mount 产出共享 `hostPath`；同机后续沙箱（`refCount > 0`）直接复用既有 `hostPath`，只做一次轻量的 per-sandbox `bind mount`（按需加只读标志），再通过 `virtio-fs` 甚至运行中 **`HotplugVirtioFs` 热插**透传进 MicroVM。

![绕开 K8s PVC 后如何复用 CSI 生态？Substrate vs CubeSandbox 两种架构](./images/sandbox-csi-substrate-vs-cube.png)

无论是宿主机开机预挂载的本地 NVMe / 共享存储池，还是上述直调/类 CSI 插件产出的宿主机路径，挂进沙箱的数据面形态主要有三种：

### 1. 文件目录透传（`bind mount` / `virtio-fs`）

容器直接 `bind mount`，MicroVM（Cloud Hypervisor / Kata）通过 **`virtio-fs`** 跨内核透传。

实际使用中，多台无关沙箱一般不能直接以可写（RW）模式挂载同一个宿主机目录——不仅应用层会互相覆写把代码仓改乱，在 `virtio-fs` 下每台 VM 还有独立的 Guest 页缓存，开了缓存会互相读到旧数据、关了缓存性能又会大幅下降。因此生产中通常只采用三种用法：**① 纯只读共享（RO）**（挂公共数据集/依赖库，复用宿主页缓存）；**② 共享只读底座 + 私有可写层**（宿主机用 `OverlayFS` 把公共代码仓设为 `lowerdir`，每沙箱配独立 `upperdir` 拼出 `merged-N/` 再透传）；**③ 共享存储池，一沙箱一独立子目录**（`/mnt/pool/sbx-A` 与 `sbx-B` 各自独占）。

性能取舍上，传统每台 VM 伴随一个独立 `virtiofsd` 进程（常驻 20–50 MB 内存且占 `/dev/shm`），高密平台（如 RunD）会将其内嵌进 VMM 做成 **`inline-virtio-fs`** 来压低内存开销。

![多沙箱挂载宿主机目录（bind mount / virtio-fs）：误区 vs 三种安全用法](./images/sandbox-virtiofs-sharing-modes.png)

### 2. 独立稀疏块卷（`virtio-blk` / `FICLONE` / `ublk`）

Firecracker 不支持 `virtio-fs`，长会话工作机也更需要明确的容量隔离：直接从宿主机本地 NVMe 池切出一块独立稀疏虚拟盘，走 `virtio-blk` 挂成 `/workspace`。比如 **Fly.io Sprites** 给每个工作机配了 **100 GB 稀疏 NVMe** 持久块盘（~300 ms 拍检查点）；**CubeSandbox** 靠宿主机 XFS `FICLONE` 亚毫秒切出写时复制盘；**AgentENV** 用 `OverlayBD + ublk` 让块盘对接远端 S3。这种方式没有 `virtiofsd` 进程开销，容量上限直接由虚拟盘大小决定。

### 3. 跨机工作区漫游与海量只读数据集（3FS 只读 / `fscheckpoint`）

长会话休眠后漂移到新物理机时，直接挂本地 `OverlayFS` 的方案（如 **Substrate**）必须把 `upperdir` 打成 `.tar` 上传、恢复时后台 `untar`，工作区一大就会出现明显的打包解压耗时；进阶做法要么走 **OverlayBD 稀疏块增量**推对象存储，要么像 **Modal（gVisor）** 那样用 `runsc fscheckpoint` 把工作区增量解耦成独立快照卷跨任务复用。

面对几十 TB 公共代码仓与评测集，**DeepSeek DSec** 直接将只读数据集和可组合 `EROFS` 放在自研 RDMA 分布式存储 **3FS** 上，配合 3FS `vnext` 的编译期物理只读客户端 **`hf3fs_fuse_ro`**（编译期裁掉写删路径），兼顾高带宽与防误删。

另外，只要多沙箱共享同一台宿主机盘，通常还要配两项资源限制：**容量硬配额**（块盘自带容量上限；文件透传需在宿主机开启 XFS/ext4 Project Quota，写满即返回 `ENOSPC`）与 **I/O 速率隔离**（cgroup v2 `io.max` 或 Firecracker 内置令牌桶限速）。

## 四、不同规模的沙箱平台，网络和存储怎么搭配？

结合前面拆解的网络和存储机制，不同规模与形态的沙箱平台通常有四类常见的组合方式：

| 平台阶段与形态 | 网络接入搭配 | 存储接入搭配 | 代表参考 | 选型侧重点 |
| --- | --- | --- | --- | --- |
| **1. 本地端侧开发**<br>（个人电脑跑 Coding Agent） | **`smoltcp` 用户态协议栈**（免 root 建网桥）+ 本地控制通道 | 本地目录受控透传（配目录白名单）+ APFS/OverlayFS CoW | Microsandbox、BoxLite | 开发者电脑无 root 权限，零特权开箱体验优先于极限吞吐 |
| **2. 中小规模自建**<br>（几十～几百并发、快速上线） | **`VSOCK` 控制** + **NetNS 1:1 + 宿主机 SNAT** | 宿主机本地 NVMe 池切分（XFS `FICLONE` 块盘或独立子目录 + **Project Quota**） | 原生 Firecracker、早期自建平台、OpenSandbox | 链路简单、无需自研内核数据面，盯住单机配额和 `conntrack` 即可跑稳 |
| **3. 云端长会话产品**<br>（多租户 Coding、公网预览、跨机唤醒） | 边缘 **Preview 端口代理** + 透明隧道出网（**Substrate `atunnel`**）或 **eBPF（`CubeVS`）** | 稀疏持久块盘（**Fly 100 GB NVMe** / **E2B**）、直调/类 CSI 节点复用（**Substrate** / **CubeSandbox**）或工作区快照（**Modal `fscheckpoint`**） | E2B、Fly.io、Substrate、CubeSandbox | 兼顾公网预览体验、出口可识别沙箱身份，以及长会话跨机与企业存储生态接入 |
| **4. 超大规模 RL 与评测集群**<br>（数万并发、海量只读评测集） | 沙箱网与训练网断联 + **eBPF 无锁微隔离** + `VSOCK` | 高性能共享分布式存储直连（**3FS + `hf3fs_fuse_ro` 物理只读**）+ 块增量层（**OverlayBD + ublk**） | DeepSeek DSec、Moonshot AgentENV | 减少高频启停锁表与大镜像搬运开销，支持跨物理机快照可见与防误删 |

## 结语

回顾网络和存储两条主线，沙箱接入层的演进并不是要推翻云原生另起炉灶，而是**在最大程度兼容 Kubernetes 与云原生现有协议和生态（比如标准 CSI 驱动、容器网络与共享存储后端）的前提下，针对短生命周期、单机高并发的特点，把原本 1:1 绑定在单个实例上的重资源下沉到宿主机节点级管理，在沙箱边界上改成轻量复用和按需切分**。

无论是网络侧复用宿主机 VPC 出口的 `NetNS + SNAT`、Substrate 的透明隧道代理与 `CubeVS` 内核 eBPF，还是存储侧直调 CSI gRPC、CubeSandbox 的类 CSI 引用计数复用，以及 `virtio-fs`、`virtio-blk` 稀疏盘与 3FS 只读直连，本质上都是在兼容性、接入延迟、并发密度和运维复杂度之间做取舍。对多数团队来说，没必要第一天就去重写网络协议栈或自建分布式存储——先借力现有 K8s 与存储生态，按当前阶段选够用的轻量复用组合把链路跑稳，等并发规模或跨机迁移真正出现瓶颈，再逐步替换对应模块，通常更划算。

网络和存储接通之后，紧接着就要面对安全边界的问题——沙箱里运行的是随时可能被提示词诱导、甚至在训练里主动钻空子的自主 Agent，如何把凭据移出沙箱、管住出网行为并防范作弊，下一篇再专门展开。
