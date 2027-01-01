# 上线部署 Runbook（备案通过后执行）

> 适用前提：`chunlibao.cn` 已以纯利宝（昆明）科技有限公司完成网站 ICP 备案（2027-01-01 确认通过，备案号/通过日期待补）。
> 配套文档：`docs/launch-checklist.md`（材料与背景）、`docs/wechat-pay-setup.md`（三条支付链路配置口径）、`docs/wechat-entity-migration.md`（主体迁移进度与遗留）。
> 本文只覆盖**不依赖企业对公户**的上线路径；b/c 平台收款商户号迁号（遗留 #3/#4）等对公户开立后另行处理。

## 0. 上线前必须守住的红线

| 红线 | 说明 |
|------|------|
| 不改存量订单的 `sp_mch_id` / `sub_mch_id` | 历史对账依据，禁止批量改写 |
| 不把 `WECHAT_PAY_MCH_ID` 改成未开通的商户号 | 当前仍用旧个体户号 `1001008587`，b/c 下单/回调依赖它；对公户开立后再整体迁号 |
| 服务商配置按目标态配置 | `WECHAT_PARTNER_ENABLED=true`、`SP_MCH_ID=1004668090`、`SP_APP_ID=wxb2533a73dc3764b5`、`SUB_APP_ID` 留空（模板已按此更新） |
| 后端起不来先看启动报错 | 生产配置校验（`src/bootstrap/production-config.utils.ts`）缺项或使用示例值会直接拒绝启动，报错文案已指出具体变量 |
| 未验收前保持 `AUTO_DEPLOY_ENABLED=false` | 避免合并 main 自动触发生产发布 |

## 1. DNS 解析

为以下主机名添加 A 记录，全部指向 `123.207.246.164`（可用 `*.chunlibao.cn` 泛解析 + 根域记录）：

| 域名 | 用途 |
|------|------|
| `chunlibao.cn` | purelyProfit 商家端静态站 |
| `www.chunlibao.cn` | 301 到根域 |
| `api.chunlibao.cn` | purelyprofit-server API + Socket.IO + 原生 WebSocket + 微信支付回调 |
| `pulse.chunlibao.cn` | purelyPulse 运营端 |
| `club.chunlibao.cn` | purelyClub 邀请入口 H5（`CLUB_PUBLIC_BASE_URL`） |
| `scan.chunlibao.cn` | 桌码 / 空间码入口（`SCAN_QR_BASE_URL`，必须与 `club` 分域） |

验证（六个域名均返回预期 IP）：

```bash
for h in chunlibao.cn www.chunlibao.cn api.chunlibao.cn pulse.chunlibao.cn club.chunlibao.cn scan.chunlibao.cn; do
  printf '%-22s ' "$h"; dig +short "$h" A | tr '\n' ' '; echo
done
```

## 2. 泛域名 TLS 证书

推荐一张泛域名证书，路径须与 `deploy/nginx/*.conf` 约定一致：`/etc/letsencrypt/live/chunlibao.cn/{fullchain,privkey}.pem`。

```bash
# DNS-01（推荐，不依赖 80 端口）：-d 的首个域名决定 lineage 名 = chunlibao.cn
sudo certbot certonly --dns-<插件> -d chunlibao.cn -d '*.chunlibao.cn'
```

若用 webroot（HTTP-01），先确保 `/var/www/certbot` 存在并在签发前已放好对应 80 端口校验配置；否则 DNS 未指向本机时会验证失败。

## 3. Nginx 部署

```bash
sudo install -d /etc/nginx/snippets /var/www/wechat-verify /var/www/certbot
sudo cp deploy/nginx/purelyprofit.conf /etc/nginx/conf.d/api.chunlibao.cn.conf
sudo cp deploy/nginx/chunlibao-sites.conf /etc/nginx/conf.d/
sudo cp deploy/nginx/snippets/purelyprofit-api-proxy.inc /etc/nginx/snippets/
sudo nginx -t && sudo systemctl reload nginx
```

要点：
- `deploy/nginx` 内域名、证书路径已按 `chunlibao.cn` 规划写好，无需再替换占位符；只确认证书文件实际存在。
- `/var/www/wechat-verify` 用于微信「扫普通链接二维码」域名归属校验文件（`.txt` 原样放入，不改 Nginx）。
- 三个静态站目录 `/var/www/{purelyprofit,purelypulse,club}/current` 由各自前端仓库的部署工作流维护；首次上线前确保目录存在，否则对应站点 500。

## 4. 服务器一次性准备

与 `docs/launch-checklist.md` 六点五节一致，按顺序执行：

