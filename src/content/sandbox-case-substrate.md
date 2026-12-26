# Agent Substrate 架构解析：把算力池还给 K8s，用对象存储承接百万级休眠会话

*沙箱技术解析系列 · 实战篇（二）*

![Agent Substrate 架构封面](./images/sandbox-case-substrate-cover.png)

> 上一篇拆解的腾讯云 CubeSandbox，走的是从 VMM、块存储到内核态 eBPF 虚拟交换机全部垂直整合的路线。这一篇来看另一条相反的路径——开源项目 **Agent Substrate**（`agent-substrate/substrate`，本文对照 2026 年 12 月 `main` 分支源码与架构文档核验）。
>
> Substrate 没有自造 Hypervisor，没有重写内核网络栈，也没有自研块存储引擎。它的设计起点很明确：AI Agent 会话大部分时间都在等待模型推理或人工输入，真正消耗算力的窗口很短，但等待周期没有上限。围绕这个特征，Substrate 借力 Kubernetes 管理通用 Worker 算力池，借助对象存储（S3/GCS）保存休眠状态，把“长周期有状态会话（Actor）”与“底层计算 Pod（Worker）”拆开，以池化复用换取更高的资源密度。

## 一、整体架构：用 K8s 养通用 Worker 池，用 PostgreSQL 管千万级 Actor

在 Substrate 的抽象里，最核心的拆分是把**算力容器**和**业务会话**解耦：
- **Worker**：运行在 Kubernetes 里的常规长周期 Pod，提前启动并处于待命状态，里面跑一个轻量的 `ateworker` 接收任务；
- **Actor**：承载用户 Agent 的有状态逻辑实例。Actor 创建出来时默认处于休眠态（`SUSPENDED`），有流量进来时才被装进一台空闲 Worker 唤醒运行，忙完再拍快照挂起，把 Worker 槽位归还给池子。

为了避免把大量休眠会话写进 `etcd`，Substrate 把资源拆成两层，分别放到更合适的存储和编排体系里：

![Substrate 双层控制架构与 Actor 到 WorkerPool 的池化复用全景](./images/substrate-arch-overview.png)

- **低频基础设施层（留给 Kubernetes CRD）**：
  - **`WorkerPool`**：声明一组预热待命的 Worker 池，由 `atecontroller` 协调为标准 K8s Deployment、NetworkPolicy 与 Pod，天然复用 K8s 的节点亲和、污点容忍、优先级和自动扩缩容。
  - **`SandboxConfig`**：集群级运行时配置。很有意思的一点是，Substrate **不把沙箱运行时二进制（`runsc`、Cloud Hypervisor、内核等）打死在 Worker 镜像里**，而是由节点侧 `atelet` 根据 `SandboxConfig` 拉取到本机内容寻址缓存中，再以硬链接挂载给每个 Actor。这样集群升级新运行时版本时，旧快照依然能找到原版本运行时做可复现恢复。
- **高频会话状态层（放进 PostgreSQL + `ate-api-server`）**：
  - `ActorTemplate`、`Actor`、`Worker` 和 `ActorAssignment` 全部存在低延迟的关系型数据库 **PostgreSQL** 中，绕开了 `kube-apiserver` 的异步调谐与 `etcd` 容量瓶颈；
  - `ate-api-server`（`ateapi`）负责高并发 gRPC 编排、调度和工作流状态机，并内嵌 **OpenFGA** 按租户空间（`Atespace`）做细粒度权限控制。
- **节点执行与存储隔离层（`atelet` + `ateworker` + `objectstore-plugin`）**：
  - 每台宿主机以 DaemonSet 运行节点代理 `atelet`，每个 Worker Pod 内跑对应运行时的 `ateworker`；
  - 对象存储读写被专门剥离进独立的 **`objectstore-plugin` Sidecar**（通过 Pod 内 Unix Socket 提供 gRPC 接口，内置支持 GCS 与 S3）。`atelet` 主进程和沙箱本身都不直接接触对象存储凭据；在 GCS 后端上，甚至已经做到了按单个 Actor 交换受限令牌，沙箱完全摸不到其他租户的快照。

此外，Substrate 生产部署还支持通过污点和标签把系统基础设施组件（`ateapi`、`atenet-router`、`atenet-egress`）和 PostgreSQL 隔离在专用节点池上，避免 Worker 侧突发负载抢占控制面资源。

---

