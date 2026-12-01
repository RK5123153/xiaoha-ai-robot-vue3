<template>
  <!--
    知识库文件的上传模态框 —— **大文件分片上传**的全过程都关在这儿。

    ⚠️ <b>为什么要有这么一整个模态框</b>:上传一个文件要经历
       「算 MD5 → 查一下要不要传 → 传 N 片 → 合并」四步,中间还有**进度**、
       **秒传**、**断点续传**、**取消**。这些反馈塞不进一个「上传成功」的轻提示里 ——
       用户得看得见「传了多少」「为什么不用传」「怎么接着传」。

    ⚠️ <b>为什么先算 MD5 再传</b>:后端的「秒传 / 断点续传」全都以文件 MD5 为钥匙。
       前端不算 MD5,这两条路就整条用不上 —— 用户每次都得把同一个文件重传一遍。

    ⚠️ <b>MD5 是分片读的</b>:几百 MB 的文件一次读进内存会把页面搞崩(见 utils/file-md5.js)。
  -->
  <a-modal
    :open="open"
    title="上传问答文件"
    :footer="null"
    :width="560"
    :mask-closable="!busy"
    @cancel="close"
  >
    <!-- 文件信息 -->
    <dl class="m-0 grid grid-cols-[6rem_1fr] gap-x-3 gap-y-2 text-sm">
      <dt class="text-gray-500">文件名</dt>
      <dd class="m-0 break-all text-gray-800">{{ file?.name || '—' }}</dd>

      <dt class="text-gray-500">文件大小</dt>
      <dd class="m-0 text-gray-800">{{ sizeText }}</dd>

      <dt class="text-gray-500">文件 MD5</dt>
      <dd class="m-0">
        <!-- 算 MD5 要把整个文件过一遍,大文件要几秒 —— 别让用户以为界面卡死了 -->
        <a-spin v-if="phase === 'hashing'" size="small" />
        <span v-else-if="md5" class="break-all font-mono text-gray-800">{{ md5 }}</span>
        <span v-else class="text-gray-400">—</span>
        <span v-if="phase === 'hashing'" class="ml-2 text-xs text-gray-500">
          计算中 {{ hashPercent }}%
        </span>
      </dd>
    </dl>

    <!-- 上传进度 -->
    <div v-if="showProgress" class="mt-4">
      <a-progress
        :percent="percent"
        :status="progressStatus"
        :stroke-color="{ '0%': '#108ee9', '100%': '#87d068' }"
      />
      <a-alert :message="statusText" :type="alertType" show-icon class="mt-3" />
    </div>

    <!-- 按钮 -->
    <div class="mt-5 flex justify-end gap-2">
      <a-button v-if="phase === 'ready'" @click="close">取消</a-button>

      <a-button v-if="busy" danger @click="cancelUpload">取消上传</a-button>

      <a-button v-if="phase === 'error'" @click="close">关闭</a-button>

      <a-button
        v-if="phase === 'error'"
        type="primary"
        @click="startUpload"
      >
        重试
      </a-button>

      <a-button
        v-if="phase === 'done'"
        type="primary"
        @click="close"
      >
        完成
      </a-button>

      <a-button
        v-if="phase === 'ready'"
        type="primary"
        :loading="phase === 'checking'"
        @click="startUpload"
      >
        <template #icon><UploadOutlined /></template>
        开始上传
      </a-button>
    </div>

    <p class="mt-3 mb-0 text-xs text-gray-400">
      传一样的文件时,后端会直接跳过上传(秒传);传一半断了,下次接着传剩下的那几片。
    </p>
  </a-modal>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { customerServiceApi } from '@/api/customer-service.js'
import { describeError } from '@/api/base.js'
import { calculateFileMd5, formatFileSize, isAbortError } from '@/utils/file-md5.js'

/**
 * 一片多大(字节)
 *
 * ⚠️ <b>必须小于后端的两个上限</b>:容器层的 {@code max-file-size}(12MB)
 *    和应用层的 {@code max-file-size}(10MB)。2MB 离两个上限都很远,
 *    慢一点的网也不会因为单片太大而超时。
 */
const CHUNK_SIZE = 2 * 1024 * 1024

/**
 * 同时传几片
 *
 * ⚠️ <b>别开太大</b>:后端对同一个上传会话的并发写入有上限,而且并发太高时
 *    单个请求的排队时间反而会拉长整体耗时 —— 3 片是个稳妥值。
 * ⚠️ 后端是支持分片并行上传的(它按「分片序号」排序合并,和到达顺序无关)。
 */
