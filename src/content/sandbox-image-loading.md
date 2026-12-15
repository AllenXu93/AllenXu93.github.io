# 深入沙箱与 Linux 内核（一）：5–15 GB 大镜像如何做到按需秒开？

*沙箱技术解析系列 · 第三篇*

上一篇我们在结尾抛出了一个判断：**AI Agent 沙箱的下一轮代际差距，很大一部分藏在 Linux 内核与软硬协同的深水区。**

如果你真的动手搭过沙箱平台，很快就会撞上一堵非常现实的墙：好不容易靠 MicroVM 把虚拟机纯冷启动压进了百毫秒，结果把一个装满 Python、Node.js、编译工具链、浏览器甚至 CUDA 的 **5–15 GB AI 镜像**塞进去，新节点一拉镜像、一解压落盘，等待时间瞬间又被打回了“几十秒甚至一分钟”。

更反直觉的是，实际统计下来，一个短生命周期沙箱从开机到跑完任务，**真正读到的磁盘块往往不到总镜像的 10%**（纯开机阶段甚至只有 5% 左右）。把剩下 90% 根本不会读的文件先下载、解压、写进本地硬盘，成了冷启动里最大的浪费。

要看懂现代沙箱是怎么把“大镜像秒开”做进 Linux 内核里的，最好先从最朴素的起点讲起：沙箱里的运行环境，到底是怎么分发并加载起来的？

## 一、沙箱的环境是怎么分发和加载的？

要把一个装满操作系统、编译器、Python 依赖和浏览器的环境，稳定地分发到集群里成百上千台机器上，今天绝大多数沙箱平台（不管是容器还是 MicroVM）在开发者入口沿用的都是容器时代统一的标准——**OCI 镜像**。

### 1. OCI 镜像的背景与内部结构

2013 年 Docker 普及了容器，为了避免各家容器引擎各自为战，2015 年行业联合成立了 **OCI（Open Container Initiative，开放容器倡议）**，把容器镜像打包格式定成了统一标准。只要按 Dockerfile 打出一个标准 OCI 镜像，推到镜像仓库里，Docker、containerd、Kubernetes 乃至各种沙箱平台都能认它。

剥开外壳，一个标准的 OCI 镜像由三样东西组成：

1. **Manifest（清单）**：一份总索引，写明这个镜像由哪些层拼起来、每一层的哈希值是什么；
2. **Config（配置 JSON）**：记录启动命令（Entrypoint）、环境变量、默认工作目录等元信息；
3. **多层 Layer（`.tar.gz` 压缩归档）**：真正占体积的大头——每一层都把文件系统变更打包成一个 `tar` 归档，再用 `gzip`（或 `zstd`）从头到尾压成一段连续压缩流。

![OCI 镜像内部结构，以及传统沙箱如何把镜像加载成运行系统](./images/oci-image-and-boot.svg)

### 2. Docker 镜像没有内核，沙箱怎么靠它开机？

当一台机器把 OCI 镜像拉下来后，最容易让人犯迷糊的问题是：**Docker 镜像里只有 `rootfs` 文件树，并没有 Linux 内核，也没有 `systemd`——那微型虚拟机（Firecracker / Cloud Hypervisor）怎么靠它开机？内核又怎么分发到集群里？**

答案是<strong>“内核与业务镜像双线分发，开机时再由 VMM 拼在一起”</strong>。