## 二、双轨运行时与快照机制：gVisor 与 MicroVM 的统一抽象

和绑定单一虚拟化底座的沙箱不同，Substrate 用同一套生命周期与 API 同时支持两类运行时（`SandboxClass`），按 `WorkerPool` 划分：
- **`gvisor`（默认，`ateworker-gvisor`）**：基于用户态内核 `runsc`，不需要 `/dev/kvm`，普通 Linux 节点即可运行，适合无裸金属或无嵌套虚拟化的标准云集群；
- **`microvm`（`ateworker-microvm`）**：基于 Kata Containers + **Cloud Hypervisor**，提供独立 Guest 内核硬件隔离，需要节点暴露 `/dev/kvm` 设备。

### 1. 三级累积快照保真度与跨版本降级

Substrate 把一个 Actor 的持久化状态分为三级累积保真度（由模板的 `preferredFidelity` 控制）：
1. **`VOLUMES`**：只保留挂载进容器的 `DurableDir` 持久卷数据；
2. **`ROOTFS`**：在 `VOLUMES` 基础上，叠加每个容器启动以来写入根文件系统的可写层；
3. **`MEMORY`（默认）**：在 `ROOTFS` 基础上，再叠加运行中进程树与内存状态。

两类运行时保存文件状态的方式不同：`gvisor` 的文件系统位于 Sentry 内部，直接调用 `runsc fscheckpoint` 导出独立的文件系统检查点包；`microvm` 在宿主机把只读 OCI 镜像层和每 Actor 私有可写上层拼成 OverlayFS，通过单一 `virtio-fs` 共享挂进虚拟机（写盘走可回收的宿主机 Page Cache，且挂多个卷不多占虚拟设备），拍快照时再把每个容器的可写上层和持久卷分别打包成 **tar 文件**。

这套分层在集群升级时很实用：`MEMORY` 内存快照严格绑定捕获它的 `sandboxRuntime` 版本，而 `ROOTFS` 文件包不依赖内核和 VMM 版本。升级期间如果找不到提供旧运行时的空闲 Worker，调度器不会直接报错，而是自动降级到 `ROOTFS` 保真度，用新版本运行时冷启容器，保留用户磁盘数据。

![Substrate 三级快照保真度与 MicroVM 内存恢复控制](./images/substrate-runtime-ch-copy.png)

### 2. MicroVM 内存恢复与 Pod 内存控制

在 MicroVM 路径的快照恢复上，Substrate 原本支持 Cloud Hypervisor 的 `OnDemand`（`userfaultfd`）按需缺页恢复。但在 Cloud Hypervisor 53.0 之后，其 UFFD 实现会在后台全量预取所有页面，且在预取结束前阻塞后续的 `vm.snapshot`，在并发节点上容易拖慢前台缺页并导致探活超时。

因此当前代码（`cmd/ateworker-microvm/internal/ch/prefault.go`）在启动前会先探测 VMM 版本号，若落在受影响版本区间，就退回到同步 `Copy` 模式读入内存镜像，同时留出版本上限以便上游修复后切回 `OnDemand`。

同步 `Copy` 会把快照同时读进宿主机 Page Cache 和 Guest 内存，为了防止 Worker Pod 触发内存超限，Substrate 在节点侧做了几项常规配套控制：恢复完成后异步清理本地暂存并驱逐快照的 Page Cache；用 `memborrow` 账本限制快照脏页借用 Pod 空闲内存的额度，超额时暂停接收新 Actor；开启 `virtio-balloon` Free Page Reporting 并配合内存水位监控。另外，虚拟机恢复后会经 `kata-agent` 注入 32 字节宿主机新鲜熵（`ReseedRandomDev`），避免从同一快照恢复的多个实例生成重复随机数。

---

## 三、存储与持久化：对象存储 Sleep/Wake 取舍，与绕开 PV/PVC 直连 CSI

CubeSandbox 选择自研 `Cubestor` 解决跨节点块级增量，而 Substrate 选择**直接以对象存储（S3/GCS）为权威持久层，靠节点本地缓存（`locality`）消化热唤醒**，同时在外部数据卷上走出了一条绕开 K8s PV/PVC 的直连 CSI 路线。

![Substrate 对象存储异步与同步休眠状态机及直连 CSI 路径](./images/substrate-sleep-csi.png)

### 1. 本地局部性 + 对象存储：同步与异步暂停的显式取舍