```bash
# 服务用户（跑进程）与发布用户（SSH 部署）分离
sudo useradd -r -m -d /opt/purelyprofit-server -s /usr/sbin/nologin purelyprofit
sudo install -d -o <deploy_user> -g purelyprofit -m 775 /opt/purelyprofit-server/{releases,backups}
sudo chown <deploy_user>:purelyprofit /opt/purelyprofit-server

# 发布用户仅允许重启这一个 unit
echo '<deploy_user> ALL=(root) NOPASSWD: /usr/bin/systemctl restart purelyprofit-server, /usr/bin/systemctl is-active purelyprofit-server' \
  | sudo tee /etc/sudoers.d/purelyprofit-release
sudo chmod 440 /etc/sudoers.d/purelyprofit-release

# 运行时环境文件与证书目录（640 + 组 purelyprofit）
sudo install -d -m 750 -o root -g purelyprofit /etc/purelyprofit-server
sudo install -m 640 -o root -g purelyprofit deploy/production.env.example /etc/purelyprofit-server/production.env
sudo install -d -m 750 -o root -g purelyprofit /etc/purelyprofit-server/certs
# 把服务商 API 私钥放到 /etc/purelyprofit-server/certs/apiclient_key.pem（权限 640 root:purelyprofit）
sudo usermod -aG purelyprofit <deploy_user>

sudo cp deploy/systemd/purelyprofit-server.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable purelyprofit-server
```

注意：`purelyprofit-server.service` 内写死 `CLUSTER_WORKERS=4`、`TZ=Asia/Shanghai` 等 `Environment=`，优先级高于 `production.env` 同名项；`DATABASE_POOL_MAX=12 × CLUSTER_WORKERS=4 = 48` 连接需小于 PG `max_connections`（100）。

## 5. 填 `/etc/purelyprofit-server/production.env`

模板（`deploy/production.env.example`）已按当前目标态更新，逐项替换 `<...>` 占位符：

- 必改：`DATABASE_URL` / `REDIS_PASSWORD` / `JWT_SECRET`（`openssl rand -base64 48`）/ `AUTH_ADMIN_LOGIN_ALIAS` / `AUTH_ADMIN_LOGIN_PHONE`。
- 微信支付：
  - 服务商块（已默认开启）：`WECHAT_PARTNER_SP_MCH_ID=1004668090`、`WECHAT_PARTNER_SP_APP_ID=wxb2533a73dc3764b5`、`WECHAT_PARTNER_SUB_APP_ID=` 留空、服务商 `API_V3_KEY` / `MCH_SERIAL_NO` / 私钥 / `PLATFORM_PUBLIC_KEY_CONTENT`。
  - 平台收款块（b/c）：`WECHAT_PAY_MCH_ID=1001008587` 保持旧号，填其 `API_V3_KEY` / `MCH_SERIAL_NO` / 私钥 / `PLATFORM_PUBLIC_KEY_CONTENT`。
  - 三条回调地址均已指向 `https://api.chunlibao.cn/...`，不得混用；`WECHAT_ALLOW_INSECURE_CALLBACK=false`。
  - ⚠️ 服务商与平台是不同商户号，两份平台证书公钥必须分别取对应商户号维度，不能共用。
- 扫码密钥：`SCAN_ORDERING_QR_TOKEN_ENCRYPTION_KEY`、`SPACE_QR_TOKEN_ENCRYPTION_KEY` 各自独立生成（32 字节 Base64），不要依赖 `JWT_SECRET` 派生：
  ```bash
  node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
  ```
- 短信：`TENCENT_SMS_*`、新签名 `TENCENT_SMS_SIGN_NAME` 与模板 ID（含找回密码模板）；新签名未灰度稳定前保留旧值，见第 8 步。
- 其余（COS、飞鹅云打印、`PRINT_AGENT_LATEST_VERSION` 等）按需填写。

## 6. GitHub CI/CD 与首次发布

```bash
# 生成部署密钥并授权到服务器
ssh-keygen -t ed25519 -C 'github-actions@purelyprofit-server' -f ~/.ssh/chunlibao_deploy
ssh-copy-id -i ~/.ssh/chunlibao_deploy.pub <deploy_user>@123.207.246.164

# 创建 production Environment、分支保护、写入 Secrets/Variables
SERVER_HOST=123.207.246.164 SERVER_USER=deploy SSH_KEY_FILE=~/.ssh/chunlibao_deploy \
  bash scripts/setup-github-env.sh

# 上线前关闭自动部署（仓库级变量，脚本不负责此项）
gh variable set AUTO_DEPLOY_ENABLED --body false
```

发布：
1. Actions → Deploy Production → Run workflow：先 `dry_run=true`（只用打印计划，不改服务器）确认无误。
2. 再 `dry_run=false` 正式发布。若本次不升级打印代理，勾选 `skip_print_agent_assets=true`，否则需先配置 `PRINT_AGENT_ASSET_URL` / `PRINT_AGENT_VERSION`（未配会在 SSH 之前的步骤失败，不影响服务器）。
3. 发布脚本自动执行：解包 → `prisma migrate deploy` → 切 `current` 软链 → 重启 systemd → 健康检查 → 失败自动回滚。
4. 发布后验证：

