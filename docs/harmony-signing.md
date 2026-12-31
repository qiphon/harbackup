# HarBackup 鸿蒙应用签名清单

当前仓库可以构建 **AutoBackup 未签名 HAP**。[工程配置](../harmony/build-profile.json5) 尚未声明 `app.signingConfigs`，产品 `default` 也未绑定 `signingConfig`。[GitHub Actions](../.github/workflows/harmony.yml) 使用 `release` 构建模式，产物仍是 `AutoBackup-HarmonyOS-unsigned.hap`。仓库无法确认开发者账号下是否已有证书或 Profile，申请前先查已有材料。

| 目的 | 需要准备 | 操作入口 |
| --- | --- | --- |
| 仅在自己的手机或平板上调试 | 有调试权限的华为开发者账号、已授权真机、DevEco Studio | [自动调试签名](#自动调试签名) |
| 用固定身份在本地构建 | 对应环境的密钥库、密码、别名、证书和 Profile | [手动配置工程](#手动配置工程) |
| 给已下载的 Actions 产物签名 | 匹配的签名材料、原始 HAP、JDK 和 SDK 签名工具 | [单独签名已有的 HAP](#单独签名已有的-hap) |
| 正式发布或覆盖升级 | 原有发布签名身份、发布证书及 Profile、递增的版本号、目标渠道权限 | [发布与升级](#发布与升级) |

## 先核对应用身份

| 核对项 | 当前值 |
| --- | --- |
| [应用标识](../harmony/AppScope/app.json5) | `bundleName = com.qiphon.autobackup`，`vendor = qiphon`，桌面名称 `AutoBackup` |
| [工程和产品](../harmony/build-profile.json5) | 在 DevEco Studio 打开 `harmony/`，选择 `HarmonyOS`、产品 `default`、模块目标 `entry@default` |
| [设备与入口](../harmony/entry/src/main/module.json5) | 手机、平板，最低 HarmonyOS 5.0.0（API 12），入口 `EntryAbility` |
| 版本 | 源码为 `versionName = 1.0.1`、`versionCode = 2`。Actions 打包时把 `versionCode` 改为 `GITHUB_RUN_NUMBER` |

- [ ] 在 [AppGallery Connect](https://developer.huawei.com/consumer/cn/service/josp/agc/index.html)（AGC）确认团队、应用归属和证书管理权限。手动申请 Profile 时选择对应的 HarmonyOS 应用，包名须与待签 HAP 一致。已有应用先联系原维护人确认发布密钥的保管方式。
- [ ] 调试时确认目标设备在调试 Profile 的授权范围内。手动登记设备用 **UDID**，可在 DevEco Studio 的设备信息中查看。下文 `hdc` 连接用的是目标 ID，两者用途不同。
- [ ] 检查证书和 Profile 的类型、关联关系及有效期。调试用调试证书和调试 Profile，发布用发布证书和目标渠道对应的发布 Profile。新增测试设备或更换关联证书后，重新生成并下载相应 Profile。

### 相册权限与签名 Profile

整库自动备份和局域网整库共享新增 **`ohos.permission.READ_IMAGEVIDEO`**。CI 使用的 SDK 6.1.1.280 在 `openharmony/toolchains/lib/PermissionDefinitions.json` 中将其列为 `system_basic`，授予方式为 `user_grant`，支持通过 Profile 配置。构建未签名 HAP 不能验证签名权限。

- [ ] 在 AGC 对应应用核实受限权限申请和批准范围，按真实用途说明整库备份、系统调度期间的读取、向已配对设备共享及撤销途径。普通级别应用检查调试和发布 Profile 的 ACL 是否分别覆盖 `ohos.permission.READ_IMAGEVIDEO`。权限变更后重新生成签名 Profile，确保本地签名使用新文件。
- [ ] 安装后分别测试两项主动授权入口。仅允许访问部分媒体时验证可见范围，拒绝后仍应能手选项目。检查系统撤权后不再读取整库，后台任务和对端请求均不会主动弹窗。
- [ ] 使用同一签名身份和更高的版本号验证覆盖升级。应用市场内升级还要求该应用在对应市场存在可用的新版本。

`INTERNET`、`GET_NETWORK_INFO`、`FILE_ACCESS_PERSIST`、`KEEP_BACKGROUND_RUNNING`、`GYROSCOPE` 和 `ACCELEROMETER` 在该 SDK 中均为普通级别、系统授予权限。文件夹授权、传输通知、网盘登录、后台调度、空中鼠标仍需在设备上分别验证。

## 自动调试签名

1. 按[鸿蒙构建说明](../harmony/README.md#构建)生成离线页面，执行到 `node harmony/bundle.mjs`。用 DevEco Studio 打开 `harmony/` 并同步依赖。
2. 真机开启开发者模式和 USB 调试，连接电脑并确认调试授权。在 IDE 选择该设备。
3. 进入 **File → Project Structure → Project → Signing Configs**，选择 `default`，启用 **Automatically generate signature**，登录有权限的账号并应用配置。界面名称可能随 IDE 版本变化。
4. 选择 `entry` 和调试模式，点击 Run 安装，再做[真机验收](#验签和真机验收)。自动签名由 IDE 管理调试材料，无需先手动申请整套发布材料。

## 手动配置工程

首次自管密钥时，在 DevEco Studio 的 **Build → Generate Key and CSR** 生成密钥库和证书签名请求（`.csr`）。妥善保存原密钥库、别名及两项密码。在 AGC 的证书管理中上传 CSR 申请对应类型的证书，再用该证书为本应用生成 Profile。只上传 CSR，私钥留在签名机。已有密钥时复用原密钥，避免覆盖旧文件。

在 **Signing Configs** 关闭自动生成，选择或创建一套签名方案。逐项核对下表，字段名对应 `app.signingConfigs[].material`。

| 字段 | 要填的内容 | 检查方法 |
| --- | --- | --- |
| `storeFile` | 密钥库 `.p12` 的本地路径 | 包含生成 CSR 时使用的私钥 |
| `storePassword` | 密钥库密码 | 能打开该密钥库 |
| `keyAlias` | 私钥别名 | 精确选择与证书配对的条目 |
| `keyPassword` | 该别名的私钥密码 | 能解锁私钥，勿假定与库密码相同 |
| `certpath` | AGC 签发的应用证书 `.cer` | 与上述私钥配对，注意字段中 `p` 小写 |
| `profile` | AGC 签发的 HarmonyAppProvision 文件 `.p7b` | 绑定正确的应用、证书、用途和适用设备 |
| `signAlg` | `SHA256withECDSA` | 与当前 Hvigor 工程配置规范和密钥类型一致 |

方案的 `type` 选 `HarmonyOS`，设一个明确的 `name`，例如 `localDebug`。在 **Products** 中让 `default` 的 `signingConfig` 引用完全相同的方案名。切换到发布构建时复核该绑定，仅更改 `buildMode` 不会自动选择发布证书。按[构建说明](../harmony/README.md#构建)重新打包，检查本次构建日志和 `harmony/entry/build/default/outputs/default/` 下的新产物。若日志出现 `No signingConfig found for product default`，先检查产品绑定。

> **保护签名材料**　用 IDE 填写密码，密钥库和证书放在仓库外，发布私钥和密码分别加密备份。[忽略规则](../.gitignore)覆盖了 `.p12`、`.p7b`，但没有覆盖所有证书、CSR 或签名输出。IDE 还可能修改已跟踪的 `harmony/build-profile.json5`。提交前用 `git status --short` 和 `git diff --cached --name-only` 核对，避免提交本机路径、密码密文、签名材料或设备信息。

## 单独签名已有的 HAP

这条路径无需改工程。先从可信的 Actions 运行下载 `AutoBackup-HarmonyOS-unsigned`，解压后在产物目录执行 `sha256sum -c SHA256SUMS`。也可使用本地构建的 `harmony/entry/build/default/outputs/default/entry-default-unsigned.hap`。确认包名、版本及构建用途后再签，签名不会改变这些信息。

以下 Bash 示例按本项目 SDK 6.1.1.280 编写。将 `HOS_SDK_HOME` 指向包含 `default/` 的 SDK 根目录，按本机实际位置设置 `KEYSTORE`、`APP_CERT`、`PROFILE` 三个文件路径和 `KEY_ALIAS` 别名。示例使用 Actions 解压目录作为工作目录；先确认输出路径没有需要保留的旧包。密码由工具交互读取。

```bash
SIGN_TOOL="${HOS_SDK_HOME:?}/default/openharmony/toolchains/lib/hap-sign-tool.jar"
UNSIGNED="$PWD/AutoBackup-HarmonyOS-unsigned.hap"
SIGNED="$PWD/AutoBackup-HarmonyOS-signed.hap"

java -jar "$SIGN_TOOL" sign-app -mode localSign \
  -keystoreFile "${KEYSTORE:?}" -keyAlias "${KEY_ALIAS:?}" -pwdInputMode 1 \
  -appCertFile "${APP_CERT:?}" -profileFile "${PROFILE:?}" \
  -signAlg SHA256withECDSA -compatibleVersion 12 \
  -inFile "$UNSIGNED" -outFile "$SIGNED"
```

这里的 `12` 是项目最低兼容 API。若工具版本不同，先运行 `java -jar "$SIGN_TOOL" -h` 核对参数。保留未签名原件和原摘要，签名后重新计算摘要。

## 验签和真机验收

1. 沿用上面的 `SIGN_TOOL` 和 `SIGNED`。若使用 IDE 构建，将 `SIGNED` 设为实际已签 HAP 的绝对路径。把验签导出的证书链和 Profile 存到仓库外的私有临时目录。

   ```bash
   CHECK_DIR=$(mktemp -d) &&
   java -jar "$SIGN_TOOL" verify-app -inFile "$SIGNED" \
     -outCertChain "$CHECK_DIR/chain.cer" -outProfile "$CHECK_DIR/embedded.p7b" &&
   sha256sum "$SIGNED"
   ```

   要求验签成功，并核对签名证书指纹与预期身份一致。出现 `signature not found` 时检查是否选中了未签名包。ZIP 完整性和 SHA-256 校验不能代替验签。

2. 对允许本地安装的测试包，把 SDK 的 `hdc` 加入 PATH。运行 `hdc list targets -v`，将目标设备所在行的第一列设为 `HDC_DEVICE_ID`，确认状态为 `Connected`。在仓库根目录执行以下命令，IDE 已安装同一包时跳过第一行。

   ```bash
   hdc -t "${HDC_DEVICE_ID:?}" install "$SIGNED"
   node harmony/device-smoke.mjs --device "${HDC_DEVICE_ID:?}"
   ```

   [验收脚本](../harmony/device-smoke.mjs)会启动已安装的应用，连续两次确认 `EntryAbility` 在前台就绪，可能触发已有的启动任务。另行检查首页和[设备验收用例](../harmony/README.md#测试与设备验收)。若安装失败，先查 Profile、设备授权、旧包签名和版本号。卸载可能清除备份配置和凭据，先导出并确认可恢复。

## 发布与升级

- **覆盖安装**　保持包名和可连续升级的签名身份，递增 `versionCode`。同时使用本地构建和 Actions 时，与已分发的最高版本号比较。正式发布前在保留旧版数据的测试设备上验证升级。
- **GitHub Release**　按[更新逻辑](../harmony/update.mjs)，正式 Release 的标签应与目标分支版本匹配，例如从 `release-1.0.1` 发布 `v1.0.1`，对应的 `versionName` 应高于已安装版本。优先上传 `AutoBackup-HarmonyOS-signed.hap` 或 `entry-default-signed.hap`，确认 GitHub 提供该文件的 SHA-256 摘要。应用只校验并保存文件。能否安装取决于设备和分发策略，勿公开分发含测试设备信息的调试包。
- **Actions**　现有流程无需签名 Secrets。应用按已安装版本检查对应 `release-X.Y.Z` 分支的成功构建。[原生查询](../harmony/entry/src/main/ets/pages/Updates.ets)和前端都按 `AutoBackup-HarmonyOS-unsigned` 查找产物。将来如需自动签名，另设受保护的发布作业，只签经过审核的可信构建，禁止 PR 读取发布密钥，保留现有未签名产物名称。
- **应用市场**　按 AGC 对应渠道确认应用记录、签名托管方式、发布 Profile 和上架包格式。当前工作流只产出单模块 HAP，未生成上架用的 App Pack（`.app`），也未执行提交审核。
