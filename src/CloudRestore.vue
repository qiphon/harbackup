<script setup lang="ts">
import { storePreferences, type BrowserPreferences } from "./browserPreferences";
import { saveHomepage } from "./homepage";
import { CloudDownload } from "@lucide/vue";
import {ref, watch} from "vue";
import {invoke} from "./diagnostics";
import {updateBookmarks, type Bookmark} from "./bookmarks";
const props = defineProps<{folder:string; bookmarksOnly?:boolean; connected?:boolean; disabled?:boolean}>();
const emit = defineEmits<{importBookmarks:[items:Bookmark[]]}>();
type Entry = {name:string;id:string;size:number;config:boolean};
type Config = {browser?:BrowserPreferences;lan_devices?:{name:string;ip:string}[];homepage?:string;lan_display_name?:string;bookmarks?:Bookmark[]};
const entries = ref<Entry[]>([]);
const selected = ref("");
const preview = ref<Config>();
const message = ref("");
const busy = ref(false);
const more = ref(false);
let offset = 0;
let revision = 0;
watch(()=>[props.folder,props.connected],()=>{
  revision++; entries.value=[]; preview.value=undefined; more.value=false; message.value="";
});
async function load(reset:boolean) {
  if (props.bookmarksOnly && !props.connected) {
    message.value="请先在设置中连接百度网盘。";
    return;
  }
  const rev=revision;
  busy.value=true;
  if(reset){offset=0;entries.value=[];preview.value=undefined;more.value=false;}
  message.value="正在查询网盘配置…";
  try {
    do {
      const page=await invoke<{files:Entry[];has_more:boolean}>("list_file_backups",{folder:props.folder,offset});
      if(rev!==revision)return;
      const files=page.files.filter(f=>f.config);
      entries.value.push(...files);
      offset+=100;
      more.value=page.has_more;
      if(files.length || offset%1000===0)break;
    } while(more.value);
    message.value=entries.value.length?"":more.value?"当前页没有配置，可继续查找。":"当前目录没有配置备份。";
  } catch(e){message.value=String(e);}
  finally{busy.value=false;}
}
async function inspect(id:string){
  const rev=revision;
  preview.value=undefined; selected.value=id;busy.value=true;message.value="正在读取配置…";
  try{
    const data=await invoke<Config>("read_cloud_config",{folder:props.folder,id});
    if(rev!==revision)return;
    preview.value=data;
    message.value="";
  }catch(e){message.value=String(e);}
  finally{busy.value=false;}
}
async function restore(){
  const data=preview.value;
  if(!data)return;
  if (props.bookmarksOnly) {
    if (props.connected && data.bookmarks?.length) {
      emit("importBookmarks", data.bookmarks);
      preview.value=undefined;
    }
    return;
  }
  busy.value=true;
  let merged=false;
  try{
    if(data.bookmarks?.length){await updateBookmarks("merge","","",data.bookmarks);merged=true;}
    if(data.lan_display_name)await invoke("restore_cloud_name",{name:data.lan_display_name});
    if(data.lan_devices?.length)await invoke("restore_lan_devices",{devices:data.lan_devices});
    if(data.browser)storePreferences(data.browser);
    if(data.homepage)saveHomepage(data.homepage);
    message.value="配置已恢复。" + (data.lan_display_name ? "局域网名称在下次开启共享时生效。" : "");
    preview.value=undefined;
    window.dispatchEvent(new Event("bookmarks-restored"));
  }catch(e){message.value=(merged?"书签已合并，其他设置未全部恢复。":"恢复失败。")+String(e);}
  finally{busy.value=false;}
}
</script>
<template>
<section class="cloud-restore">
  <button v-if="bookmarksOnly" class="import" :disabled="busy || disabled" @click="load(true)">
    <CloudDownload :size="17" />从网盘配置导入书签
  </button>
  <button v-else class="secondary" :disabled="busy" @click="load(true)">从百度网盘恢复</button>
  <small v-if="bookmarksOnly && (entries.length || more)">百度网盘 · {{folder}} · 仅导入书签</small>
  <small v-else-if="!bookmarksOnly">按备份时间从新到旧排列。网盘配置不含登录凭据。</small>
  <div v-if="entries.length" class="history">
    <div v-for="entry in entries" :key="entry.id" class="row">
      <span>{{entry.name}} · {{entry.size}} B</span>
      <button class="secondary" :disabled="busy" @click="inspect(entry.id)">预览</button>
    </div>
  </div>
  <button v-if="more" class="secondary" :disabled="busy" @click="load(false)">继续查找</button>
  <div v-if="preview" class="preview">
    <strong>备份 {{selected}}</strong>
    <p v-if="!bookmarksOnly">局域网用户名：{{preview.lan_display_name || "保持不变"}}</p>
    <p v-if="!bookmarksOnly && preview.lan_devices?.length">合并 {{preview.lan_devices.length}} 台历史设备，开启共享后自动查找，不恢复授权。</p>
    <p v-if="!bookmarksOnly && preview.browser">浏览器 UA · {{preview.browser.mode}}，小圆点 {{preview.browser.color}} · {{preview.browser.size}} px</p>
    <p v-if="!bookmarksOnly && preview.homepage">浏览器首页：{{preview.homepage}}</p>
    <p>书签：{{preview.bookmarks?.length || 0}} 条，相同网址保留本机的名称和分类。</p>
    <div class="row" v-if="(!bookmarksOnly && (preview.browser || preview.lan_display_name || preview.homepage || preview.lan_devices?.length)) || preview.bookmarks?.length">
      <button class="secondary" :disabled="busy" @click="preview=undefined">取消</button>
      <button class="primary" :disabled="busy || disabled" @click="restore">{{ bookmarksOnly ? "确认导入书签" : "确认恢复" }}</button>
    </div>
    <p v-else-if="bookmarksOnly">这份备份不含书签，请选择其他配置。</p>
    <p v-else>这份备份仅记录授权方式，没有可恢复的设置。</p>
  </div>
  <p v-if="message" role="status">{{message}}</p>
</section>
</template>

<style scoped>
.import { margin-top: 12px; color: var(--primary); }
.cloud-restore, .preview { display: flex; flex-direction: column; gap: 10px; }
.history { max-height: 40vh; overflow: auto; }
.history:empty { display: none; }
.row { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding-block: 10px; flex-wrap: wrap; }
.row + .row { border-top: 1px solid var(--border); }
small { display: block; }
</style>