```bash
curl -sS https://api.chunlibao.cn/api/readyz
# 注意：依赖异常时 HTTP 仍为 200，必须看 body 的 status 字段是否为 ok/up
# 服务器上另跑：pnpm run realtime:ready（要求 database / redis / realtime 全 up）
```

确认可用后再按需把 `AUTO_DEPLOY_ENABLED` 改回 true。

## 7. 微信小程序后台配置

入口：微信公众平台 → purelyClub 小程序 → 开发 → 开发管理 → 开发设置。

- request 合法域名：`https://api.chunlibao.cn`
- socket 合法域名：`wss://api.chunlibao.cn`
- 「扫普通链接二维码」两条规则：
  - `https://scan.chunlibao.cn/t/` → `pages/scanEntry/index`
  - `https://scan.chunlibao.cn/p/` → `pages/scanEntry/index`
  - 校验文件放入 `/var/www/wechat-verify/` 后先验证：
    ```bash
    curl -sS -i https://scan.chunlibao.cn/<校验文件名>.txt
    # 预期 HTTP/2 200、content-type: text/plain，正文与文件一致（不能是 HTML）
    ```
  - 正式规则只对正式版生效；体验版/开发版测试用「测试链接」配真实 active 桌码 token（生成方式见 `docs/launch-checklist.md` 第六节）与测试人员微信号。
- 小程序构建环境变量：`TARO_APP_API_BASE_URL=https://api.chunlibao.cn`、`TARO_APP_WS_BASE_URL=https://api.chunlibao.cn`。
- purelyProfit / purelyPulse 不设 `VITE_API_BASE_URL` / `VITE_SOCKET_BASE_URL`，默认同源。

## 8. 短信签名切换（阶段 1 未完成项）

1. 用昆明科技执照在小程序/腾讯云短信侧申请**新签名 + 新模板**（1~2 个工作日）。
2. 新签名通过后，在 `production.env` 更新 `TENCENT_SMS_SIGN_NAME` 与各模板 ID，重启服务。
3. 灰度发送：登录验证码、注册验证码、找回密码各一条，观察到达率 1~2 天。
4. 确认稳定后再解绑个体户旧签名——**顺序不可反**（先解绑会让验证码直接发不出）。

## 9. 公安联网备案

管局通过后需在全国互联网安全管理服务平台完成公安联网备案（备案订单页已授权入口），一般要求管局通过后 30 日内办理。需要：主体证件、小程序/网站备案号、域名证书、负责人身份证、网站服务内容说明。小程序备案 2026-12-10 已通过，网站备案 2027-01-01 确认通过，可一并提交。

## 10. 上线验收

- [ ] `https://api.chunlibao.cn/api/readyz` body 状态正常；服务器 `pnpm run realtime:ready` 全 up
- [ ] 六个域名 HTTPS 可访问，`http://` 均跳转 HTTPS，`www` 301 到根域
- [ ] 登录/注册验证码可收到（新签名或当前签名）
- [ ] 管理端不刷新可实时收到新订单（Cluster 双 worker 亦正常）
- [ ] 链路 a（C 端门店收款）：1 分钱下单 → 能拉起支付 → 回调验签解密 → 入账；退款成功
- [ ] 链路 b/c（会员/短信充值）：各 1 分钱下单 + 回调 + 退款；`WECHAT_PAY_MCH_ID` 仍为旧号可正常回调
- [ ] 扫码点餐 / 自助点单 1 分钱支付 + 退款（遗留 #8）
- [ ] `club_payment_callback_failures` 无新增死信
- [ ] 生产 `pnpm wechat:partner:live-check` 环境项全绿
- [ ] 公安联网备案已提交/完成

## 11. 回滚

| 故障 | 处理 |
|------|------|
| 发布后健康检查失败 | 发布脚本自动把 `current` 切回上一版本；若已迁移数据库，按失败摘要里的备份路径 `pg_restore` |
| 发布错版本 | Actions 重新跑一次 `workflow_dispatch` 指向上一版本产物，或手动把 `current` 软链指回 `releases/<旧 sha>` 后重启 |
| 支付接口异常 | 先看服务日志与 `production-config` 启动报错；**不要**随意把 `WECHAT_PARTNER_ENABLED` 关回 false（旧直连链路商家已不再提供 APIv3 密钥，回切会丢失门店收款配置） |
| 域名/证书问题 | 先 `nginx -t`、检查证书路径与 DNS；微信侧域名不可用表现为请求 403 |
