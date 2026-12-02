<template>
  <!--
    知识库来源 —— 客服这一轮是**照着知识库**回答的，把依据摆出来。

    ⚠️ 为什么要给用户看：
       客服回答的可信度全靠「它是不是从知识库里来的」撑着。
       只给结论不给来源，用户没法判断；而来源一旦摆出来，
       「知识库里明明有答案、模型却没答全」这类问题也就藏不住了。

    ⚠️ 为什么默认收起：
       来源是**补充信息**，不是回答本身 —— 摊开会把答案顶到下面看不见
       （和思考链面板一个道理）。点一下展开。

    ⚠️ 和联网搜索的来源（SourceList.vue）不是一回事：
       那边是「查过网」的标题+链接，这边是「知识库里的哪一节」+ 有多接近。
  -->
  <div class="knowledge-list">
    <button
      type="button"
      class="knowledge-head"
      :aria-expanded="expanded"
      @click="toggle"
    >
      <!-- 箭头：展开时朝下，收起时朝右 -->
      <DownOutlined class="knowledge-caret" :class="{ 'is-folded': !expanded }" />
      <span>知识库来源（{{ sources.length }}）</span>
    </button>

    <ol v-if="expanded" class="knowledge-body">
      <li v-for="(s, i) in sources" :key="i" class="knowledge-item">
        <span class="knowledge-file">{{ s.file || '知识库' }}</span>
        <span v-if="s.heading" class="knowledge-heading">{{ s.heading }}</span>
        <span class="knowledge-distance">{{ distanceText(s) }}</span>
      </li>
    </ol>
  </div>
</template>

<script setup>
import { ref } from 'vue'

const props = defineProps({
  /**
   * 命中的知识块 —— [{file, heading, distance}]
   *
   * <p>形状由后端定（见后端 StreamPayload.knowledge），
   *    distance 是**余弦距离**（越小越像）；null = 关键词（字面）命中，没算过距离。
   */
  sources: {
    type: Array,
    default: () => [],
  },
})

/** 展开还是收起 —— 默认收起（来源是补充信息，别把答案顶下去） */
const expanded = ref(false)

const toggle = () => {
  expanded.value = !expanded.value
}

/**
 * 距离怎么显示
 *
 * ⚠️ 距离是「越小越像」，所以**不是**「相似度百分比」——
 *    直接写百分比会让人以为「距离 13% = 87% 相似」，那是两回事。
 *    干脆把原始距离摆出来，再加一句人话解释。
 */
const distanceText = (s) => {
  if (s.distance === null || s.distance === undefined) return '字面命中'
  return `距离 ${Number(s.distance).toFixed(3)}`
}
</script>

<style scoped>
.knowledge-list {
  margin-top: 6px;
}

/* 头部：一行小字，点一下展开/收起 */
.knowledge-head {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 0;
  border: none;
  background: none;
  font-size: 12px;
  line-height: 18px;
  color: #6b7280;
  cursor: pointer;
  user-select: none;
  transition: color 0.15s ease;
}

.knowledge-head:hover {
  color: #4b5563;
}

/* 箭头：展开朝下，收起朝右 */
.knowledge-caret {
  font-size: 10px;
  transition: transform 0.15s ease;
}

.knowledge-caret.is-folded {
  transform: rotate(-90deg);
}

/* 列表：左边一条竖线，和思考链面板的排版一致 */
.knowledge-body {
  margin-top: 4px;
  padding: 2px 0 2px 10px;
  border-left: 2px solid #e5e7eb;
  font-size: 13px;
  line-height: 1.7;
  list-style: none;
  counter-reset: knowledge;
}

.knowledge-item {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
}

/* 序号：用 CSS counter，不污染 DOM */
.knowledge-item::before {
  counter-increment: knowledge;
  content: counter(knowledge) '. ';
  color: #9ca3af;
}

.knowledge-file {
  color: #4b5563;
  font-weight: 500;
}

.knowledge-heading {
  color: #9ca3af;
  font-size: 12px;
  /* 小节名可能很长（面包屑），别把行撑爆 */
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 60%;
}

.knowledge-distance {
  color: #9ca3af;
  font-size: 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
</style>
