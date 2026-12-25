<script setup lang="ts">
import { computed, ref, useId, type Component } from "vue";
import { ChevronDown } from "@lucide/vue";
import { television } from "./tvNavigation";

const props = defineProps<{
  name: string;
  label: string;
  icon: Component;
  hint?: string;
  note?: string;
  collapsed?: boolean;
  pinned?: boolean;
  bare?: boolean;
}>();
const id = useId();
const key = "autobackup.panel." + props.name;

function initial() {
  try {
    const value = localStorage.getItem(key);
    if (value === "open" || value === "closed") return value === "open";
  } catch { /* Storage may be unavailable in a webview. */ }
  // Platform-specific defaults can arrive asynchronously, after mount.
  return undefined;
}
const preferred = ref(initial());
const fixed = computed(() => television.value || props.pinned || props.bare);
const expanded = computed(() => fixed.value || (preferred.value ?? !props.collapsed));
function toggle() {
  if (fixed.value) return;
  preferred.value = !expanded.value;
  try { localStorage.setItem(key, preferred.value ? "open" : "closed"); } catch { /* Session only. */ }
}
// Navigation should reveal a destination without overwriting the saved preference.
function reveal() { preferred.value = true; }
defineExpose({ reveal, expanded });
</script>

<template>
  <section :data-panel="name" class="feature-panel" :class="{ 'panel-bare': bare }"
    :aria-labelledby="bare ? undefined : id" @reveal-panel="reveal">
    <h2 v-if="!bare" class="panel-title">
      <component :is="fixed ? 'span' : 'button'" class="panel-heading"
        :type="fixed ? undefined : 'button'" :aria-expanded="fixed ? undefined : expanded"
        :aria-controls="fixed ? undefined : id + '-body'" @click="toggle">
        <span class="panel-icon"><component :is="icon" :size="19" aria-hidden="true" /></span>
        <span class="panel-label"><span :id="id">{{ label }}</span><small v-if="hint && !expanded">{{ hint }}</small></span>
        <span v-if="note" class="panel-note" aria-live="polite">{{ note }}</span>
        <ChevronDown v-if="!fixed" class="panel-chevron" :size="18" aria-hidden="true" />
      </component>
    </h2>
    <div v-show="expanded" :id="id + '-body'" class="panel-content"><slot :expanded="expanded" /></div>
  </section>
</template>