每次 Actor 休眠（`SuspendActor`），`atelet` 会先把快照写到宿主机本地，再传往对象存储。为了兼顾挂起速度和跨机持久化，Substrate 把选择权明确交给了业务方：

- **异步暂停（默认）**：本地检查点写完、`SuspendActor` 立刻返回，此时控制面把新快照记为 `PENDING`，由 `atelet` 按 `--snapshot-upload-delay` 在后台上传对象存储。为了防止“上传完之前节点突然挂掉导致整个 Actor 彻底丢状态”，**异步模式下控制面不会立刻删掉对象存储里上一份已完成的旧快照**，而是等新快照确认上传成功后再清理旧版。
- **同步暂停（`DURABILITY_MODE_SYNCHRONOUS`）**：`atelet` 先把快照完整传到对象存储，确认落稳后接口才返回，随后直接删掉旧远端快照。适合对状态零丢失有硬要求的场景。
- **热唤醒局部性（`locality`）**：休眠后的快照会在原宿主机本地保留一段时间（`--snapshot-detach-delay`）。如果 Actor 在这段窗口内再次被唤醒，且原节点还有余量，直接从本地文件恢复，省去一次对象存储拉取；超时或者原节点容量不足时，本地副本被回收，下次唤醒直接调度到集群里任意一台空闲节点从对象存储拉起，实现跨机漂移。

此外，Substrate 还提供了 **`RevertActor`** 原语：无论是运行中、崩溃态还是停留在本地未上传快照上的 Actor，都可以一键回滚到对象存储里最近一份已完成持久化的快照；对需要长期复用的状态，还可以打上不可变的 **Snapshot Tag**（创建独立副本归租户空间持有，脱离原 Actor 生命周期独立存活）。

### 2. 外部持久卷：为什么保留 CSI 协议，却绕开 K8s PV/PVC？

除了对象存储快照，有些 Agent 需要挂载大容量外部文件系统（如 NFS 或云盘）。如果直接走原生 Kubernetes 的 PV/PVC 声明式对账，面对高频休眠唤醒、频繁跨节点挂载解绑的场景，控制链路太慢且会在 `etcd` 里堆积海量卷对象。

Substrate 的做法是**只复用 CSI 标准驱动，跳过 K8s 的 PV/PVC 编排层**（目前处于 `ExternalVolumes` 预览特性门控下）：
- `CsiDriver`、`ExternalVolumeClass` 和每个 Actor 的 `ExternalVolume` 全部存在 Substrate 自己的 PostgreSQL 中；
- 控制面 `ateapi` 直接通过网络 gRPC（可选 SPIFFE mTLS）调用集群里的 CSI Controller 端点完成动态建卷和删卷；
- 节点侧 `atelet` 直接拨号宿主机标准的 kubelet CSI 插件 Socket（`/var/lib/kubelet/plugins/<driverName>/csi.sock`）完成挂卷，并按容器非 root 主组权限自动处理 `fsGroup` / `setgid` 映射。

这样既兼容了现有的 NFS、云盘等标准 CSI 驱动生态，又把卷的生命周期精准绑进了 Actor 的首次唤醒与销毁流程。

---

## 四、控制面、调度与请求停泊

在高超分的池化复用下，控制面经常遇到突发流量同时唤醒大量休眠 Actor、短时把 `WorkerPool` 占满的情况。Substrate 在入口网关和调度层分别做了对应设计。

![atenet-router 请求停泊、ateapi 两段筛选二选一调度与零信任隧道](./images/substrate-parking-zerotrust.png)

### 1. 请求停泊（Request Parking）：在网关层吸收瞬态池满

业务流量通过入口网关 **`atenet-router`**（Envoy + `ext_proc` 外部处理器）进入，请求头 `ate-target-actor` 指明目标 `<atespace>/<actor>`。如果目标 Actor 处于休眠态，Router 先调 `ateapi.ResumeActor` 唤醒它再转发。

高超分下，突发请求把 `WorkerPool` 抢空并收到 `ResourceExhausted` 往往只是几百毫秒的瞬态波动——很快就会有其他 Actor 挂起腾出槽位。如果网关直接返回 `503`，会把短暂抖动放大成调用方报错。

