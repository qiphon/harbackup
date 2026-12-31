<script setup lang="ts">
const harmony = String(import.meta.env.HARMONY) === "true";
import InlineDetails from "./InlineDetails.vue";
import { BookOpen } from "@lucide/vue";
import { ref } from "vue";
import { invoke } from "./diagnostics";
const portal = "https://pan.baidu.com/union";
const error = ref(false);
async function visit() {
  error.value = false;
  try { await invoke("open_browser", {address: portal}); }
  catch { error.value = true; }
}
</script>
<template>
  <InlineDetails class="help">
    <template #title><span class="panel-icon"><BookOpen :size="19" /></span>使用帮助 · 百度网盘权限申请</template>
    <h3>第一次连接</h3>
    <ol>
      <li>用百度账号登录百度网盘开放平台，按提示注册开发者、完成认证，在控制台创建应用。已有应用可直接进入应用详情。</li>
      <li>在应用权限中确认文件列表、文件信息、下载、上传和文件管理能力。若需申请，说明自用备份、浏览和原文件播放用途，按页面要求提交审核。能否访问根目录以百度实际开放范围为准。</li>
      <li>在控制台查看 App Key 和 Secret Key，填入「百度网盘」面板的连接表单。网盘备份目录以「我的应用数据」下的产品名开头，可填 autobackup/aaa。配置、文件和相册备份会自动创建缺少的目录。密钥为明文输入，请勿分享截图或授权码。</li>
      <li>点「获取设备授权码」→「复制验证码并打开授权页」，在应用内浏览器登录要备份的账号，粘贴验证码并同意授权。退出浏览器返回，等待顶部显示「网盘已连接」。设备码模式无需填写回调网址。</li>
    </ol>
    <button @click="visit">打开百度网盘开放平台 ↗</button>
    <p>{{ error ? "请复制到浏览器打开 " : "" }}https://pan.baidu.com/union</p>
    <h3>浏览和下载</h3>
    <p>点「网盘」进入全部文件。点文件夹进入，左上角返回上一级，列表底部可加载更多。点图片预览，点音频或视频即可边缓冲边播放，也可以拖动进度或选择倍速。缓冲超时后，点「重试播放」重新获取链接。在线播放不会保存完整副本。按系统返回键会先关闭预览，再逐级返回上级目录，到根目录后会提示确认退出。点「下载」保存原件，鸿蒙和 Android 下载后选择保存位置。</p>
    <p>点文件夹加号新建目录。点文件或文件夹旁的「更多操作」可复制、移动、重命名或删除。复制和移动时进入目标文件夹再确认。同目录复制可以修改副本名，同名项目不会被覆盖。</p>
    <p>网络较慢时，可将「视频画质」选为「流畅 480p」，将「图片画质」选为「快速缩略图」。若网盘不提供相应预览，会尝试原画或原图。TXT、JSON、源代码等文本可查看前 1 MiB，可切换自动换行，完整的小型 JSON 可格式化。</p>
    <p>若只能看到部分文件，请核对账号、应用权限和授权范围。权限变更后请先妥善保存密钥，再断开并重新授权。断开会清除本机密钥和令牌。预览原画可能增加流量，设备不支持的格式请下载后用本机播放器打开。</p>
    <h3>备份与恢复</h3>
    <p v-if="harmony">可手选文件夹、照片和视频，也可授权自动备份整库图片、视频或两者。默认仅用 Wi-Fi 自动备份。主网盘约每小时检查，实际唤醒时间由系统决定。进度通知可停止本次备份，点「立即检查」可提前恢复。额外的百度网盘、WebDAV、OneDrive 和 S3 目标在应用内检查时同步。手动备份不限制网络。</p>
    <p v-else>Mac 连接网盘后，在「文件备份」点「选择文件夹」，核对本机和网盘路径，再点「开启自动备份」。应用运行期间每小时检查，退出后暂停，重新打开后补查。断开连接会清除本机的文件夹选择和上传记录。</p>
    <p v-if="!harmony">Android 在「相册备份」授予照片或文件夹访问权限，勾选范围后扫描并上传，也可单独选择文件。开启自动备份并允许后台运行，系统会按约一小时的间隔调度。设置中可恢复本地配置，连接后可预览并恢复云端配置。云端配置不含登录凭据。</p>
    <p v-if="harmony">同名文件修改后会保留新旧版本。在「网盘备份」中进入分类，点「历史版本」下载旧文件。初次升级可能补传没有内容指纹的旧文件。</p>
    <p v-if="harmony">「可恢复删除」会在网盘原目录中重命名文件，保留内容和占用空间。找到标记为「已回收」的文件，点「还原」即可恢复原名。同名冲突时请先处理已有文件。「直接删除」无法在应用内还原。</p>
    <h3>局域网摄像头</h3>
    <p>在「局域网互传 → 局域网摄像头」点「搜索摄像头」。选择已开启 ONVIF 的设备，核对 IP 后按需填写账号和密码，点「播放」。若组播不可用，可手动输入摄像头的 ONVIF 服务地址或 RTSP 视频流地址。建议使用 H.264 子码流。</p>
    <h3>其他功能</h3>
    <p v-if="harmony">开启局域网共享，可扫码配对、收发文件与文字，或粘贴其他设备的浏览器互传链接。可分别向已配对的设备共享相册、文件夹或手选文件。对方授权后可在前台使用触控板、键盘和临时遥控。切换应用会停止控制。</p>
    <p v-if="harmony">网页中点击浮动按钮可刷新、管理书签或关闭浏览器。在「网页下载」可授权自动保存。应用市场升级需要已上架的匹配版本，下载的未签名 HAP 需先签名。</p>
    <p v-else>同一局域网内打开「局域网互传」，设置用户名、发现并配对设备，按需开启共享。点「浏览器」使用浮动菜单修改网址或管理书签。更新前可在设置中检查升级。</p>
  </InlineDetails>
</template>

<style scoped>
.help { padding-block: 0; }
.help :deep(.inline-title) { font-size: 16px; min-height: 66px; gap: 12px; }
h3 { margin-block: 16px 8px; }
ol { padding-left: 20px; color: var(--muted-foreground); font-size: 14px; }
li, p { margin-block: 8px; }
p:last-child { margin-bottom: 20px; }
</style>