const CONCURRENCY = 3

/** 一片最多试几次(网络抖一下不该让整个上传失败) */
const MAX_ATTEMPTS = 3

/** 合并最多试几次 —— 合并是最后一步,失败了就白传了,能自己扛过去就别麻烦用户 */
const MERGE_ATTEMPTS = 3

/** 重试之间等多久(毫秒)—— 越往后等得越久,免得把后端压死 */
const RETRY_DELAY_MS = 800

const props = defineProps({
  /** 模态框是否打开(v-model:open) */
  open: { type: Boolean, default: false },
  /** 要上传的文件(还没选就是 null) */
  file: { type: Object, default: null },
})
const emit = defineEmits(['update:open', 'done', 'busy'])

/**
 * 当前处在哪一步
 *
 * hashing(算 MD5) → ready(等着用户点开始) → checking(查要不要传)
 * → uploading(传片) → merging(合并) → done / error
 */
const phase = ref('idle')
/** 文件 MD5 */
const md5 = ref('')
/** 算 MD5 的进度(0~100) */
const hashPercent = ref(0)
/** 上传进度(0~100) */
const percent = ref(0)
/** 已经传出去的字节 */
const uploadedBytes = ref(0)
/** 状态说明(给用户看的一句话) */
const statusText = ref('')
/** 失败原因 */
const errorText = ref('')

/** 算 MD5 的取消信号 */
let hashController = null
/** 上传的取消信号 */
let uploadController = null
/** 同一个文件算过的 MD5 —— 开了又关、关了又开时不用重算 */
let md5Cache = { file: null, md5: '' }
/** 正在算 MD5 的那个文件(用来挡住重复触发) */
let hashingFile = null

/** 文件大小(人话) */
const sizeText = computed(() => (props.file ? formatFileSize(props.file.size) : '—'))

/** 正在忙吗(忙的时候不给随便关) */
const busy = computed(() => ['checking', 'uploading', 'merging'].includes(phase.value))

/** 要不要显示进度条那一块 */
const showProgress = computed(() => busy.value || phase.value === 'done' || phase.value === 'error')

/** 进度条的状态 */
const progressStatus = computed(() => {
  if (phase.value === 'done') return 'success'
  if (phase.value === 'error') return 'exception'
  return 'active'
})

/**
 * 提示框的类型
 *
 * <p>⚠️ <b>合并阶段必须是蓝色(info),不能是绿色</b>:绿色(success)会让人以为
 * 「上传已经成功了」—— 其实那会儿分片才刚传完、正在拼文件,
 * 文件<b>还没进知识库</b>。只有真的合并完了(phase=done)才配绿色。
 */
const alertType = computed(() => {
  if (phase.value === 'done') return 'success'
  if (phase.value === 'error') return 'error'
  return 'info'
})

/**
 * 把「上一次任务」的痕迹清干净
 *
 * <p>⚠️ <b>换文件(或者把同一个文件重新打开模态框)时必须清</b>:
 * 上一个任务传完了,进度条停在 100%、提示写着「上传完成」——
 * 这时候再选一个文件,模态框里<b>先显示的还是上一次的进度</b>,
 * 用户看着像「还没点开始上传,就已经传完了」。
 * 所以每次重新开始(算 MD5 之前)都把进度、状态文案清成初始值。
 */
const resetProgress = () => {
  percent.value = 0
  uploadedBytes.value = 0
  statusText.value = ''
  errorText.value = ''
}

/**
 * 算 MD5
 *
 * @param {File} file
 */
const startHashing = async (file) => {
  if (!file) return
  // ⚠️ 先把上一个任务的进度清干净 —— 见 resetProgress 的说明
  resetProgress()
  // ⚠️ 同一个文件正在算就别再起一遍:
  //    「选了文件」和「模态框打开」是两个独立的 watcher,选文件时两个都会触发 ——
  //    不挡一下就会把刚起头的那次掐掉重来(大文件白等一遍)。
  if (hashingFile === file && phase.value === 'hashing') return
  // 同一个文件算过了 —— 直接用,别让用户再等一遍
  if (md5Cache.file === file && md5Cache.md5) {
    md5.value = md5Cache.md5
    phase.value = 'ready'
    return
  }
  hashingFile = file
  hashController?.abort()
  hashController = new AbortController()
  phase.value = 'hashing'
  hashPercent.value = 0
  md5.value = ''
  errorText.value = ''
  try {
    const digest = await calculateFileMd5(file, {
      signal: hashController.signal,
      onProgress: (ratio) => {
        hashPercent.value = Math.round(ratio * 100)
      },
    })
    md5.value = digest
    md5Cache = { file, md5: digest }
    phase.value = 'ready'
  } catch (e) {
    if (isAbortError(e)) return
    phase.value = 'error'
    errorText.value = describeError(e, '计算文件 MD5 失败')
    statusText.value = errorText.value
  }
}