为此，`atenet-router` 实现了一套有界的**请求停泊（Request Parking）**机制：对 `ResourceExhausted`、并发冲突（`Aborted`）和控制面短暂不可用（`Unavailable`）这几类瞬态错误，请求先进入容量受控的等待队列（默认上限 1024 槽位、等待预算 5 秒），按带随机抖动的指数退避重试唤醒；而对 `NotFound`、`FailedPrecondition`（崩溃态）或鉴权失败则直接快速失败，不占等待槽位。

这套机制在并发和稳定性上有四个关键处理：
1. **热点 Actor Singleflight 合并**：同一个休眠 Actor 并发进来 N 个请求时，Router 按 Actor 合并飞行记录，只向控制面发 1 次 `ResumeActor` RPC，其余请求共享唤醒结果与剩余预算，避免热点请求放大控制面压力。
2. **不取消已提交的恢复任务**：5 秒预算只控制是否发起新一轮重试。如果最后一轮恢复请求已经在控制面执行，超时也不会中途取消，而是继续等待到 Envoy 超时前 1 秒，避免浪费进行中的恢复工作。
3. **2 倍熔断上限保护 Fast-Path**：每个停泊请求都会占住一条 Envoy `ext_proc` 连接。为了防止休眠排队耗尽连接后影响已经处于 `RUNNING` 状态的活跃 Actor，Router 默认将 Envoy `ext_proc` 熔断上限设为停车场容量的 2 倍，预留一半余量给 Fast-Path，且首次命中的热请求不进等待队列。
4. **滚动升级保留排空期**：Router Pod 收到 `SIGTERM` 升级时，通过优雅排空期（`--drain-timeout >= budget`）让已停泊请求走完预算并拿到明确响应后再退出。

### 2. `ateapi` 调度器与 PostgreSQL 事务绑定

进入 `ateapi` 后，调度器（`cmd/ateapi/internal/scheduling/scheduling.go`）采用**两段全量筛选 + 随机二选一（Power-of-Two-Choices）**：
1. **局部性优先筛选**：如果 Actor 在某台节点还保留着本地快照（`PreferredNode`），先筛选该节点上满足 `MEMORY` 恢复的 Worker；若命中则直接进入选点。
2. **全集群保真度回退**：若原节点没空位或无本地状态，再遍历全集群 Worker，按能支持的最高可用保真度过滤出合格候选集。
3. **随机二选一**：从合格候选中随机抽两台 Worker，比较两者的综合负载（取 Actor 槽位占用率与计算资源占用率中的较大值），选更轻的一台派发。

状态一致性上，Substrate 用 **PostgreSQL 行级租约**串行化同一个 Actor 的恢复与挂起工作流：拿到租约后重读最新状态，再在数据库事务里锁定目标 Worker 行（`SELECT ... FOR UPDATE`）完成配额扣减与绑定，同时在恢复路径核对 Worker 进程身份代次，避免并发唤醒把同一个 Actor 拉起在两台机器上。这套强事务设计保住了状态一致性，但在高并发场景下也埋下了明显的扩展瓶颈，下文复盘会具体拆开讲。

---

## 五、零信任网络与身份体系：隧道入网与三模式零凭据出网

相比 CubeSandbox 侧重内核 eBPF 虚拟交换机，Substrate 的网络和安全设计带有明显的云原生零信任特征，把身份、隧道、密钥库隔离和 OAuth 联邦连成了一套闭环。

