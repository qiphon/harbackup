<script setup lang="ts">
import { ChevronDown } from "@lucide/vue";
import { television } from "./tvNavigation";
</script>

<template>
  <component :is="television ? 'section' : 'details'" class="inline-details">
    <component :is="television ? 'h3' : 'summary'" class="inline-title">
      <slot name="title" />
      <ChevronDown v-if="!television" class="panel-chevron" :size="17" aria-hidden="true" />
    </component>
    <slot />
  </component>
</template>
