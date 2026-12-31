# HarBackup 仓库协作

修改共享界面或鸿蒙适配时，补充对应的回归测试。运行 `npm test`、`HARMONY_BUILD=1 npm run build -- --base ./` 和 `node harmony/bundle.mjs`。使用 DevEco 的 hvigorw 验证 HAP。

## 开发分支

开始开发前按[选择开发分支](.agents/skills/autobackup-ci-check/SKILL.md#选择开发分支)核实远端，在版本号最高的 `release-X.Y.Z` 上同步、开发、提交和推送。首次迁移使用 `release-1.0.1`。云环境检出的 `work` 和旧 `main` 不能代替开发分支。

## 多 Agent 协作

小型、独立的改动由主 Agent 直接完成。大型需求、复杂缺陷、跨模块功能同步和代码审查默认按 [多 Agent 协作流程](.agents/skills/autobackup-multi-agent/SKILL.md) 分工。并发能力不足时分批或串行执行。

多 Agent 开发时，主 Agent 先同步开发分支，划分互不重叠的修改范围，并行处理可独立完成的工作，再安排未参与实现的 Agent 只读审查。纯审查任务保持当前分支、工作区和审查目标不变。

子 Agent 只在分配范围内工作，向主 Agent 交回改动和验证结果。禁止子 Agent 切换分支、暂存、提交、推送或调度 CI 检查。主 Agent 统一整合、验证和交付。

## 完成任务后自动推送

凡是修改本仓库代码、测试、配置、文档或 Skill 的任务，完成并验证后都由主 Agent 执行[自动提交、推送与构建检查](.agents/skills/autobackup-ci-check/SKILL.md)。默认自动提交并推送本次改动到选定的远端 release 分支，无需再次确认。用户另有分支或交付要求时，以当次指示为准。推送后核对远端提交，检查本仓库 `harmony.yml` 对应提交的测试和打包结果。

## 界面开发

所有页面、组件和样式修改先阅读 [shadcn-ui](.agents/skills/shadcn-ui/SKILL.md)。项目使用 Vue 3，沿用现有原生控件与 Lucide 图标，在 src/theme.css 中维护语义颜色、控件和焦点样式。页面布局写在各 Vue 文件中。检查浅色、暗色、手机窄屏与键盘操作。

技能来自 [google-labs-code/stitch-skills](https://github.com/google-labs-code/stitch-skills/tree/953d8f86cb1d19517afc93350e376b56778ee73e/plugins/stitch-build/skills/shadcn-ui)，按 Apache-2.0 分发。目录中的 React 示例仅作参考。

## 设备验证码授权

所有涉及百度网盘、OneDrive 或类似验证码授权的入口，先阅读并遵循 [设备验证码授权交互规范](.agents/skills/autobackup-device-auth/SKILL.md)：先提示复制验证码，再打开应用内浏览器，授权后返回原页面并继续原有授权流程。