- **普通容器**：本来就共用宿主机内核，直接把 OCI 各层解压成只读目录，用 `OverlayFS` 拼成 `/` 切换根目录起进程即可。
- **MicroVM（Direct Boot 直接引导）**：不像传统 VM 那样从硬盘里找 GRUB 和 `/boot/vmlinuz`，而是由宿主机同时把两样独立的东西喂给 VMM：
  1. **平台侧固定内核（`vmlinux`）**：全集群跑着上万个业务镜像，但 Guest 内核通常只有 1～3 个固定版本（约 20–30 MB），极少变化。它像 `firecracker` 二进制一样属于平台底座，跟着 **DaemonSet / 节点包**或**对象存储版本缓存**提前铺在每台宿主机本地，全机所有沙箱共用；
  2. **业务侧 Docker 镜像（`rootfs`）**：由不同 VMM 按各自支持的设备方式消费进去——
     - <strong>Cloud Hypervisor（CH）</strong>支持 `virtio-fs`，宿主机用 `OverlayFS` 拼出目录后直接共享进去，配一份平台固定的极小 `initrd`（内置 PID 1 代理如 `kata-agent`）启动并切进业务目录，**不用转 `ext4` 块盘，也不改动原 Docker 镜像**；
     - **Firecracker** 只认 `virtio-blk` 块设备，必须把 Docker 镜像变成虚拟硬盘 `/dev/vda`——要么在构建期塞入极简 PID 1 代理（如 `envd`）并用 `mkfs.ext4 -d` 离线烘焙成块盘再克隆（E2B / CubeSandbox 路线），要么转成 `OverlayBD + ublk` 按需块设备直接挂载（AgentENV / DSec 路线）；若不想改动原业务镜像，也可搭配独立小底座盘或 `initrd` 跑 PID 1 再挂载业务盘。

![Docker 镜像没有内核，MicroVM 怎么靠它开机？（内核与 rootfs 双线分发）](./images/microvm-kernel-and-rootfs.svg)

*(顺带一提，OCI 管的是静态环境镜像；至于沙箱运行中冻结出来的**内存与脏盘快照**，因为追求毫秒级按 4 KB 页或 64 KB 块随机读取，通常不走 OCI 镜像仓库，而是直接存进对象存储或高性能分布式存储。)*

### 3. 为什么到了 AI 沙箱时代会撞墙？

OCI 这套设计在过去十年的 Web 微服务时代非常成功：一个 Go 或 Java 服务镜像通常只有几十到几百 MB，启动一次要跑几天几周，开机前花几十秒全量下载解压完全无感。

可一旦换成 **5–15 GB 的 AI 沙箱镜像**，`.tar.gz` 的物理结构就成了致命瓶颈——它**既没有中央目录索引，又必须顺着 `gzip` 滑动窗口从第 1 个字节顺序解压**。哪怕沙箱开机只需要执行里面一个 `/usr/bin/python3`，节点也必须把前面几个 GB 全部下完、解压落盘；若是 MicroVM，还得再吃一道“目录转 `ext4` 块盘”的格式转换税，冷节点启动动辄几十秒到数分钟。

## 二、容器时代的两条懒加载路线：文件级 vs 块级

其实早在 AI Agent 出现之前，容器生态面对大镜像启动慢的痛点，就已经在 Linux 内核里摸索出了**两条截然不同的懒加载思路**：一条走**文件系统（VFS 层）**，一条走**块设备（Block 层）**。

两者的共同目标都是“启动时只挂极小的元数据索引，程序读到哪块再按需拉哪块”，而且都经历了一次<strong>“把高频热路径从老旧通道沉进现代内核”</strong>的代际跃迁：

| 抽象层级 | 老一代内核通道（痛点明显） | 现代内核通道（性能与密度突破） |
| --- | --- | --- |
| **文件级（VFS 层）** | **FUSE**（早期 eStargz / Nydus） | **`EROFS over fscache`**（现代 Nydus / DSec 容器侧） |
| **块级（Block 层）** | **TCMU / NBD**（早期 DADI / OverlayBD） | **`OverlayBD + ublk`**（AgentENV / DSec MicroVM） |

### 1. 文件级路线：从用户态 FUSE 到内核态 `EROFS over fscache`

文件级路线的做法，是在构建期把原本连续压缩的 `.tar.gz` 拆成两份东西：一份几 MB 的**只读目录元数据索引**，以及按固定块切分并支持去重的**远端数据块（Blob）**。启动时只需下载那几 MB 索引，瞬间就能挂出包含几十万个文件的完整目录树。

早期文件级方案（例如 eStargz、早期 Nydus `nydusd`）依赖 **FUSE**。它的硬伤非常直接：哪怕文件数据早就缓存在本地盘上了，容器里的每一次 `open()`、`stat()`、`read()` 都要先陷进内核 VFS，经过 FUSE 切回用户态唤醒 `nydusd`，再进内核读本地缓存文件，最后拷回应用。在代码编译、`npm install` 这种瞬间触发几十万次小文件 `stat` 的场景下，反复的上下文切换加上 **FUSE 页缓存 + 本地文件页缓存** 的双重内存占用，直接把性能拖垮。

