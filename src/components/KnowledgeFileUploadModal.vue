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

      <!--
        所属知识库 —— **多知识库隔离**的另一半。

        ⚠️ <b>文件归属哪个库,决定它能被哪个库的问题检索到</b>:
           传到「星球客服库」的文件,问商城的时候不会被检索出来。
        ⚠️ <b>上传途中不让改</b>:会话是按 (文件MD5, 知识库) 定位的,
           中途换库就等于传了两份(而且有一份是残的)。
      -->
      <dt class="text-gray-500">所属知识库</dt>
      <dd class="m-0">
        <a-select
          v-model:value="kbId"
          class="w-full"
          :options="kbStore.options"
          :loading="!kbStore.loaded"
          :disabled="busy"
          placeholder="选择知识库"
          aria-label="选择文件所属的知识库"
        />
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
import { combineSignals, describeError, isRetryableError } from '@/api/base.js'
import { useKnowledgeBaseStore } from '@/stores/knowledge-base.js'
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
 * ⚠️ 后端对「同一个上传会话」的唯一索引竞争已经用 {@code ON CONFLICT} 处理了
 *    (见后端 {@code AiCustomerServiceFileStorageMapper#insertSessionIfAbsent}),
 *    所以并发传片**不会**因为撞唯一索引而失败 —— 前端的重试是留给网络抖动的,
 *    不是给后端 bug 擦屁股的。
 */
const CONCURRENCY = 3

/**
 * 一片最多试几次(含第一次)
 *
 * ⚠️ <b>只对「重试有意义」的失败用得上</b> —— 网络抖一下、后端 500。
 *    「文件太大」「参数非法」这类 4xx 一次都不会重试(见 {@link uploadOneChunk})。
 */
const MAX_ATTEMPTS = 3

/** 合并最多试几次 —— 合并是最后一步,失败了就白传了,能自己扛过去就别麻烦用户 */
const MERGE_ATTEMPTS = 3

/** 重试的基准等待(ms)—— 第一次重试等这么久,之后翻倍 */
const RETRY_BASE_DELAY_MS = 600

/** 重试最多等多久(ms)—— 再往后等下去用户就放弃了 */
const RETRY_MAX_DELAY_MS = 5000

const props = defineProps({
  /** 模态框是否打开(v-model:open) */
  open: { type: Boolean, default: false },
  /** 要上传的文件(还没选就是 null) */
  file: { type: Object, default: null },
})
const emit = defineEmits(['update:open', 'done', 'busy'])

/**
 * 知识库 —— 文件归属于哪个库
 *
 * ⚠️ <b>默认跟着「客服页当前选中的库」走</b>:用户正在问「星球客服」,
 *    顺手传个 FAQ,十有八九就是要传进星球库 —— 还得再选一遍,纯属多余。
 *    (要传到别的库,在这个下拉框里改就行。)
 */
const kbStore = useKnowledgeBaseStore()

/**
 * 本次上传要落到哪个知识库
 *
 * ⚠️ <b>存一份快照,而不是直接读 store</b>:上传过程中用户可能去别处改了选择,
 *    而上传会话是按 (文件MD5, 知识库) 定位的 —— 中途换了库,
 *    「文件检查」找的会话和实际传片的会话就对不上了。
 */
const kbId = ref(null)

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

/**
 * 要不要显示进度条那一块
 *
 * <p>⚠️ <b>「有话要说」的时候也得显示</b>:取消上传之后 phase 回到 'ready'
 *    (用户还能再点「开始上传」接着传),但那句话 ——「已取消上传(后端留着已传好的
 *    分片,下次可以接着传)」—— 恰恰是这时候最该说的。
 *    只按 phase 判断的话,这句话被设进了 statusText 却**永远看不见**,
 *    用户只看到进度条消失,不知道刚才发生了什么、也不知道下次能接着传。
 */
const showProgress = computed(
  () => busy.value || phase.value === 'done' || phase.value === 'error' || !!statusText.value
)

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
 * 第 n 次重试要等多久 —— **指数退避 + 抖动**
 *
 * <p>⚠️ <b>为什么要退避</b>:失败往往意味着「后端正忙」或者「网络正堵」,
 *    立刻重试等于往正在喘气的后端上再加一脚 —— 越重试越堵、越堵越失败(惊群)。
 *    所以越往后等得越久。
 *
 * <p>⚠️ <b>为什么要加抖动</b>:好几片同时失败时(后端挂了一秒),
 *    没有抖动的话它们会在同一毫秒一起重试 —— 还是一窝蜂涌上去。
 *    一半固定、一半随机:既保证「至少等这么久」,又把这几片错开。
 *
 * @param {number} attempt 第几次重试(从 1 开始)
 * @returns {number} 毫秒
 */
const backoffDelay = (attempt) => {
  const cap = Math.min(RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), RETRY_MAX_DELAY_MS)
  return Math.round(cap * (0.5 + Math.random() * 0.5))
}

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
        // ⚠️ 知识库 ID:文件最终归属于哪个库
        kbId: kbId.value,
        signal,
      })
      uploadedBytes.value += blob.size
      percent.value = Math.min(100, Math.round((uploadedBytes.value / file.size) * 100))
      return
    } catch (e) {
      if (isAbortError(e)) throw e
      lastError = e
      // ⚠️ **不可重试的错误就别试了**:4xx 是「你的请求不对」——
      //    文件太大、参数非法、会话冲突……再试两次也是同一个结果,
      //    白白让用户多等好几秒,还把真正的原因盖住。
      //    只有网络抖动、超时、后端 5xx 才值得再试(见 isRetryableError)。
      if (!isRetryableError(e)) throw e
      if (attempt < MAX_ATTEMPTS) {
        const wait = backoffDelay(attempt)
        statusText.value = `第 ${index + 1} 片没传上去,正在重试(${attempt}/${MAX_ATTEMPTS - 1})…`
        await sleep(wait, signal)
      }
    }
  }
  throw lastError
}

