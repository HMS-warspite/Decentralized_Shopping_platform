# ShadowBazaar Protocol — 详细技术架构与全栈开发白皮书

> **协议定位**：零佣金（0% Platform Fee）、抗审查、端到端隐私保护的去中心化双轨（实物 + 数字商品）商业交易协议。
> **核心理念**：在以太坊 EVM 公链之上，深度融合 **密码学（zk-SNARK、ECDH/E2EE、EIP-5564 隐身地址、FairSwap 加密默克尔树）** 与 **密码经济学（信誉驱动动态质押博弈）**，彻底解决公链透明性与商业隐私的矛盾、资本效率与防作恶的矛盾、以及无中介条件下的数字交付与匿名防刷单难题。

---

## 目录

1. [协议全景与四大创新闭环](#1-协议全景与四大创新闭环)
2. [Monorepo 工程架构与技术栈选型](#2-monorepo-工程架构与技术栈选型)
3. [核心密码学原语与数学模型规范](#3-核心密码学原语与数学模型规范)
   - [3.1 基础隐私层：确定性 X25519 端到端加密（E2EE）](#31-基础隐私层确定性-x25519-端到端加密e2ee)
   - [3.2 创新一：信誉驱动的动态质押博弈机制（Reputation-Weighted Dynamic Collateral）](#32-创新一信誉驱动的动态质押博弈机制reputation-weighted-dynamic-collateral)
   - [3.3 创新二：防 Gas 关联的无 Gas 零知识匿名评价（Untrusted Gasless ZK Reviews）](#33-创新二防-gas-关联的无-gas-零知识匿名评价untrusted-gasless-zk-reviews)
   - [3.4 创新三：基于加密默克尔树的乐观公平数字交付（Lightweight FairSwap Protocol）](#34-创新三基于加密默克尔树的乐观公平数字交付lightweight-fairswap-protocol)
   - [3.5 创新四：EIP-5564 隐身地址收款与无 Gas 元交易提现（Stealth Address Withdrawals）](#35-创新四eip-5564-隐身地址收款与无-gas-元交易提现stealth-address-withdrawals)
4. [智能合约模块架构与状态机设计](#4-智能合约模块架构与状态机设计)
5. [不可信无 Gas 中继服务（Untrusted Relayer）设计](#5-不可信无-gas-中继服务untrusted-relayer设计)
6. [React 前端架构与密码学交互工程](#6-react-前端架构与密码学交互工程)
7. [全栈安全审计矩阵与自动化测试策略](#7-全栈安全审计矩阵与自动化测试策略)

---

## 1. 协议全景与四大创新闭环

ShadowBazaar 并非孤立地堆砌区块链特性，而是让四大核心机制形成**强耦合的正反馈飞轮**：

```text
                       ┌───────────────────────────────────────────────────────────┐
                       │                  React Web3 Frontend (Vite)               │
                       │  • Web Worker: SnarkJS Groth16 证明生成 & FairSwap 树加解密 │
                       │  • Local Crypto: X25519 E2EE & secp256k1 隐身地址扫描器     │
                       └───────┬───────────────────────┬───────────────────────┬───┘
                               │ 加密图文/密文文件/收货地址│ HTTP (ZK Proof /      │ MetaMask (Wagmi/Ethers)
                               ▼                       │  EIP-712 隐身提现签名)  │ 直接链上写操作
                 ┌──────────────────────────┐          ▼                       ▼
                 │   IPFS (Pinata / Kubo)   │  ┌────────────────┐    ┌───────────────────────────┐
                 │ • 商品公开元数据 JSON     │  │ Untrusted      │    │   ShadowBazaar Core EVM   │
                 │ • E2EE 加密收货地址密文   │  │ Gasless Relayer│───▶│  (Solidity ^0.8.24)       │
                 │ • FairSwap 加密 BMT 文件  │  │ (Express + TS) │    │                           │
                 │ • 匿名评价内容 JSON       │  │ • 预演 staticCall│   │ 1. ReputationEngine       │
                 └──────────────────────────┘  │ • 防刷限流      │    │    └─ 动态质押率 d_S(R)   │
                                               └────────────────┘    │ 2. PhysicalEscrowTrack    │
                                                                     │    └─ 双向动态押金 + 超时  │
  ┌──────────────────────── 四大创新闭环逻辑 ────────────────────────┐ │ 3. FairSwapDigitalTrack   │
  │ [创新3 FairSwap] 数字交付欺诈 ──(数学定罪)──▶ 触发 [创新1 罚没信誉] │ │    └─ O(log N) 欺诈证明  │
  │ [创新2 ZK匿名评价] 真实无关联评分 ──(更新R)──▶ 降低 [创新1 质押率]  │ │ 4. PoseidonMerkleReviews  │
  │ [双轨货款结算] 资金不打给卖家主址 ──(ECDH派生)──▶ [创新4 隐身地址]  │ │    └─ Groth16Verifier   │
  │ [创新4 无Gas提现] 隐身私钥签 EIP-712 ──▶ [创新2 同源 Relayer] 提现 │ │ 5. StealthEscrowVault     │
  └──────────────────────────────────────────────────────────────────┘ │    └─ EIP-5564 + EIP-712  │
                                                                       └───────────────────────────┘
```

### 协议核心保障（Zero-Trust Guarantees）
1. **0% 平台抽成（Zero Commission）**：合约内不含任何平台管理费、手续费抽水或管理员挪用资金的后门（无 `ownerWithdraw`）。
2. **双轨全兼容**：同一套商品模型通过 `enum ProductType { Physical, Digital }` 统一管理，下单时自动路由至对应的信任结算状态机。
3. **三层端到端隐私**：
   - **内容隐私**：实物收货地址、物流凭证、数字商品原文全部链下加密后上 IPFS。
   - **评价隐私**：通过 Groth16 zk-SNARK + 不可信无 Gas 中继，彻底切断真实买家钱包与评价之间的链上资金与身份关联。
   - **资金隐私**：每笔订单货款结算至 EIP-5564 一次性隐身地址，且通过 EIP-712 离线签名经由 Relayer 提现，隐藏商家总营收与客户图谱。

---

## 2. Monorepo 工程架构与技术栈选型

### 2.1 技术栈精确版本矩阵

| 层级 | 核心技术与依赖库 | 选型理由 |
| :--- | :--- | :--- |
| **Monorepo 管理** | `pnpm` (Workspaces) + TypeScript `^5.6` | 共享 `shared-crypto` 密码学包与合约 ABI/TypeChain 类型，确保链下与链上字节编码 100% 一致 |
| **零知识电路层** | `circom 2.1.x` + `snarkjs ^0.7.4` + `circomlib ^2.0.5` | 工业界最成熟的 Groth16 工具链，支持浏览器 WASM 秒级生成证明 |
| **智能合约层** | `Solidity ^0.8.24` + `Hardhat ^2.22` + `OpenZeppelin Contracts ^5.1` + `poseidon-solidity` | Windows/macOS/Linux 全平台原生流畅；`poseidon-solidity` 与 `circomlib` BN254 Poseidon 常数严格对齐 |
| **共享密码学库** | `@noble/curves` (`secp256k1`, `x25519`), `@noble/hashes`, `circomlibjs`, `ethers ^6.13` | 纯 TypeScript 零原生 C++ 编译依赖、经过安全审计，浏览器与 Node.js 双端通用 |
| **不可信中继层** | `Node.js 20+` + `Express ^4.21` + `ethers ^6.13` + `express-rate-limit` | 轻量无状态，仅负责 `staticCall` 校验与代付 Gas 提交交易 |
| **前端应用层** | `React ^18.3` + `Vite ^5.4` + `Tailwind CSS ^3.4` + `wagmi ^2.12` + `viem ^2.21` + `RainbowKit ^2.1` + `TanStack Query` + `Zustand` | 现代 Web3 黄金组合；复杂密码学运算全部卸载至专用 `Web Worker` |
| **去中心化存储** | `IPFS` (Pinata JWT API + 本地 Mock/Kubo 降级模式) | 保证开发测试期零外网依赖，生产期无缝切换 Pinata |

### 2.2 完整目录结构规范

```text
shadow-bazaar/
├── AGENTS.md                                # AI Coding Agent 专属执行指南
├── TECHNICAL_ARCHITECTURE_AND_DEV_GUIDE.md  # 本文档
├── package.json                             # pnpm workspace 根配置与聚合脚本
├── pnpm-workspace.yaml
├── .env.example                             # 全项目环境变量模板
│
├── packages/
│   ├── shared-crypto/                       # 【核心】前后端与测试共享的纯 TS 密码学库
│   │   ├── src/
│   │   │   ├── e2ee.ts                      # 确定性 X25519 密钥派生 + AES-256-GCM 加解密
│   │   │   ├── fairswap.ts                  # FairSwap BMT 分块、Keccak CTR 加密、欺诈证明生成器
│   │   │   ├── stealth.ts                   # EIP-5564 secp256k1 隐身地址派生、扫描与 EIP-712 签名
│   │   │   ├── poseidonTree.ts              # 与合约同步的客户端 Poseidon Merkle Tree (Depth=16)
│   │   │   ├── zkProver.ts                  # SnarkJS Groth16 输入组装与证明封装
│   │   │   └── index.ts
│   │   └── test/                            # 密码学原语单元测试（Vitest）
│   │
│   ├── circuits/                            # 【创新2】Circom 零知识电路与构建产物
│   │   ├── src/
│   │   │   ├── AnonymousReview.circom       # 核心电路：Merkle 成员 + Nullifier + 范围 + 二次防篡改绑定
│   │   │   └── MerkleTreeChecker.circom     # Poseidon(2) 默克尔路径验证子电路
│   │   ├── scripts/
│   │   │   └── compile_and_setup.sh         # 编译 -> Powers of Tau -> zkey -> 导出 Verifier.sol
│   │   ├── test/
│   │   │   └── AnonymousReview.test.ts      # 电路约束健全性测试（正常/伪造/篡改评分/越界）
│   │   └── artifacts/                       # 输出 .wasm / .zkey / verification_key.json
│   │
│   ├── contracts/                           # 【链上核心】Hardhat + Solidity ^0.8.24
│   │   ├── contracts/
│   │   │   ├── ShadowBazaarCore.sol         # 主入口：商品管理、双轨下单与状态机流转
│   │   │   ├── ReputationEngine.sol         # 【创新1】固定点 ln(1+R) 动态质押与 Slashing 引擎
│   │   │   ├── IncrementalPoseidonTree.sol  # 【创新2】链上增量 Poseidon 默克尔树 (Depth=16)
│   │   │   ├── Groth16Verifier.sol          # 【创新2】Circom 自动生成的链上双线性配对验证器
│   │   │   ├── FairSwapVerifier.sol         # 【创新3】加密 BMT 乐观挑战与 O(log N) 欺诈证明库
│   │   │   ├── StealthEscrowVault.sol       # 【创新4】EIP-5564 广播、Pull 托管与 EIP-712 无 Gas 提现
│   │   │   ├── libraries/
│   │   │   │   └── FixedPointLog.sol        # 高精度 WAD 定点自然对数 ln(1+R) 实现
│   │   │   └── interfaces/
│   │   │       ├── IShadowBazaar.sol
│   │   │       └── IVerifier.sol
│   │   ├── scripts/
│   │   │   ├── deploy.ts                    # 一键部署并同步 ABI/地址到 frontend & relayer
│   │   │   └── seedDemoData.ts              # 注入测试商品与演示数据
│   │   └── test/
│   │       ├── DynamicCollateral.test.ts    # 测试创新1：动态质押曲线与 Slashing
│   │       ├── ZKAnonymousReview.test.ts    # 测试创新2：真实 Proof 验签、防重放、篡改拦截
│   │       ├── FairSwapDigital.test.ts      # 测试创新3：诚实交付 + 根篡改/内部节点篡改欺诈证明
│   │       ├── StealthWithdrawal.test.ts    # 测试创新4：隐身地址派生 + EIP-712 无 Gas 提现
│   │       └── SecurityAttacks.test.ts      # 重入攻击、超时防死锁、签名重放等安全攻防测试
│   │
│   ├── relayer/                             # 【创新2 & 创新4】不可信无 Gas 中继服务
│   │   ├── src/
│   │   │   ├── index.ts                     # Express 服务入口与限流中间件
│   │   │   ├── routes/
│   │   │   │   ├── zkReviewRelay.ts         # POST /api/relay/zk-review
│   │   │   │   └── stealthWithdrawRelay.ts  # POST /api/relay/stealth-withdraw
│   │   │   ├── services/
│   │   │   │   └── txSubmitter.ts           # staticCall 预检、Nonce 队列管理与上链
│   │   │   └── config.ts
│   │   └── test/
│   │
│   └── frontend/                            # React + Vite + Tailwind 全功能隐私商城
│       ├── public/
│       │   └── zk/                          # 存放前端加载的 AnonymousReview.wasm & .zkey
│       └── src/
│           ├── workers/
│           │   └── crypto.worker.ts         # 独立线程执行 SnarkJS 证明、FairSwap 加密与隐身扫描
│           ├── hooks/
│           │   ├── useIdentityKeys.ts       # 管理派生 X25519 加密密钥与 EIP-5564 隐身双密钥
│           │   ├── useMarketplace.ts        # 读写双轨商品与动态质押计算
│           │   ├── useFairSwap.ts           # 数字文件加密上架、解密校验与一键发起欺诈证明
│           │   ├── useZKReview.ts           # 管理加密评价凭证、生成 Proof 并提交至 Relayer
│           │   └── useStealthVault.ts       # 扫描 Announcement 事件与 EIP-712 无 Gas 提现
│           ├── pages/
│           │   ├── MarketplacePage.tsx      # 双轨商品广场（展示实时信誉分与动态质押率徽章）
│           │   ├── ProductDetailPage.tsx    # 商品详情、加密下单、ZK 匿名评价墙
│           │   ├── ListProductPage.tsx      # 双轨上架（实物参数 / 数字文件 FairSwap 加密打包）
│           │   ├── OrdersConsolePage.tsx    # 买卖订单状态机、加密地址解密、FairSwap 挑战台
│           │   ├── AnonymousReviewPage.tsx  # 独立零知识匿名评价台（无需连接原购买钱包）
│           │   └── StealthVaultPage.tsx     # 卖家隐身收款扫描雷达与无 Gas 提现中心
│           └── components/                  # 通用 UI、状态机进度条、密码学过程可视化面板
```

---

## 3. 核心密码学原语与数学模型规范

### 3.1 基础隐私层：确定性 X25519 端到端加密（E2EE）

为了避免依赖 MetaMask 已废弃的 `eth_decrypt`，系统通过 EIP-191 确定性签名在浏览器端派生独立的隐私密钥体系：

1. **密钥派生（Key Derivation）**：
   - 用户首次登录时，对固定领域分隔消息签名：
     `ShadowBazaar Identity Key Derivation v1\nChainId: <chainId>\nAddress: <addr>`
   - 使用 HKDF-SHA256 从 65 字节签名熵中派生出三组互不干扰的私钥：
     - `sk_enc` (32B)：X25519 通信与收货地址解密私钥，对应公钥 `pk_enc` 上链注册。
     - `p_spend` (32B mod $n$) & `p_view` (32B mod $n$)：用于【创新四】的 secp256k1 隐身元地址双私钥，对应公钥 $(P_{\text{spend}}, P_{\text{view}})$ 上链注册。
2. **实物收货地址加密封装（ECIES-X25519-AES256GCM）**：
   - 买家生成临时 X25519 密钥对 $(e_{sk}, e_{pk})$。
   - 计算共享密钥 $K = \text{HKDF-SHA256}(\text{X25519}(e_{sk}, \text{seller\_pk\_enc}), \text{info}=\text{"shipping"})$。
   - 生成 12 字节随机 `iv`，用 AES-256-GCM 加密 JSON `{ name, phone, address, notes }` 得到 `(ciphertext, authTag)`。
   - 封装 `{ version: 1, epk: hex(e_pk), iv: hex(iv), ct: hex(ciphertext || authTag) }` 上传 IPFS，仅将 32 字节 CID 写入智能合约。

---

### 3.2 创新一：信誉驱动的动态质押博弈机制（Reputation-Weighted Dynamic Collateral）

#### 3.2.1 数学模型与密码经济学原理
设商品价格为 $P$，卖家当前通过 ZK 匿名评价累计的链上有效信誉分为 $R \in [0, +\infty)$。
卖家接单/上架时必须锁定的履约保证金 $d_S(R)$ 定义为：

$$d_S(R) = P \cdot \text{rate}(R), \quad \text{rate}(R) = \max\Big(\alpha_{\min},\; 1 - \beta \cdot \ln(1 + R)\Big)$$

- **推荐协议参数**：
  - 最高质押率（新卖家 $R=0$）：$\alpha_{\max} = 100\%$ (`10000 BPS`)
  - 最低质押率下限：$\alpha_{\min} = 20\%$ (`2000 BPS`)
  - 信誉衰减系数：$\beta = 0.15$ (`0.15e18 WAD`)
- **质押率演化对照表**：

| 卖家链上信誉分 $R$ | $\ln(1+R)$ | 质押率 $\text{rate}(R)$ | 1 ETH 商品需卖家质押 | 经济学含义 |
| :---: | :---: | :---: | :---: | :--- |
| `0`（新店） | `0.000` | **100.00%** | `1.000 ETH` | 零历史信用，需全额保证金防一次性跑路 |
| `10` | `2.398` | **64.03%** | `0.640 ETH` | 初步建立正向履约记录，释放 36% 流动性 |
| `50` | `3.932` | **41.02%** | `0.410 ETH` | 成熟信誉商家，显著降低资金占用 |
| `150` | `5.017` | **24.74%** | `0.247 ETH` | 高信誉商家，享受极低抵押成本 |
| `>= 207` | `>= 5.337` | **20.00% (下限)** | `0.200 ETH` | 触达安全底线，永远保留最低作恶威慑 |

#### 3.2.2 激励相容性（Incentive Compatibility）与双向博弈防胁迫设计
1. **实物轨道押金结构**：
   - 买家下单支付 $P + d_B$，其中 $P$ 为货款，$d_B = 0.25 \cdot P$ 为买家的诚实确认小额激励押金（比传统 Safe Remote Purchase 的 $2P$ 大幅降低门槛）。
   - 卖家接单锁入动态保证金 $d_S(R)$。
   - **正常履约**：买家确认收货 $\rightarrow$ 买家拿回 $d_B$，卖家获得 $P + d_S(R)$ 并进入其隐身地址，同时买家获得 ZK 匿名评价资格（Commitment 入树）。
   - **防胁迫与“两败俱伤”威慑（Mutually Assured Burn / Slashing）**：如果卖家寄出假货，买家可触发 `triggerMutuallyAssuredSlash(orderId)`（或发起纠纷冻结）：买家主动放弃退回货款 $P$ 与 $d_B$，合约销毁 $P + d_B + d_S(R)$ 至黑洞地址（无人获益，零抽成），同时对卖家执行**重度信誉核爆（Reputation Slashing）**：$R_{\text{new}} = 0$，且卖家损失全部 $d_S(R)$ + 永久记录违约次数 `slashedCount++`。注意：这里**不退还货款**，否则收到真货的买家只需牺牲 $d_B$ 就能白拿商品，诚实确认将被严格劣势化。
   - 只要满足显性押金 + 隐性信誉折现损失大于单次欺诈获利，即：
     $$d_S(R) + \Delta V_{\text{future}}(R) > P$$
     高信誉卖家的严格占优策略永远是诚实履约。
2. **信誉分更新规则（由创新二 ZK 评价驱动）**：
   - 5 星：$R \leftarrow R + 15$；4 星：$R \leftarrow R + 8$；3 星：$R \leftarrow R + 0$；2 星：$R \leftarrow \max(0, R - 15)$；1 星：$R \leftarrow \max(0, R - 30)$。
   - 数字轨道触发 FairSwap 欺诈证明定罪：$R \leftarrow 0$，全额退还买家 $P$，并将卖家保证金 $d_S(R)$ 作为赏金奖励给揭发欺诈的买家！

#### 3.2.3 Solidity 定点数学实现规范（`FixedPointLog.sol`）
Solidity 无原生浮点数，合约统一使用 `WAD = 1e18` 实现无误差定点对数：
- 将整数 $x = (1 + R) \cdot 10^{18}$ 分解为 $x = m \cdot 2^k$（通过二分法求 MSB 位长 $k$），使得 $m \in [1, 2)$。
- 计算 $\ln(x) = k \cdot \ln(2) + \ln(m)$，其中 $\ln(m)$ 使用高精度有理逼近 $\ln(m) = 2 \cdot \left(y + \frac{y^3}{3} + \frac{y^5}{5} + \frac{y^7}{7} + \frac{y^9}{9}\right)$，$y = \frac{m-1}{m+1} \in [0, \frac{1}{3})$，9 阶展开精度优于 $10^{-9}$，Gas 消耗低于 `3,000 gas`。

---

### 3.3 创新二：防 Gas 关联的无 Gas 零知识匿名评价（Untrusted Gasless ZK Reviews）

#### 3.3.1 协议全流程（彻底消除 Gas 溯源）
1. **下单时埋入秘密承诺**：
   - 买家下单前，前端在本地生成两个 248-bit 随机数：`secret` 和 `nullifier`。
   - 计算评论资格承诺（Commitment）：
     $$\text{commitment} = \text{Poseidon}(\text{secret},\; \text{nullifier},\; \text{productId})$$
   - 下单交易将 `commitment` 暂存在订单结构中；买家前端立即把 `{ secret, nullifier, productId, sellerAddr, commitment }` 保存为本地加密凭证（支持导出 JSON 备份）。
2. **成交时入树**：
   - 订单变为 `Completed`（实物确认收货或数字商品挑战期满无欺诈）瞬间，合约自动将 `order.reviewCommitment` 插入链上 **Incremental Poseidon Merkle Tree**（深度 `DEPTH = 16`，最多支持 $65,536$ 条交易记录），并维护最近 30 个历史 `root`（`roots[30]` 环形缓冲，防止并发下单导致前端生成证明时树根失效）。
3. **浏览器生成防篡改 Groth16 证明**：
   - 买家可以随时打开“匿名评价页”（**完全无需连接 MetaMask 钱包，余额 0 ETH 即可**），导入凭证、选择评分 `rating`（1–5）并填写评价文字上传 IPFS 得到 `reviewCidHash`（截断或模 BN254 标量域 $p$）。
   - 计算公开防重放空值器：
     $$\text{nullifierHash} = \text{Poseidon}(\text{nullifier},\; \text{productId})$$
   - Web Worker 调用 SnarkJS 生成 Groth16 Proof $\pi = (A, B, C)$。
4. **不可信中继代付上链**：
   - 前端将 `{ proof, publicSignals, reviewCid }` 通过 HTTP POST 发送给 Relayer。
   - Relayer 调用合约 `submitAnonymousReview(a, b, c, root, nullifierHash, productId, rating, reviewCidHash, reviewCid)`。
   - **不可信安全保障**：电路内部对 `rating` 和 `reviewCidHash` 施加了不可被编译器优化掉的**二次约束（Quadratic Constraint）**。哪怕 Relayer 是恶意节点，只要篡改评分或评论 IPFS 哈希中的任意 1 bit，链上 `Groth16Verifier.verifyProof()` 立即返回 `false` 并回滚交易。

#### 3.3.2 核心 Circom 电路完整规范（`packages/circuits/src/AnonymousReview.circom`）

```circom
pragma circom 2.1.6;

include "../../../node_modules/circomlib/circuits/poseidon.circom";
include "../../../node_modules/circomlib/circuits/comparators.circom";
include "../../../node_modules/circomlib/circuits/mux1.circom";

template MerkleTreeInclusionProof(levels) {
    signal input leaf;
    signal input pathElements[levels];
    signal input pathIndices[levels]; // 0 = leaf is left child, 1 = leaf is right child
    signal output root;

    component hashers[levels];
    component mux[levels];

    signal hashes[levels + 1];
    hashes[0] <== leaf;

    for (var i = 0; i < levels; i++) {
        // 严格约束 pathIndices[i] 必须是布尔值 (0 或 1)
        pathIndices[i] * (1 - pathIndices[i]) === 0;

        mux[i] = MultiMux1(2);
        mux[i].c[0][0] <== hashes[i];
        mux[i].c[0][1] <== pathElements[i];
        mux[i].c[1][0] <== pathElements[i];
        mux[i].c[1][1] <== hashes[i];
        mux[i].s <== pathIndices[i];

        hashers[i] = Poseidon(2);
        hashers[i].inputs[0] <== mux[i].out[0];
        hashers[i].inputs[1] <== mux[i].out[1];
        hashes[i].out ==> hashes[i + 1];
    }

    root <== hashes[levels];
}

template AnonymousReview(levels) {
    // ===== 公开输入 (Public Signals — 与 Solidity verifyProof 顺序严格一致) =====
    signal input root;              // [0] 链上有效 Merkle Root
    signal input nullifierHash;     // [1] 防重复评价空值器
    signal input productId;         // [2] 被评价的商品 ID
    signal input rating;            // [3] 评分 (严格限制 1..5)
    signal input reviewCidHash;     // [4] 评论内容 IPFS CID 的域内哈希 (防中继篡改)

    // ===== 私有输入 (Private Witnesses — 永不上链、永不发给 Relayer) =====
    signal input secret;
    signal input nullifier;
    signal input pathElements[levels];
    signal input pathIndices[levels];

    // 1. 验证评分范围: 1 <= rating <= 5
    component gte1 = GreaterEqThan(8);
    gte1.in[0] <== rating;
    gte1.in[1] <== 1;
    gte1.out === 1;

    component lte5 = LessEqThan(8);
    lte5.in[0] <== rating;
    lte5.in[1] <== 5;
    lte5.out === 1;

    // 2. 重建叶子承诺 Commitment = Poseidon(secret, nullifier, productId)
    component commitmentHasher = Poseidon(3);
    commitmentHasher.inputs[0] <== secret;
    commitmentHasher.inputs[1] <== nullifier;
    commitmentHasher.inputs[2] <== productId;

    // 3. 验证 NullifierHash = Poseidon(nullifier, productId)
    component nullifierHasher = Poseidon(2);
    nullifierHasher.inputs[0] <== nullifier;
    nullifierHasher.inputs[1] <== productId;
    nullifierHasher.out === nullifierHash;

    // 4. 验证叶子确实存在于链上 Merkle Root 中
    component tree = MerkleTreeInclusionProof(levels);
    tree.leaf <== commitmentHasher.out;
    for (var i = 0; i < levels; i++) {
        tree.pathElements[i] <== pathElements[i];
        tree.pathIndices[i] <== pathIndices[i];
    }
    tree.root === root;

    // 5. 防中继篡改的二次约束 (防止 Groth16 编译器优化掉未参与非线性约束的公开信号)
    signal ratingSq <== rating * rating;
    signal reviewCidHashSq <== reviewCidHash * reviewCidHash;
    signal bindingCheck <== ratingSq + reviewCidHashSq;
}

component main { public [root, nullifierHash, productId, rating, reviewCidHash] } = AnonymousReview(16);
```

---

### 3.4 创新三：基于加密默克尔树的乐观公平数字交付（Lightweight FairSwap Protocol）

受 ACM CCS 论文 *FairSwap (Dziembowski et al.)* 启发，针对数字商品（电子书、源代码、数据集、License），实现**无需人工仲裁、在 $O(\log N)$ Gas 内由智能合约数学定罪欺诈**的乐观交付机制。

#### 3.4.1 核心思想：加密整棵二叉默克尔树（Encrypted BMT）
如果卖家只加密文件叶子而不加密中间节点，卖家可能伪造一个与明文无关的 `plainRoot`。通过**加密整棵二叉默克尔树的所有节点**，只要解密后的文件与卖家承诺的明文根不一致，或者任意一层哈希不匹配，**必然在树的某个位置存在至少一个可被单次哈希证伪的局部节点三元组 `(parent, leftChild, rightChild)`**！

#### 3.4.2 编码与加密精确规范（链上与 `shared-crypto` 必须逐字节一致）
1. **明文树构建（Plaintext BMT）**：
   - 将数字文件切分为 $N = 2^d$ 个 32 字节数据块（末尾不足 32 字节补零，块数不足 $2^d$ 补 `bytes32(0)`，Demo 默认支持 $N \le 4096$ 即 $128\text{KB}$ 以内文件，大文件可采用固定 $1\text{KB}$ 叶子先哈希成 32 字节块）。
   - 使用 **1-indexed 堆式数组（Heap Indexing）** 表示整棵包含 $2N - 1$ 个节点的树：
     - 索引 `1` 是明文根节点 `plainRoot`（即对外公布的校验哈希）。
     - 索引 `N` 到 `2N - 1` 是 $N$ 个明文数据叶子块 $x_0, \dots, x_{N-1}$。
     - 对于任意内部节点 $i \in [1, N-1]$：
       $$V[i] = \text{keccak256}(\text{abi.encodePacked}(V[2i],\; V[2i+1]))$$
2. **Keccak256 CTR 流加密**：
   - 卖家生成 32 字节随机对称密钥 $k$，计算密钥承诺 $H_k = \text{keccak256}(\text{abi.encodePacked}(k))$。
   - 对树中每一个节点 $i \in [1, 2N-1]$ 逐一加密得到密文节点数组 $E[1 \dots 2N-1]$：
     $$E[i] = V[i] \oplus \text{keccak256}(\text{abi.encodePacked}(k,\; \text{uint256}(i)))$$
   - 对密文数组 $E[1 \dots 2N-1]$（补齐 1 个零元素凑成 $2N$ 个叶子）构建一棵外层标准 Merkle Tree，得到**密文总根 $R_{\text{enc}}$**。
   - 卖家将密文数组 $E$ 上传 IPFS（任何人可下载，但没有 $k$ 无法解密），并在上架商品时将 `(plainRoot, encRoot, keyHash, treeDepth)` 写入智能合约。
3. **交易交付与乐观挑战窗口（Optimistic Challenge Window）**：
   - **Step 1（锁款）**：买家下单支付 $P$，卖家同时质押动态保证金 $d_S(R)$。
   - **Step 2（揭示密钥）**：卖家调用 `revealDigitalKey(orderId, k)`。合约即时验证 `keccak256(abi.encodePacked(k)) == keyHash`，将 $k$ 记录在链上，开启挑战倒计时（如 `CHALLENGE_WINDOW = 10 minutes`，演示环境可设为 `120 seconds`）。
   - **Step 3A（诚实路径）**：买家前端监听到 $k$ 后，在 Web Worker 内解密整个密文数组 $E$：
     - 验证 `dec(E[1]) == plainRoot` 且所有内部节点满足 `dec(E[i]) == keccak256(dec(E[2i]), dec(E[2i+1]))`。
     - 验证全部通过，重组文件下载给买家！挑战期满（或买家主动点击 `confirmDelivery`），货款 $P + d_S(R)$ 结算至卖家隐身地址。
   - **Step 3B（欺诈证明路径 — 合约数学抓贼）**：买家一旦发现校验失败，前端自动定位第一个出错的位置，一键提交欺诈证明：
     - **Case 1（根节点造假 `submitRootFraudProof`）**：提交 `(E[1], merkleProofForIndex1)`。合约验证 `E[1]` 确实位于 `encRoot` 的位置 1，计算 `decRoot = E[1] ^ keccak256(k, 1)`，若 `decRoot != plainRoot` $\rightarrow$ **定罪！**
     - **Case 2（内部节点哈希断裂 `submitNodeFraudProof`）**：提交 `(parentIdx, E[parentIdx], E[2*parentIdx], E[2*parentIdx+1], proofParent, proofLeft, proofRight)`。合约验证三条 Merkle Proof 均合法归属于 `encRoot`，分别用 $k$ 解密得到 $(p, l, r)$，若 `p != keccak256(abi.encodePacked(l, r))` $\rightarrow$ **定罪！**
     - **定罪后果**：全额退还买家 $P$ + 没收卖家全部保证金 $d_S(R)$ 补偿买家 + 触发【创新一】将卖家信誉分 $R$ 归零（Slashing）！

---

### 3.5 创新四：EIP-5564 隐身地址收款与无 Gas 元交易提现（Stealth Address Withdrawals）

#### 3.5.1 secp256k1 隐身地址派生数学（完全兼容以太坊地址体系）
1. **卖家注册隐身元地址（Stealth Meta-Address）**：
   - 卖家持有两对 secp256k1 密钥：花费密钥 $(p_{\text{spend}}, P_{\text{spend}})$ 和查看密钥 $(p_{\text{view}}, P_{\text{view}})$，将 33 字节压缩公钥 $(P_{\text{spend}}, P_{\text{view}})$ 注册到合约 `StealthEscrowVault`。
2. **买家下单时生成一次性隐身收款地址**：
   - 买家生成随机临时私钥 $r \in [1, n-1]$，计算临时公钥 $R = r \cdot G$（33 字节压缩）。
   - 计算 ECDH 共享点 $S = r \cdot P_{\text{view}}$，对其 33 字节压缩编码取哈希：$h = \text{keccak256}(\text{compressed}(S))$。
   - 提取首字节作为快速扫描标签：`viewTag = h[0]`（过滤掉 99.6% 无关交易）。
   - 计算一次性隐身公钥与以太坊地址：
     $$P_{\text{stealth}} = P_{\text{spend}} + (h \bmod n) \cdot G$$
     $$A_{\text{stealth}} = \text{address}\Big(\text{keccak256}(\text{uncompressed\_64B}(P_{\text{stealth}}))\Big)$$
   - 买家下单时将 `(A_stealth, R, viewTag)` 传入合约。资金最终记入 `stealthBalances[A_stealth] += payout`，并触发标准 EIP-5564 事件 `Announcement(1, A_stealth, msg.sender, R, viewTag)`。
3. **卖家扫描与私钥恢复**：
   - 卖家前端定期拉取 `Announcement` 事件日志，在 Web Worker 中用 $p_{\text{view}}$ 计算 $S' = p_{\text{view}} \cdot R$ 和 $h' = \text{keccak256}(\text{compressed}(S'))$。
   - 先比对 `h'[0] == viewTag`；命中后再验证派生地址是否等于 `A_stealth`。
   - 一旦匹配，瞬间恢复该一次性地址的完整控制私钥：
     $$p_{\text{stealth}} = (p_{\text{spend}} + (h' \bmod n)) \bmod n$$
4. **解决隐身地址“提现 Gas 悖论”：EIP-712 无 Gas 签名提现**：
   - 若卖家用主钱包给 `A_stealth` 打一点 ETH 当 Gas 再提现，会立刻暴露主钱包与 `A_stealth` 的关联。
   - **解决方案**：`StealthEscrowVault` 提供 `withdrawWithSignature` 接口。卖家在浏览器里直接用恢复出的临时私钥 $p_{\text{stealth}}$ 对以下 **EIP-712 结构化消息** 离线签名：
     ```solidity
     StealthWithdrawal(
         address stealthAddress,
         address recipient,
         uint256 amount,
         uint256 relayerFee,
         uint256 nonce,
         uint256 deadline
     )
     ```
   - 将签名发给【创新二】同一套不可信 Relayer。Relayer 提交上链，合约通过 `ECDSA.recover` 核验签名者严格等于 `stealthAddress`，扣除 `nonce` 防重放，将 `relayerFee` 付给 Relayer，将 `amount - relayerFee` 直接打入卖家指定的任意冷钱包 `recipient`！全程 `A_stealth` 无需持有任何 ETH！

---

## 4. 智能合约模块架构与状态机设计

### 4.1 合约拆分与职责边界

| 合约名称 | 继承/依赖 | 核心职责 |
| :--- | :--- | :--- |
| `FixedPointLog.sol` | Pure Library | WAD 精度 `ln(1+R)` 与动态质押率 `calcCollateralBps(R)` 计算 |
| `ReputationEngine.sol` | Abstract | 维护卖家信誉分 `reputationScore[seller]`、历史评价数、违规次数与 Slashing 逻辑 |
| `IncrementalPoseidonTree.sol` | `poseidon-solidity` | 链上 Depth=16 增量 Poseidon 默克尔树，维护 `filledSubtrees[16]` 与 30 槽环形 `roots` 历史 |
| `Groth16Verifier.sol` | Circom 自动生成 | 链上 BN254 `ecPairing` 验证 `AnonymousReview.circom` 证明 |
| `FairSwapVerifier.sol` | Pure Library | 验证 `encRoot` 默克尔路径、解密 `E[i]` 节点，执行根欺诈与内部节点欺诈数学校验 |
| `StealthEscrowVault.sol` | `EIP712`, `ReentrancyGuard` | 管理用户加密公钥/隐身元地址、托管 Pull 余额、EIP-5564 事件广播、普通提现与 EIP-712 无 Gas 隐身提现 |
| `ShadowBazaarCore.sol` | 聚合以上所有模块 | 商品上架/下架、双轨订单创建、实物发货/确认/超时/双向毁约、数字密钥揭示/乐观挑战/欺诈定罪、ZK 匿名评价入口 |

### 4.2 双轨状态机精确流转图

```text
[通用初始态]
  Paid (资金锁定：买家已付 P + d_B；若为数字商品则卖家上架时已预质押或自动从保证金池扣除 d_S(R))
   │
   ├───[轨道 A: 实物商品 Physical]──────────────────────────────────────────────┐
   │     ├─ 卖家接单锁入 d_S(R) ──▶ Accepted                                     │
   │     │    ├─ 卖家超期未发货 ──▶ cancelUnshipped() ──▶ Refunded (退买家+罚卖家)│
   │     │    └─ 卖家传加密物流CID ──▶ Shipped (开启确认倒计时)                    │
   │     │         ├─ 买家满意 confirmDelivery() ──▶ Completed                  │
   │     │         │    └─ 货款+d_S进隐身地址，退买家d_B，Review Commitment入树   │
   │     │         ├─ 买家超时未确认 claimTimeout() ──▶ Completed                │
   │     │         └─ 卖家寄假货 triggerMutuallyAssuredSlash() ──▶ Slashed       │
   │     │              └─ 销毁 P + d_B + d_S（买家不获退款），卖家信誉 R 归零！    │
   │     └─ 卖家拒单/超时未接单 ──▶ Refunded (全额退买家)                         │
   │                                                                           │
   └───[轨道 B: 数字商品 Digital (FairSwap)]────────────────────────────────────┘
         ├─ 卖家超时未揭示密钥 ──▶ cancelUnrevealed() ──▶ Refunded (退买家+赔付d_S)
         └─ 卖家 revealDigitalKey(k) (校验 keccak256(k)==keyHash) ──▶ KeyRevealed (开启挑战期)
              ├─ 买家校验失败 submitRootFraudProof / submitNodeFraudProof ──▶ FraudSlashed
              │    └─ 合约数学定罪：全额退买家 P + 奖买家 d_S(R) + 卖家信誉 R 归零！
              └─ 挑战期满 finalizeDigitalOrder() 或买家提前 confirmDelivery() ──▶ Completed
                   └─ 货款+d_S进隐身地址，Review Commitment入树！
```

### 4.3 核心 Solidity 数据结构定义（`IShadowBazaar.sol`）

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

interface IShadowBazaar {
    enum ProductType { Physical, Digital }

    enum OrderStatus {
        Paid,            // 0: 买家已付款，等待卖家接单(实物)或揭示密钥(数字)
        Accepted,        // 1: [实物] 卖家已锁入动态押金 d_S(R)，备货中
        Shipped,         // 2: [实物] 卖家已提交加密物流凭证
        KeyRevealed,     // 3: [数字] 卖家已揭示密钥 k，处于 FairSwap 挑战窗口期
        Completed,       // 4: 交易成功结算至隐身地址，评价承诺已入 Poseidon 树
        Refunded,        // 5: 超时取消退款
        Slashed,         // 6: 欺诈定罪或双向毁约，卖家信誉已清零
        FraudSlashed     // 7: [数字] FairSwap 数学欺诈证明定罪
    }

    struct UserIdentity {
        bytes32 encryptionPubKey;    // X25519 32字节加密公钥
        bytes spendingPubKey;        // EIP-5564 33字节压缩 secp256k1 Spending 公钥
        bytes viewingPubKey;         // EIP-5564 33字节压缩 secp256k1 Viewing 公钥
        bool registered;
    }

    struct DigitalMeta {
        bytes32 plainRoot;           // 明文 BMT 根哈希 V[1]
        bytes32 encRoot;             // 密文树外层 Merkle 根
        bytes32 keyHash;             // keccak256(k)
        uint8 bmtDepth;              // 明文叶子层深度 d (叶子数 N = 2^d)
        string encryptedFileCID;     // 加密 BMT 文件 IPFS CID
    }

    struct Product {
        uint256 id;
        address seller;
        ProductType productType;
        uint256 price;               // wei
        uint256 stock;
        string metadataCID;          // 商品图文详情 JSON 的 IPFS CID
        bool isActive;
        DigitalMeta digitalMeta;     // 仅 productType == Digital 时有效
    }

    struct Order {
        uint256 orderId;
        uint256 productId;
        address buyer;
        address seller;
        ProductType productType;
        uint256 price;
        uint256 buyerDeposit;        // 实物轨道为 0.25 * price，数字轨道为 0
        uint256 sellerCollateral;    // 根据下单时卖家信誉 R 动态计算出的 d_S(R)
        address stealthAddress;      // EIP-5564 本单专属一次性隐身收款地址
        bytes32 reviewCommitment;    // Poseidon(secret, nullifier, productId)
        string encryptedShippingCID; // 实物收货地址密文 CID
        string shippingProofCID;     // 卖家加密物流凭证 CID
        bytes32 revealedKey;         // [数字] 卖家揭示的对称密钥 k
        uint256 createdAt;
        uint256 stateUpdatedAt;
        OrderStatus status;
    }
}
```

---

## 5. 不可信无 Gas 中继服务（Untrusted Relayer）设计

Relayer 是完全**无状态、不可信**的轻量转发器（`packages/relayer`），负责为两类高敏隐私交易代付 Gas：

### 5.1 API 端点规范

1. **`POST /api/relay/zk-review`**
   - **Request Body**:
     ```json
     {
       "proof": { "a": ["0x...", "0x..."], "b": [["0x...", "0x..."], ["0x...", "0x..."]], "c": ["0x...", "0x..."] },
       "publicSignals": {
         "root": "0x...",
         "nullifierHash": "0x...",
         "productId": "1",
         "rating": 5,
         "reviewCidHash": "0x..."
       },
       "reviewCid": "Qm..."
     }
     ```
   - **Relayer 防 DoS 安全校验流程**：
     1. IP 速率限制（如 10 req / 15 min）。
     2. 验证 `BigInt(keccak256(reviewCid)) % SNARK_SCALAR_FIELD == BigInt(reviewCidHash)`。
     3. 调用 `contract.submitAnonymousReview.staticCall(...)` 进行零成本本地预演！如果 Proof 无效、Nullifier 已使用或 Root 过期，直接返回 `400 Bad Request`，绝不浪费一分钱 Gas。
     4. 预演通过后，通过串行 Nonce 队列发送真实交易，返回 `{ txHash, blockNumber }`。

2. **`POST /api/relay/stealth-withdraw`**
   - **Request Body**:
     ```json
     {
       "stealthAddress": "0x...",
       "recipient": "0x...",
       "amount": "1000000000000000000",
       "relayerFee": "1000000000000000",
       "nonce": "0",
       "deadline": "1796500000",
       "signature": "0x..."
     }
     ```
   - **Relayer 校验流程**：
     1. 校验 `relayerFee >= estimatedGasCost * 1.2`（本地测试网可设 `MIN_RELAYER_FEE = 0`）。
     2. 调用 `vault.withdrawWithSignature.staticCall(...)` 确认余额充足且 EIP-712 签名有效。
     3. 发送交易并返回 `txHash`。

---

## 6. React 前端架构与密码学交互工程

### 6.1 核心用户体验原则：让复杂密码学“隐形且可视”
- **零阻塞 Web Worker (`crypto.worker.ts`)**：Groth16 证明生成（约 1–3 秒）、FairSwap 加密 BMT 构建/验证、以及 EIP-5564 隐身日志扫描，全部放入 Web Worker 异步执行，UI 展示清晰的密码学步骤进度条（如 `1/3 同步链上 Poseidon Merkle 路径` $\rightarrow$ `2/3 生成 Groth16 零知识证明` $\rightarrow$ `3/3 经无 Gas 中继匿名上链`）。
- **“开发者透视抽屉（Crypto Inspector Drawer）”**：页面右下角提供一个可展开的“密码学实时透视面板”，随时展示当前操作的底层技术细节（动态质押公式实时计算过程、E2EE 密文预览、FairSwap 树校验状态、隐身地址 ECDH 派生参数、Groth16 Proof JSON），让评委或技术用户一眼看穿系统硬核实力。

### 6.2 核心页面与功能清单

| 页面路由 | 核心功能 | 展示的创新点 |
| :--- | :--- | :--- |
| `/` (`MarketplacePage`) | 双轨商品列表、Physical/Digital 筛选、商品卡片直接显示卖家信誉分 $R$ 与当前动态质押率徽章（如 `信誉 120 · 质押率 28%`） | 创新 1 |
| `/product/:id` (`ProductDetailPage`) | 查看图文、模拟计算本单买卖双方押金、加密填写收货地址下单（自动生成隐身收款地址 + 导出 ZK 评价凭证）、查看链上 ZK 匿名评价墙 | 创新 1 + 2 + 4 |
| `/sell` (`ListProductPage`) | 选择实物或数字轨道；数字轨道支持拖拽上传本地文件，浏览器自动生成对称密钥 $k$、构建加密 BMT、展示 `plainRoot`/`encRoot`/`keyHash` 并一键上传 IPFS 上架 | 创新 1 + 3 |
| `/orders` (`OrdersConsolePage`) | 买卖双视图；实物订单支持解密买家收货地址、上传加密物流、确认收货/超时退款/双向毁约；数字订单支持卖家一键揭示密钥 $k$、买家自动校验下载，**提供专门的“模拟恶意卖家发假树 -> 一键触发 FairSwap 数学抓贼”演示开关（仅测试网/开发模式可见）** | 创新 1 + 3 |
| `/zk-review` (`AnonymousReviewPage`) | **无需连接钱包**！导入评价凭证 JSON、打 1–5 星并写评价，实时生成 Groth16 Proof 经 Relayer 无 Gas 上链，支持当场测试重复提交触发 `NullifierAlreadyUsed` 拦截 | 创新 2 |
| `/stealth-vault` (`StealthVaultPage`) | 卖家输入或激活本地隐身查看密钥，一键扫描全网 `Announcement` 事件（显示 ViewTag 加速命中统计），列出所有隐身余额，输入任意目标冷钱包地址一键 EIP-712 离线签名并无 Gas 提现 | 创新 4 |

---

## 7. 全栈安全审计矩阵与自动化测试策略

### 7.1 必须 100% 覆盖的测试矩阵

| 测试套件 | 核心断言场景（必须全部 Green） |
| :--- | :--- |
| `DynamicCollateral.test.ts` | ① $R=0 \rightarrow 100\%$、$R=50 \rightarrow \approx 41\%$、$R=300 \rightarrow 20\%$ 精度误差 $< 0.1\%$；② 多次 ZK 评价动态拉低/抬高质押率；③ Slashing 后信誉清零、质押率瞬间回弹至 $100\%$ |
| `AnonymousReview.test.ts` (Circom + Contract) | ① 真实电路生成的 Proof 链上验签通过并更新卖家信誉；② 同一凭证二次提交被 `NullifierAlreadyUsed` 拒绝；③ **模拟恶意 Relayer 把 1 星改成 5 星或篡改 `reviewCidHash`，链上验签直接 Revert**；④ `rating = 0` 或 `rating = 6` 在电路阶段直接报错；⑤ 并发插入 20 个新订单后旧 Root 仍在环形缓冲内有效 |
| `FairSwapDigital.test.ts` | ① 正常加密文件揭示密钥后校验通过、挑战期满结算至隐身地址；② 卖家揭示与 `keyHash` 不符的假密钥被直接拒绝；③ 卖家加密错误根节点，买家提交 `submitRootFraudProof` 获赔保证金且卖家信誉归零；④ 卖家篡改内部任意一个中间哈希节点，买家提交 $O(\log N)$ `submitNodeFraudProof` 定罪并验证 Gas 消耗；⑤ 诚实交易下恶意买家伪造 Fraud Proof 被合约拒绝 |
| `StealthWithdrawal.test.ts` | ① 买家前端派生 `A_stealth` 与卖家扫描恢复的 `p_stealth` 严格匹配同一地址；② 卖家离线 EIP-712 签名经 Relayer 成功提现至全新冷钱包，`A_stealth` 余额始终为 0 ETH；③ 重放同一签名被 `nonce` 拦截；④ 篡改 `recipient` 或 `relayerFee` 签名验签失败 |
| `SecurityAttacks.test.ts` | ① 恶意合约重入 `withdraw` 和 `withdrawWithSignature` 被 `ReentrancyGuard` 拦截；② 实物卖家超时不发 / 买家超时不确认均能安全解冻资金无死锁；③ 非订单买家/卖家越权调用状态变更函数全部 Revert |