/**
 * 等一会儿(可被取消)
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('已取消', 'AbortError'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException('已取消', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

/**
 * 传一片(带重试)
 *
 * @param {number} index 分片序号(从 0 开始)
 * @param {number} totalChunks 总分片数
 * @param {AbortSignal} signal 取消信号
 */
const uploadOneChunk = async (index, totalChunks, signal) => {
  const file = props.file
  const start = index * CHUNK_SIZE
  const end = Math.min(start + CHUNK_SIZE, file.size)
  // ⚠️ slice 只是**引用**原文件的那一段,不会真的复制一份数据到内存
  const blob = file.slice(start, end)

  let lastError = null
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await customerServiceApi.uploadChunk({
        file: blob,
        fileMd5: md5.value,
        chunkNumber: index,
        totalChunks,
        fileSize: file.size,
        chunkSize: CHUNK_SIZE,
        fileName: file.name,
        signal,
      })
      uploadedBytes.value += blob.size
      percent.value = Math.min(100, Math.round((uploadedBytes.value / file.size) * 100))
      return
    } catch (e) {
      if (isAbortError(e)) throw e
      lastError = e
      if (attempt < MAX_ATTEMPTS) {
        statusText.value = `第 ${index + 1} 片没传上去,正在重试(${attempt}/${MAX_ATTEMPTS - 1})…`
        await sleep(RETRY_DELAY_MS * attempt, signal)
      }
    }
  }
  throw lastError
}

/**
 * 并发传若干片
 *
 * ⚠️ <b>并发度要收着</b>:太多请求同时打过去,单个请求排队的时间反而会拉长整体耗时。
 *
 * @param {number[]} indices 要传的分片序号
 * @param {number} totalChunks 总分片数
 * @param {AbortSignal} signal 取消信号
 */
const uploadChunks = async (indices, totalChunks, signal) => {
  let cursor = 0
  const worker = async () => {
    while (cursor < indices.length) {
      if (signal.aborted) throw new DOMException('已取消', 'AbortError')
      const index = indices[cursor]
      cursor += 1
      await uploadOneChunk(index, totalChunks, signal)
    }
  }
  const workers = Array.from(
    { length: Math.min(CONCURRENCY, indices.length) },
    () => worker()
  )
  await Promise.all(workers)
}

/**
 * 开始上传 —— 查一下要不要传 → 传片 → 合并
 */