/**
 * 把失败的片拼成一句能照着改的话
 *
 * <p>⚠️ <b>要说清「哪几片」和「为什么」</b>:只说「上传失败」的话,
 *    用户既不知道是哪一片、也不知道该重传还是该换个文件。
 *
 * @param {{index: number, error: unknown}[]} failures
 * @returns {string}
 */
const describeFailures = (failures) => {
  const nums = failures.map((f) => f.index + 1).join('、')
  // ⚠️ 兜底文案给「网络不通」:网络不通时 describeError 会把原文换成
  //    「…,请检查后端服务是否在运行」,给别的词就会拼出「网络不通,网络不通」。
  const reason = describeError(failures[0].error, '网络不通')
  return `第 ${nums} 片没传上去(${reason})`
}

/**
 * 并发传若干片
 *
 * ⚠️ <b>用「工作池」而不是「分批」</b>:分批(一批 Promise.all 完了再下一批)有栅栏 ——
 *    同一批里最慢的那片会把整批拖住,其他 worker 干等着;
 *    工作池是「谁空谁拿下一片」:快的传得多、慢的不拖累别人。
 *
 * ⚠️ <b>并发度要收着</b>:太多请求同时打过去,单个请求排队的时间反而会拉长整体耗时。
 *
 * ⚠️ <b>一片彻底失败就整体叫停</b>:剩下的片传上去也合并不了
 *    (后端只会报「分片还没传完」,真正的失败原因反被盖住),
 *    不如立刻停下来告诉用户「第几片没传上去、为什么」。
 *
 * @param {number[]} indices 要传的分片序号
 * @param {number} totalChunks 总分片数
 * @param {AbortSignal} userSignal 用户点的「取消上传」
 */
const uploadChunks = async (indices, totalChunks, userSignal) => {
  // ⚠️ 内部信号:有一片彻底失败时用它叫停其他 worker。
  //    用户取消走 userSignal,两者合成一个给请求用。
  const stop = new AbortController()
  const signal = combineSignals(userSignal, stop.signal)
  /** 彻底失败的片:序号 + 原因 */
  const failures = []
  let cursor = 0

  const worker = async () => {
    while (cursor < indices.length) {
      // ⚠️ 用户取消 → 抛出去(整个上传按「已取消」收场)。
      //    安静退出的话,上层会以为「传完了」,接着去调合并 —— 那就白合并了。
      if (userSignal.aborted) throw new DOMException('已取消', 'AbortError')
      // 内部叫停(别的片彻底失败了)→ 安静退出
      if (signal.aborted) return
      const index = indices[cursor]
      cursor += 1
      try {
        await uploadOneChunk(index, totalChunks, signal)
      } catch (e) {
        // 用户取消 → 往上抛(整个上传按「已取消」收场)
        if (userSignal.aborted) throw e
        // ⚠️ 是「别的片失败」把大家叫停的 → 这一片不是它自己的错,别记进失败清单
        if (stop.signal.aborted) return
        failures.push({ index, error: e })
        // 叫停其他 worker:合并不了了,别再白传
        stop.abort()
        return
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(CONCURRENCY, indices.length) },
    () => worker()
  )
  await Promise.all(workers)

  // ⚠️ 兜底:worker 恰好在两片之间退出、来不及抛的时候,这里补一刀 ——
  //    取消了就到此为止,别再往下走去合并。
  if (userSignal.aborted) throw new DOMException('已取消', 'AbortError')

  if (failures.length) {
    throw new Error(describeFailures(failures))
  }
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
    // ⚠️ 知识库 ID 一起带上:上传会话按 (文件MD5, 知识库) 定位,
    //    三步(检查 / 传片 / 合并)必须带的是同一个库
    const checked = await customerServiceApi.checkFile({ fileMd5: md5.value, kbId: kbId.value })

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
      const merged = await mergeWithRetry(md5.value, signal)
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
    const merged = await mergeWithRetry(md5.value, signal)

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
 *
 * <p>⚠️ <b>但不是什么都值得重试</b>:「分片校验不通过」说明内容本身就是错的
 *    (传漏了 / 传坏了),合并一百次还是错的 —— 那要把原因原样告诉用户,
 *    而不是让用户盯着「合并失败,正在重试…」转三圈。
 */
const mergeWithRetry = async (fileMd5, signal) => {
  let lastError = null
  for (let attempt = 1; attempt <= MERGE_ATTEMPTS; attempt++) {
    try {
      return await customerServiceApi.mergeFile({ fileMd5, kbId: kbId.value, signal })
    } catch (e) {
      if (isAbortError(e)) throw e
      lastError = e
      if (!isRetryableError(e)) throw e
      if (attempt < MERGE_ATTEMPTS) {
        statusText.value = `合并失败,正在重试(${attempt}/${MERGE_ATTEMPTS - 1})…`
        await sleep(backoffDelay(attempt), signal)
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

// 打开 → 把知识库清单拉回来,并把本次上传落到「当前选中的库」
watch(
  () => props.open,
  (open) => {
    if (!open) return
    // ⚠️ 清单是后端给的,得先拉回来才知道有哪些选项
    kbStore.loadBases()
    // ⚠️ 每次打开都重新取一次当前选择:用户在别处换了库,
    //    下次传文件就该落到新库里(而不是上一次那个)
    kbId.value = kbStore.effectiveId
  },
  { immediate: true }
)

// 忙不忙 —— 给外面(抽屉)用来禁用「上传」按钮
watch(busy, (v) => emit('busy', v), { immediate: true })
</script>