- **全链路 SPIFFE 身份与 mTLS**：控制面与数据面组件间强制 mTLS；每个活跃 Actor 获颁 1 小时有效期的 SPIFFE X.509 身份证书，Actor 之间默认隔绝东西向直连，Worker Pod 也通过 K8s `NetworkPolicy` 限制，不能直接访问 `ateapi`、PostgreSQL 或 `kube-apiserver`。
- **mTLS 隧道入网（`atenet-router` → `atunnel`）**：Router 拿到分配结果后，经 8443 端口的 mTLS `CONNECT` 隧道连进目标 Worker Pod 内的 `atunnel`，再转入 Actor 的私有 `veth`。对于非 80 的任意端口服务，客户端可以通过 `HTTP CONNECT <actor-dns>:<port>` 接入 Router 专用监听口，解包后重新进入标准入网链路——这样即便 Actor 休眠后再唤醒或漂移到新 Worker，后续请求也能自动重路由（当前仅支持 HTTP/HTTPS，暂不支持原始 TCP）。
- **三种零凭据出网模式（`atenet-egress`）**：出站流量经 `atunnel` 统一汇入共享的 `atenet-egress` 网关（默认全拒、Fail-Closed、拦截非 TCP 流量并过滤 DNS）。除了常见的占位符替换，它支持三种递进方式：
  1. **静态密钥替换（网关与密钥库分离）**：对 `EgressPolicy` 里的 HTTPS 域名做 MITM 终结与重签，将占位符替换成真密钥；`atenet-egress` 本身没有读取密钥库的权限，必须按 `ate-secret://...` 向独立部署的 **`credential-provider`** 发起带 Actor 身份鉴权的拉取，避免网关节点直接持有整库密钥。
  2. **按需签发短时 Actor JWT**：对信任 Substrate 签发者的内部或上游服务，无需维护静态 API Key，由网关向 `ateapi` 申请绑定 Actor 身份、租户空间和目标 `aud` 的短时 JWT 注入请求头（网关按剩余 1/3 有效期复用并合并并发签发）。
  3. **OAuth 2.0 Token Exchange（RFC 8693）**：网关先拿到 Actor JWT，再去外部 STS（如 Google Cloud STS）换取标准 OAuth Access Token 注入上游，直接融入企业现有的云身份联邦体系。

---

## 六、架构复盘：Substrate 的设计亮点与不足

把 Substrate 拆完，再回头对照上一篇的 CubeSandbox，两者的取舍正好形成对照。从架构选型和借鉴的角度看，Substrate 的优势和短板同样清楚。

### 1. 设计优秀之处

- **K8s 边界划得克制、干净**：没有重造底层基础设施，继续用 Kubernetes 管理节点池、扩缩容、NetworkPolicy 和集群治理；只把 K8s 吃力的高频 Actor 状态和毫秒级调度抽到 PostgreSQL 与 `ateapi`。对已经重度运行在 GKE/EKS 等托管 K8s 上的团队，接入和运维成本比全栈自研方案低不少。
- **高超分长会话的流控与状态退避设计细致**：Request Parking（Singleflight 合并、不取消已提交恢复、2 倍熔断留出 Fast-Path 余量、升级排空）、`VOLUMES → ROOTFS → MEMORY` 三级保真度降级、以及同步/异步暂停的显式区分，针对的都是多租户长会话复用里的实际痛点。
- **零信任与身份体系完成度高**：SPIFFE mTLS、网关与密钥库分离的 `credential-provider`、Actor JWT + OAuth 2.0 Token Exchange，以及独立 `objectstore-plugin` Sidecar 隔绝对象存储凭据，整套威胁模型和边界定义很清晰。

### 2. 设计上的不足与短板

- **控制面重度耦合单点 PostgreSQL 强事务，吞吐与扩展天花板明显**：这是 Substrate 控制面最核心的硬伤。一次休眠唤醒要串行经历状态预检、抢占数据库租约行、在事务里用 `SELECT ... FOR UPDATE` 锁定目标 Worker 行扣减配额并写 outbox 事件、恢复完成后再更新状态与释放租约多次数据库往返；甚至对已经运行中的热 Actor，路由层也会高频回查控制面并触发数据库点查。更棘手的是，`ateapi` 的本地 Worker 缓存依赖 PostgreSQL 的 `LISTEN/NOTIFY` 同步，官方扩展指南明确指出这导致无法启用高效的事务级连接池复用（`transaction` 模式不支持 `LISTEN`）；再加上内嵌的 OpenFGA 鉴权与控制面共用同一个连接池，副本数和并发一上来，很快就会撞上数据库连接数、主库行锁竞争和十亿级单体表维护（`VACUUM`/索引）的天花板。
- **调度能力偏初级：全量线性扫描、缺在途修正、策略写死且不利于缩容**：对照源码看，Substrate 的调度器离生产级高并发调度还有明显距离：
  1. **表面“二选一”，实则每次全量拷贝加线性扫描**：`workercache` 目前没有任何按节点、按 Pool 或按标签的倒排索引，每次调度都会先在读锁下拷贝整份 Worker 列表并线性遍历（哪怕指定了本地快照偏好节点也要扫全列表），只是在筛完之后从合格集合里随机抽两台比大小；
  2. **缺少本地在途分配修正，并发全靠撞库锁退避**：多副本读取的是异步通知刷新的缓存视图，没有在内存里叠加本机刚派发出去、尚未回流的在途预留量；突发流量下多个请求容易同时选到同一台 Worker 去抢数据库行锁，撞上版本冲突或槽位已满后退进 15 ms～250 ms 的退避循环（耗掉 0.5–1 秒），把调度尾延迟和数据库锁竞争双向放大；
  3. **策略硬编码且缺少关键调度维度**：选址规则写死成“按槽位与算力较大利用率随机打散”，既没有像 CubeSandbox 那样的多策略切换与免编译插件扩展，也不支持批调度、优先级抢占、多租户配额队列和模板镜像热缓存亲和；而且一律打散分配会让空闲 Worker 很难整机腾空，反过来拖慢 K8s 节点池的自动缩容回收。