const startUpload = async () => {
  const file = props.file
  if (!file || !md5.value) return

  uploadController?.abort()
  uploadController = new AbortController()
  const { signal } = uploadController

  errorText.value = ''
  uploadedBytes.value = 0
  percent.value = 0

  try {
    // ── 1. 查一下:这个内容是不是已经传过了 ──────────────────────
    phase.value = 'checking'
    statusText.value = '检查文件是否已存在…'
    const checked = await customerServiceApi.checkFile({ fileMd5: md5.value })

    const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE))
    // ⚠️ 断点续传:后端记着「这个会话一共多少片」。
    //    对不上说明上一次是用别的切片大小传的 —— 接着传会拼出一份坏文件,
    //    与其传完再被后端校验出来,不如现在就说清楚。
    if (checked.totalChunks && checked.totalChunks !== totalChunks) {
      throw new Error(
        `上一次上传用的是 ${checked.totalChunks} 片(现在算出来是 ${totalChunks} 片),接不上,等这次上传过期后重试`
      )
    }

    // ⚠️ **「分片都传齐了、只差合并」—— 不是秒传!**
    //    上一次上传在「传完最后一片」和「调合并」之间被打断(刷新页面/断网),
    //    就会留下这样一个会话:片全在,但文件**还没进知识库**。
    //    这里要是当成秒传直接收工,文件就永远进不去知识库 ——
    //    用户看到的是「上传成功了,列表里却查不到」。
    //    正确做法:直接去调合并接口(合并是幂等的,调多少次都安全)。
    if (checked.needMerge) {
      phase.value = 'merging'
      statusText.value = '分片已传齐,正在合并…'
      const merged = await mergeWithRetry(md5.value)
      phase.value = 'done'
      percent.value = 100
      statusText.value = merged.duplicated
        ? '上传完成(内容已存在,复用了库里那份)'
        : '上传完成,正在切分并向量化'
      emit('done')
      return
    }

    // 秒传:内容已经在知识库里了,一个字节都不用传
    if (checked.exists && !checked.needUpload) {
      phase.value = 'done'
      percent.value = 100
      statusText.value = '文件已存在,秒传完成(没有上传任何内容)'
      emit('done')
      return
    }

    // 已经传好的片(断点续传)
    const done = new Set(checked.exists ? checked.uploadedChunks || [] : [])
    const pending = []
    for (let i = 0; i < totalChunks; i++) {
      if (!done.has(i)) pending.push(i)
    }
    // 已经传掉的字节(进度条要从这儿接着走,不是从 0)
    for (const i of done) {
      const start = i * CHUNK_SIZE
      uploadedBytes.value += Math.min(CHUNK_SIZE, file.size - start)
    }
    percent.value = Math.round((uploadedBytes.value / file.size) * 100)

    // ── 2. 传片 ────────────────────────────────────────────────
    phase.value = 'uploading'
    statusText.value = done.size
      ? `接着上次继续传(已传 ${done.size}/${totalChunks} 片)…`
      : `开始上传分片…(共 ${totalChunks} 片)`
    await uploadChunks(pending, totalChunks, signal)

    // ── 3. 合并 ────────────────────────────────────────────────
    phase.value = 'merging'
    statusText.value = '正在合并分片…'
    const merged = await mergeWithRetry(md5.value)

    phase.value = 'done'
    percent.value = 100
    statusText.value = merged.duplicated
      ? '上传完成(内容已存在,复用了库里那份)'
      : '上传完成,正在切分并向量化'
    emit('done')
  } catch (e) {
    if (isAbortError(e)) {
      phase.value = 'ready'
      statusText.value = '已取消上传(后端留着已传好的分片,下次可以接着传)'
      return
    }
    phase.value = 'error'
    errorText.value = describeError(e, '上传失败')
    statusText.value = errorText.value
  }
}

/**
 * 调合并接口,失败自动重试。
 *
 * <p>⚠️ <b>为什么要重试</b>:合并是整条链路的最后一步,前面几十秒的分片全靠它收尾。
 * 网络抖一下、代理 502 一下,整个上传就白干了 —— 而片其实都还在后端,
 * 用户重新选一次文件就能接着传(断点续传)。能自己扛过去的就别麻烦用户。
 *
 * <p>⚠️ <b>重试是安全的</b>:合并接口是**幂等**的 —— 同一个 MD5 合并两次,
 * 返回的是同一条记录,不会拼出第二个文件、也不会向量化两遍。
 */
const mergeWithRetry = async (fileMd5) => {
  let lastError = null
  for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt++) {
    try {
      return await customerServiceApi.mergeFile({ fileMd5 })
    } catch (e) {
      lastError = e
      if (attempt < MERGE_ATTEMPTS) {
        statusText.value = `合并失败,正在重试(${attempt}/${MERGE_ATTEMPTS - 1})…`
        await sleep(RETRY_DELAY_MS * attempt)
      }
    }
  }
  throw lastError
}

/** 取消上传 */
const cancelUpload = () => {
  uploadController?.abort()
}

/** 关闭模态框 */
const close = () => {
  // ⚠️ 关掉的时候把在跑的活停掉 —— 不然它还在后台偷偷传,
  //    用户以为已经结束了,列表却又开始刷新。
  hashController?.abort()
  uploadController?.abort()
  emit('update:open', false)
}

// 打开 / 换文件 → 重新算 MD5
watch(
  () => props.file,
  (file) => {
    if (props.open && file) startHashing(file)
  },
  { immediate: true }
)

// 关掉 → 停掉在跑的活
watch(
  () => props.open,
  (open) => {
    if (open && props.file) startHashing(props.file)
    else {
      hashController?.abort()
      uploadController?.abort()
    }
  }
)

// 忙不忙 —— 给外面(抽屉)用来禁用「上传」按钮
watch(busy, (v) => emit('busy', v), { immediate: true })
</script>
