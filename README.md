# HarBackup · AutoBackup 鸿蒙版

使用 DevEco Studio 打开 [harmony](harmony/README.md)。此仓库使用 AutoBackup 的 Vue 界面和独立的 HarmonyOS Stage 工程，原生访问由 ArkTS 提供。手机、平板最低 API 12。

## 开发分支

从 `release-1.0.1` 开始，开发和提交使用远端版本号最高的 `release-X.Y.Z`。执行 `node scripts/release-branch.mjs` 可以查询目标分支。分支同步、推送和构建检查见[项目 Skill](.agents/skills/autobackup-ci-check/SKILL.md)。原有 `main` 保留历史代码。

## 手机与平板功能

- 多层网盘备份目录、手动备份、文件夹与相册自动备份、后台调度、断点续传和 Wi-Fi 策略。额外的百度网盘、OneDrive、WebDAV/AList 和 S3 目标在应用内同步。
- 网盘文件管理、可恢复删除与还原、历史版本、图片和视频画质选择、文本和代码预览、离线软解码、传输中心、配置备份恢复和本地诊断。
- 局域网发现与授权重连、聊天、剪贴板文字、按设备实时共享相册和目录、远程视频播放、临时网页分享、ONVIF 摄像头与 RTSP 预览、投屏、前台键鼠发送、临时遥控和空中鼠标。
- 内置无痕浏览器、分类书签、网页下载与授权自动保存、BT v1 下载和公共 DHT 节点发现、应用市场升级，以及 Release 和 Actions 更新包检查与校验。

[构建步骤、测试用例与平台差异](harmony/README.md) 列出了文件授权、前后台切换、投屏和安装限制。

## 同步来源

| 来源 | 提交 |
| --- | --- |
| 鸿蒙适配与测试 | [3b59556](https://github.com/qiphon/autobackup/commit/3b59556421ead1408c0fd66213aa7e2f552c3bb7) |
| 共享代码基线（release-1.0.1） | [3dc24d5](https://github.com/qiphon/autobackup/commit/3dc24d5610550f08739112255149a5ea7539a38d) |
| [鸿蒙四批功能适配](harmony/README.md#与-autobackup-的功能对照)（release-1.0.1） | [ceda8a6](https://github.com/qiphon/autobackup/commit/ceda8a6624025bebfe6379e2837b0ab29e7a7dfa) |

[GitHub Actions](https://github.com/qiphon/harbackup/actions/workflows/harmony.yml) 执行测试、类型检查、离线资源打包和未签名 HAP 构建。构建包须在本地使用与设备匹配的证书和 Profile 签名。请勿提交签名凭据。

[原项目说明](docs/AutoBackup.md) 记录其他平台的功能。保留原生代码供协议、组件与测试复用。原仓库的跨平台工作流存于 `.github/upstream/`，本仓库只运行鸿蒙工作流。