**Linux 5.19 引入的 `EROFS over fscache` 彻底把 FUSE 踢出了热路径：**

![文件级懒加载演进：早期 FUSE vs 现代 EROFS over fscache](./images/file-lazy-fuse-vs-erofs.svg)

- **热路径 100% 留在内核态**：沙箱查目录、读已缓存文件时，宿主机内核里的 **EROFS 驱动直接解析目录树并命中内核 Page Cache**，全程不唤醒用户态进程，零 FUSE 切换、零双份缓存。
- **冷路径按需唤醒用户态**：只有真正发生 Cache Miss 时，内核 `fscache` 才通过 `/dev/cachefiles` 发出 `ONDEMAND` 请求，唤醒用户态守护进程（如 `nydusd`）去远端拉回缺的数据块写进本地缓存，随后交回内核接管。
- **贴合内存页的压缩**：EROFS 采用**固定输出大小压缩（Fixed-sized Output Compression）**，精准按 4 KB 内存页对齐，随机读放大极小、解压极快；同机 500 个容器读同一份系统库，宿主机物理内存里也只存一份共享 Page Cache。

### 2. 块级路线：从 DADI（TCMU）到 `OverlayBD + ublk`

另一条大路是块级懒加载，它的起点是阿里发表在 USENIX ATC '20 的 **DADI**，开源进入 containerd 生态后就是今天的 **OverlayBD**。

DADI 做了一个非常彻底的转向：**干脆绕开文件层和 `OverlayFS`，把整个镜像做成一块“分层虚拟硬盘”。**

先准备一张装有标准 `ext4` 的基础裸盘，之后镜像每叠一层，不再打包 `.tar.gz`，而是只记录这一层修改了哪些逻辑块地址（LBA），把变更压成 **64 KB 独立压缩块（`zfile`）** 并附上尾部索引（LSMT，日志结构合并树块格式）。运行时，用户态引擎把多层 LSMT 索引合并成一张统一的虚拟块盘，上层直接挂载原生 `ext4`；所有写入以稀疏日志追加在顶层，天然免疫文件级写放大，还能把几 MB 增量推向远端实现跨物理机分叉。

不过，早期 DADI 在“怎么把用户态虚拟盘接进 Linux 内核”这一步吃过很重的亏。2020 年 Linux 还没有 `ublk`，早期 DADI / OverlayBD 只能借道内核的 **SCSI Target 框架（`tcm_loop` + TCMU）** 暴露出 `/dev/sdX`：明明只是本机宿主机内读写，却要白走一整圈沉重的 SCSI 协议栈（封装 SCSI CDB 指令）；单机高频挂载卸载上千块盘时锁竞争严重；队列模型也难以对齐现代多队列块层 `blk-mq`；一旦用户态进程卡死，还容易拖出宿主机杀不掉的 SCSI D 状态进程。

**Linux 6.0 引入的 `ublk`（Userspace Block Driver）精准干掉了这四个痛点：**

![块级懒加载演进：早期 DADI（TCMU / SCSI）vs 现代 OverlayBD + ublk](./images/block-lazy-dadi-vs-ublk.svg)

`ublk` 彻底砍掉了 SCSI 栈，直连 `blk-mq` 暴露 `/dev/ublkbN`，并把 **`io_uring` 倒过来用**——平常是用户态往内核提交 I/O，而在 `ublk` 里变成**宿主机内核驱动作为派单方**，通过共享内存环按 Per-CPU 无锁队列向用户态 OverlayBD 派单。用户态查本地 NVMe 缓存（未命中再按 64 KB 远端拉块），处理完后用一条合二为一的 **`UBLK_IO_COMMIT_AND_FETCH_REQ`** 同时完成“交卷”和“领走下一批请求”，系统调用直接减半。

一句话区分：**DADI / OverlayBD 是“块级懒加载格式与 LSMT 增量树引擎”，而 `ublk` 是给它换上的一条现代无锁内核高速公路。**