- **存储与快照数据面偏粗放，大工作区休眠唤醒容易成为瓶颈**：MicroVM 路径的 `ROOTFS` 和 `DurableDir` 靠把宿主机目录打成 **tar 包**传给对象存储，既没有像 CubeSandbox `Cubestor` 那样的块级增量同步，也没有跨卷复用父 `inode` Page Cache 的优化；一旦工作区达到数 GB 且高频休眠唤醒，打包解压、网络传输和对象存储延迟会明显放大。同时，受上游 Cloud Hypervisor 版本问题影响退回同步 `Copy` 模式后，MicroVM 大内存恢复的按需缺页收益目前也暂时用不上。
- **多租户安全缺口与入网协议限制**：官方安全文档明确列出了多项进行中限制——Worker Pod 依然需要以 root 加上 `SYS_ADMIN` / `NET_ADMIN` 权限运行才能挂载 OverlayFS 与配置网络命名空间（尚未完成 User Namespace 改造）；S3 存储后端尚未像 GCS 一样支持按单 Actor 粒度的存储令牌隔离；节点本地多租户快照加密与复用前清理仍在完善。此外，虽然支持通过 HTTP `CONNECT` 访问非 80 任意端口，但目前只支持 HTTP/HTTPS 流量，不支持原始 TCP（如直连 SSH、数据库或自定义二进制协议）。

---

## 结语

把 **CubeSandbox** 和 **Substrate** 放在一起对照，刚好能看清 AI Agent 沙箱两条有代表性的工程路线：

| 对比维度 | CubeSandbox（全栈垂直整合派） | Agent Substrate（云原生轻量解耦派） |
| :--- | :--- | :--- |
| **核心发力点** | 单机密度与速度 + 完整跨机块存储与内核网络 | K8s `WorkerPool` 池化复用 + 对象存储长会话 Sleep/Wake |
| **运行时路线** | 深度定制 Cloud Hypervisor（支持热插拔扩容与软脏页真增量） | 双轨 `gVisor`（默认，免 KVM）+ Kata / Cloud Hypervisor |
| **跨机快照与存储** | 自研 `Cubestor`（本地 XFS + 共享层 + `FOLLOW` 复缓存 + 块级增量） | 本地短留缓存 + 对象存储（GCS/S3，MicroVM 根盘/卷走 tar） |
| **控制面与调度** | 无状态 `CubeMaster` + Redis + 多 Profile（CEL/gRPC 扩展） | K8s 管池 + PostgreSQL 存千万 Actor/租约 + `Request Parking` + 二选一 |
| **网络与凭据安全** | `CubeVS` 三段内核 eBPF + 宿主机 `CubeEgress`（OpenResty） | SPIFFE mTLS + `atunnel` 隧道 + `atenet-egress`（静态/JWT/OAuth 换票） |
| **最适配的场景** | 自建裸金属/PVM 集群、E2B 兼容、高频快照克隆回滚与大工作区 | 托管 K8s 集群（含无 KVM 节点）、海量发呆长会话托管、强企业身份联邦 |

没有哪一条路线绝对占优：重整合换来了单机内核级的速度和块级增量，代价是更重的技术栈与硬件前提；轻解耦换来了更好的 K8s 亲和力、免 KVM 选项和企业零信任闭环，代价是对象存储与 tar 快照在重 I/O 场景下的上限。

下一篇，我们来看这轮实战拆解的最后一块拼图——**DeepSeek DSec 论文深度解析**。它既不像 CubeSandbox 那样做通用 E2B 云平台，也不像 Substrate 那样主打海量休眠长会话，而是面向“单单元 38 万并发、每秒 5,000+ 创建”的超大规模强化学习生产场景，看看高并发吞吐与反作弊约束下的架构取舍。
