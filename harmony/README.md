# AutoBackup 鸿蒙开发版

同步 feat/multi-cloud-storage 的 a19e7fdc，共用根目录 Vue 页面、测试及 .agents/skills。DevEco Studio 打开 harmony，最低 API 12。本地页面使用原生桥，独立 ArkWeb 打开外部链接及授权页，不注入原生桥。应用标识 com.qiphon.autobackup。

## 构建

在仓库根目录用 Node 24 执行以下命令。每次修改 Vue 页面后重新生成资源。

```sh
npm ci
npm test
HARMONY_BUILD=1 npm run build -- --base ./
node harmony/bundle.mjs
cd harmony
ohpm install --all
hvigorw assembleHap --mode module -p product=default -p module=entry@default -p buildMode=release --no-daemon
```

AutoBackup CI 的 harmony-web 作业验证共享页面、鸿蒙适配测试与离线打包，保留本分支停用 HAP 自动上传的设置。按上面的命令在本地生成 HAP。默认未签名。真机调试可在 DevEco Studio 的 Project Structure → Signing Configs 配置自己的证书和设备 Profile，在本地签名，勿提交签名材料或含密码的构建配置。

## 测试与设备验收

tests/features.test.js 覆盖共享页面，tests/harmony*.test.js 验证桥接命令、定时任务、下载状态和清单资源。ArkWeb、文件选择器、网络与网盘接口采用模拟数据。下表为待执行的设备验收用例。

|场景|操作与预期|
|---|---|
|启动与导航|飞行模式冷启动，能看到本地首页。窄屏、暗色、键盘焦点正常。系统返回依次退出预览、目录、设置，再确认退出。|
|授权|输入百度应用密钥，复制验证码后打开内置浏览器授权，回到应用连接。重启恢复，断开后重启不再连接。过期后重新授权。|
|手动备份|选择文档、照片、视频、单层文件夹，取消应保留原选择。上传跨 4 MiB 的文件，断网失败后重试，下载比对 SHA-256。再次上传跳过同名文件。单文件上限 4 GiB，不支持空文件。|
|网盘|打开超过 100 项的目录并翻页，预览图片、MP3 和 MP4，检查拖动、暂停和返回。取消保存不显示成功。播放依赖百度直链和系统解码能力。|
|书签与设置|增删、分类、编辑首页、书签和设备名，备份到应用目录后重新导入。非法网址拒绝导入。|
|本地配置|导出带密码的鸿蒙配置，错误密码或取消确认不能覆盖配置。文件及最近五条历史均可恢复。该格式暂不兼容原生 Android 配置文件。|
|局域网|用其他设备生成接收链接，鸿蒙端打开发送页选择文件，接收设备核对文件。公网链接应拒绝。|
|前台备份|选择文件夹，首次检查后每小时再检查。仅 Wi-Fi 时断开网络，下一分片前应暂停。手动上传不受限制。开启移动网络后可继续，恢复默认后重新检查。更换账号或目录后停止。重启需重选。|
|照片|列表按需加载签名缩略图。进入图片浏览可缩放、拖动、切换和返回。无缩略图时仍可查看原件。|
|网页下载|选择下载链接，检查进度、中断与重试。下载完成后系统选择保存位置。取消保存后在当前会话内重试，无需再次下载。|
|浏览器|使用独立无痕窗口，拖动浮动菜单后重开检查位置。修改 UA、颜色和大小后备份与恢复，在外部网页检查无法访问 AutoBackup 原生对象。|
|局域网互传|在另一台设备开启浏览器互传，扫码或粘贴带访问码的链接，检查收发消息、上传文件和保存对方文件。重启共享后旧链接失效。|
|折叠面板与日志|折叠后重启保留状态。设置中打开系统日志，检查最近操作、错误类别与耗时，向前翻页。关闭外部网页后检查无痕 Cookie 和网站存储的清理结果，确认本地设置保留。一键清除后刷新应为空。日志仅保留本机最近 1000 条，不记录输入、文件名、地址和凭据。|
|平台差异|未接入后台常驻调度、多云同步、局域网原生发现与配对、跨设备键鼠和剪贴板、原生投屏与独立窗口、BT 引擎及应用内升级。Android TV、Windows 提权、macOS 更新等功能仅在对应平台生效。|

[华为开发者文档](https://developer.huawei.com/consumer/cn/doc/doccenter) · [命令行构建](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/ide-hvigor-commandline)