## 三、搬进 AI Agent 沙箱后，会遇到什么新问题？

容器时代把这两条内核通路打通了，看起来很美。可一旦把它们搬进真实的 **AI Agent 沙箱**——镜像动辄 5–15 GB 且叠加二三十层、Agent 高频写大文件、同时为了强隔离大量场景从容器切到了 **MicroVM**——两条路线各自撞上了新的难题。

### 1. 文件级路线的问题：可写层 Copy-Up 与多层挂载上限

EROFS 本身是只读的，沙箱要写文件必须在上面再叠一层 `OverlayFS`。这里藏着两个在 AI 沙箱里极易踩中的内核坑：

**第一个是 `OverlayFS` 的大文件 Copy-Up。** `OverlayFS` 管理写时复制的最小单位是**整个文件**，而不是文件里的某一块。假设只读层（`lowerdir`）里预置了一个 1 GB 的测试数据库 `test.db`（或几百 MB 的 Git `.pack` 文件），只要沙箱以写模式打开它——哪怕只是在末尾改 1 个字节，甚至只是 `chmod` 改一下权限——内核里的 `ovl_copy_up()` 就会**同步阻塞进程**，把整整 1 GB 从 `lowerdir` 完整拷进 `upperdir`，拷完才让你改那 1 个字节。

![往 1 GB 大文件末尾改 1 个字节：OverlayFS Copy-Up vs 块级 CoW](./images/overlayfs-copyup-vs-block-cow.svg)

这不仅会让一次普通的 `open(O_RDWR)` 突然卡顿几秒，50 个并发沙箱同时写盘还会瞬间炸出 50 GB 写入量，原来共享的只读 Page Cache 也会裂变成 50 份独立缓存。更隐蔽的一点在于：**哪怕宿主机用了支持 Reflink 的 XFS 或 Btrfs，由于 `EROFS`（`lowerdir`）和宿主机 `XFS/ext4`（`upperdir`）属于两个不同文件系统，跨文件系统无法 Reflink，改动只读层大文件 100% 会触发真实全文件拷贝。**

那为什么像 DeepSeek 的 **DSec** 在容器侧依然选择 `EROFS + OverlayFS`？因为它的容器档主攻软件工程（SWE）代码评测——它把环境拆成 `Base OS`、`Toolkit`、`Workspace` 三层只读 EROFS 动态拼装，占体积大头的 `Base OS` 和 `Toolkit` 几乎永远只读不改，Agent 修改的只是 `Workspace` 里几 KB～几十 KB 的文本源码（新生成的编译产物直接写 `upperdir` 不触发 Copy-Up），权衡下来“消除镜像组合爆炸 + 千级容器共享宿主机 Page Cache”的收益远大于小文件 Copy-Up。而对于需要高频原地修改大文件的场景，块级 CoW（`OverlayBD + ublk` LSMT，或单机在 XFS/Btrfs 上对 `base.ext4` 调用 **`FICLONE`** 做 $O(1)$ 零拷贝克隆——腾讯云 CubeSandbox `CubeCoW` 的核心思路，macOS 上则是 APFS `clonefile`）在 4 KB / 64 KB 块层拦截写入，天然免疫大文件写放大。

**第二个是多层镜像撞破传统 `mount(2)` 的 4 KB 上限。** AI 镜像经常叠加二三十层带长 SHA256 的路径，传统 `mount(2)` 把所有 `lowerdir=/a:/b:...` 拼成一个字符串传进内核，只要超过单页 4,096 字节就会直接报 `EINVAL` 挂载失败。Linux 6.7+（及向后移植的 6.6.23+）改用新的 Mount API：先 `fsopen("overlay")` 打开上下文，再循环逐层 `fsconfig(..., "lowerdir+", path, 0)`，彻底破除了层数限制。

### 2. 换上 MicroVM 后的两难：用不了文件共享，纯走块设备又会内存翻倍

更大的挑战出现在**从容器切换到 MicroVM** 之后。这两条路径之所以谁也吃不掉谁，本质在于**到底由谁来解析文件系统（谁掌管 `inode` 和 Page Cache）**：

