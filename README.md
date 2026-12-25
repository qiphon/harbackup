# HarBackup · AutoBackup 鸿蒙版

使用 DevEco Studio 打开 [harmony](harmony/README.md)。此仓库使用 AutoBackup 的 Vue 界面和独立的 HarmonyOS Stage 工程，原生访问由 ArkTS 提供。手机、平板最低 API 12。

## 同步来源

| 来源 | 提交 |
| --- | --- |
| 鸿蒙适配与测试 | [3b59556](https://github.com/qiphon/autobackup/commit/3b59556421ead1408c0fd66213aa7e2f552c3bb7) |
| 共享功能、协议与跨平台实现 | [ae036a2](https://github.com/qiphon/autobackup/commit/ae036a2d378984552ae255283983c2568eeb1bc8) |

[GitHub Actions](https://github.com/qiphon/harbackup/actions/workflows/harmony.yml) 执行测试、类型检查、离线资源打包和未签名 HAP 构建。构建包须在本地使用与设备匹配的证书和 Profile 签名。请勿提交签名凭据。

[原项目说明](docs/AutoBackup.md) 记录其他平台的功能。保留原生代码供协议、组件与测试复用。原仓库的跨平台工作流存于 `.github/upstream/`，本仓库只运行鸿蒙工作流。
