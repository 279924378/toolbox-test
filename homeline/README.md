# homeline 搭建脚本包（悉尼 EC2）

目标机：t3.micro / Ubuntu 24.04 x86_64 / 909MB RAM 无 swap / 磁盘剩约 3.2G /
TUN 可用 / sudo 免密 / 无 Docker / x-ui 占 443、2096、8443–8463（全程不动）。

架构（仓库推荐主路径）：

```
客户端 -> 一份订阅（7 国 7 条链接）
  -> 独立 Xray 入口 VLESS+Reality :18443（xray-homeline，不碰 x-ui）
  -> 每国一个用户 hl-<cc>@hub，按用户分流
  -> 本机 SOCKS 127.0.0.1:21080(JP) / 28084(KR) / 28085(US) / 28086(UK) / 28087(HK)
     / 28088(RU) / 28089(TH)
  -> Mihomo <CC>-HOME fallback：Docker 粘住主线 -> OpenVPN 热备池（url-test 10s）
  -> VPN Gate 志愿者节点出口
```

## phase1.sh（先跑这个）

在 VPS 上执行：`sudo bash phase1.sh`（或普通用户，脚本自带 sudo）。幂等，可重跑。

1. 加 1G swap（`/swapfile-homeline`，已有 swap 则跳过；注意占 1G 磁盘）
2. Docker：官方 apt 源安装 docker-ce/cli/containerd（不用 curl|bash，不装 buildx/compose 插件省磁盘）
3. Mihomo **v1.19.34**（`mihomo-linux-amd64-compatible`，支持 `type: openvpn`）→ `/usr/local/bin/mihomo`
4. 独立 Xray **v26.11.9** → `/usr/local/bin/xray-homeline`（与 x-ui 的 xray 分开）
5. 建 `/opt/homeline`，从 free-dam-man 仓库 raw 拉 `refresh_pool.py.example` 改名
   `refresh_pool.py`，写 `homeline.env`（七国 + 上面 SOCKS 端口，600）
6. 跑 `refresh_pool.py --dry-run`，日志存 `/opt/homeline/logs/dry-run-*.log`，
   末尾打印 fetch/verify 摘要和 x-ui 端口存活检查

磁盘预算：swap 1G + Docker 约 0.5G + 两个二进制约 0.1G，3.2G 剩余够用但不宽裕；
phase2 构建网关镜像（alpine + microsocks）再占约 0.2G。跑之前先看 dry-run
里各国 `[verify] PASS` 数量，英国/香港热备经常为 0–1，属正常。

## phase2（dry-run 有 PASS 后再做）

### 1. 生成入口配置 + 订阅 + 网关 compose

```
sudo python3 phase2.py
```

- UUID、Reality 密钥、shortId、网关 SOCKS 账密全部在 VPS 本地生成，
  存 `/opt/homeline/private/state.json`（600，目录 700）；重跑复用不轮换
- 写 `private/xray-homeline.json`（:18443 Reality 七用户分流到本机 SOCKS，
  未匹配用户走 blackhole），并用 `xray-homeline run -test` 校验
- 写 `private/subscription.txt` + `subscription.base64`（600，不打印内容）
- 写 `gateways/docker-compose.yml`：每国一个 gateway-v2 容器
  （OpenVPN + microsocks + kill switch + watchdog，模板见上游
  `templates/gateway-v2-*.example`，需把 Dockerfile/entrypoint/scan.sh
  放到 `gateways/` 下），SOCKS 只发布 `127.0.0.1:11081–11087`，限内存 64m
- 写 `docker_gws.local.json` 供 refresh_pool 把 Docker 主线排在 fallback 第一位；
  网关账密回填 `homeline.env`（仅当为空时）

### 2. 每国 Docker 粘住主线

从 dry-run 验证通过的候选里每国挑一个，把其 TCP `.ovpn` 放到
`gateways/<cc>/client.ovpn`（auth.txt 已生成，vpn/vpn），然后：

```
cd /opt/homeline/gateways && sudo docker compose up -d --build
# 无 compose 插件时逐个 docker build/run，参数照 compose 文件
curl --socks5-hostname 127.0.0.1:11081 https://api.ipify.org   # 逐国验出口
```

某国暂时没可用节点就先空着：Mihomo 热备池顶上，fallback 无成员时走 REJECT，
不会从 VPS 机房 IP 漏出去。

### 3. Mihomo + refresh 守护

```
sudo python3 /opt/homeline/refresh_pool.py --once   # 生成 runtime.yaml 并预热
# 之后 systemd 守护：mihomo -d /opt/homeline -f runtime.yaml
#                   + refresh_pool.py（无参数，900s 刷新，稀疏时 180s）
```

### 4. 入口 systemd + 安全组

- `xray-homeline run -c /opt/homeline/private/xray-homeline.json` 做成独立 unit
  （`XRAY_LOCATION_ASSET=/usr/local/share/xray-homeline`）
- AWS 安全组放行 TCP 18443（只加这一条，不动 x-ui 的规则）
- 验证：每国经入口连续 3 次 generate_204 + 查出口国家/城市/ASN/hosting，
  再外部真实客户端连一次；同时确认 x-ui 原有节点仍可用
- 订阅和二维码只发给机主本人，不进任何公开位置
- 撤销 agent 钥匙：`sed -i '/homeline-agent$/d' ~/.ssh/authorized_keys`

## 关键决策

- 入口不用 x-ui 的 443：独立 Xray 新端口 18443，零改动已有服务（代价是多开一个端口）
- 版本固定：Mihomo v1.19.34（openvpn 类型下限）、Xray v26.11.9
- SoftEther/public-vpn 默认剔除（`HOMELINE_ALLOW_SOFTETHER=0`），hosting=true 丢弃
- 909MB 内存：swap 1G + 网关容器各限 64m + 候选验证串行，避免 OOM

## phase4.py（已部署五国 -> 七国扩容，2026-12-12）

新装直接跑 phase1–3 即七国，不需要 phase4。phase4 只给已经按五国部署
的机器用：备份 env/state/配置/订阅后，补 RU（28088/网关 11086）与
TH（28089/网关 11087）两池，旧五国 UUID 不轮换、链接不变，重启
xray-homeline + homeline-refresh 并回环验证，末尾打印七条订阅。

## 与 vpngate-auto-sub v0.4 对照（2026-12-12 同步）

- 原作者 v0.4 改日韩双池 + 俄泰备胎：实查 KR 志愿者 38/干净 16，
  比 JP（29/干净 5）厚；RU 8/干净 6、TH 4/全干净。本包据此加
  RU/TH 两池，UK/HK 保留（经常 0 候选，池空走 REJECT 不漏机房 IP）。
- 每国钉死：原作者每国一个钉死端口，本包一个入口端口七用户分流，
  效果等价且省端口。全灭拒绝、204 健康校验、10s 掉线检测本包已有。

## 已知问题

- US Docker 网关候选可能连不上（2026-12-12 实测一候选 TCP 无响应、
  tun0 不起）：入口靠 Mihomo 热备池顶着不断线；网关自动换候选巡检
  未做，手动 `FORCE=1 bash phase3.sh` 重挑。