- 容器共享宿主机内核，走 **EROFS** 可以让 500 个容器天然共享宿主机同一份只读 Page Cache；
- 可换成自带独立 Guest 内核的 MicroVM（尤其是 Firecracker，它为了压低攻击面刻意不实现 `virtio-fs`，只提供 `virtio-blk`），宿主机很难直接把文件视图透传进去，因此 **AgentENV 和 DSec 的 MicroVM 侧都顺理成章走了块级路线（`OverlayBD + ublk` → `virtio-blk`）**。

但纯走 `virtio-blk` 立刻会冒出一个严重的内存死穴：**重复 Page Cache**。如果一台宿主机上跑了 200 台 MicroVM，全部只走普通 `virtio-blk`，每台 VM 启动加载 `libc` 和 `python3` 时，Guest 内核都必须把数据从虚拟硬盘读进**各自的 Guest RAM**——同一台物理机上，一模一样的只读系统库和工具链在物理内存里硬生生存了 **200 份副本**（宿主机还可能留着第 201 份）。

于是高密度 MicroVM 演化出了一套**双设备混血协同方案**：公共只读底座走 **`virtio-pmem`（DAX）** 省内存，私有可写层与远程压缩块懒加载继续走 **`virtio-blk`** 抗写入与隔离：

![MicroVM 里的黄金搭档：virtio-pmem（DAX 共享内存）+ virtio-blk（块懒加载与可写）](./images/virtio-pmem-dax-ept.svg)

这套机制的原理其实非常直观：宿主机先将只读底座镜像 `mmap` 映射好，通过 KVM 硬件页表（EPT）暴露成虚拟机里的持久内存设备 `/dev/pmem0`；Guest 以 DAX（Direct Access）模式挂载后，读文件会**直接绕过 Guest 自己的 Page Cache**，由 CPU 经硬件页表直接读宿主机那唯一一份物理页。它也不会在开机时把几个 GB 全读进内存，而是按 4 KB 缺页按需从盘加载——哪台 VM 先读到哪一页，宿主机读进自己的 Page Cache，其余 199 台 VM 直接复用同一份物理页；宿主机内存紧张时也能随时回收冷页。DSec 实测靠这一招就把集群峰值内存直接压低了约 **40%**。

当然，DAX 也有一条清晰的物理边界：既然靠 CPU 硬件直接读物理页，里面的数据就必须是**未压缩的明文**（经过压缩的 EROFS 或远程压缩块必须先解压进 Guest 内存，DAX 会自动失效）。所以工程上的务实做法是**拿便宜的磁盘换昂贵的 DRAM**——把所有沙箱都会高频加载的公共只读底座（基础系统、核心动态库）做成未压缩只读映像挂进 `virtio-pmem` 省内存，而把碎片化的压缩题目镜像、私有可写盘和跨机 Fork 继续交给 `virtio-blk`（`OverlayBD + ublk`）。两类设备各司其职，才算把 MicroVM 的速度、隔离和内存密度同时拉满。

## 结语

回过头看整条镜像加载的演进脉络：从 OCI `.tar.gz` 出发，到容器时代分叉出文件级（FUSE → `EROFS over fscache`）与块级（TCMU → `OverlayBD + ublk`）两条路线，再到 AI 沙箱场景下直面 Copy-Up、4 KB 挂载上限以及 MicroVM 的 200 份重复内存，背后贯穿的其实是同一条内核设计原则：**把目录解析、页缓存共享、块队列派单和页表直通这些高频热路径全部沉进 Linux 内核，只把远端拉块和增量编排这类需要弹性的冷路径留在用户态。**

搞定了“5–15 GB 镜像怎么按需秒开、又不把内存翻倍”之后，沙箱在 Linux 内核深水区还有另外三块同样硬核的拼图：**内存快照与超卖（`MAP_PRIVATE`、`userfaultfd`、`virtio-balloon` 与 `DAMON`）**、**KVM 异步 I/O 解耦（`ioeventfd` / `irqfd`）**，以及**内核态网络与安全原语（eBPF、Landlock、`PR_SCHED_CORE`）**。这些我们留到下一篇继续拆解。
