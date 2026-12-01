/**
 * 接口层地基 —— **整个前端只有这一处知道后端在哪**
 *
 * <p>URL 收在这儿的原因:组件里不出现任何后端地址,
 *    后端换路径 / 换部署地址只改这一处。
 *
 * <p><b>后端地址怎么定</b>:
 * <ul>
 *   <li><b>默认 '/api'</b> —— 走**同源**。
 *       开发时 vite 代理把 /api 转发到后端并去掉前缀(vite.config.ts),
 *       生产时用 nginx 做同样的事。
 *       <br>前后端同源 → 不用处理跨域,也不用在包里写死某个域名。</li>
 *   <li><b>后端在别的域名</b> —— 构建时给一个环境变量:
 *       <pre>VITE_API_BASE=https://api.example.com npm run build</pre>
 *       这时候这个值就是后端的完整前缀(不再带 /api)。</li>
 * </ul>
 *
 * <p>⚠️ 别再用 axios:这个项目最核心的流式对话(/chat/completion 的 SSE)
 *    axios 根本不支持 —— 它会把整个响应读完才给你,流式就没了。
 *    那条链路只能用 fetch + ReadableStream,于是等于项目里同时存在两套 HTTP 栈。
 *    原生 fetch 把这几个坑填掉就够:超时(见下)、错误信息翻译、信封拆解。
 */

/** 后端地址前缀 */
export const API_BASE = import.meta.env.VITE_API_BASE || '/api'

/** 普通请求的超时(ms) */
const REQUEST_TIMEOUT = 30000

/** 超时用的中止原因(用它把「超时」和「用户主动取消」分开) */
const TIMEOUT_REASON = '__request_timeout__'

/**
 * 接口错误 —— **带 HTTP 状态码和后端业务码**。
 *
 * <p>为什么不能只是个普通 Error:**「这个错误重试有没有意义」只能靠状态码判断**。
 *    <ul>
 *      <li>4xx(参数非法、文件太大、会话冲突)—— 你的请求不对,
 *          再发一百次还是同一个结果:不该重试,该告诉你哪儿不对;</li>
 *      <li>5xx / 网络失败 / 超时 —— 服务端自己抖了一下,
 *          同样的请求再来一次,结果可能就对了:值得退避后重试。</li>
 *    </ul>
 *    一个光有 message 的 Error 分不出这两者,于是要么一律重试(白等好几秒,
 *    还把真正的原因盖住),要么一律不重试(网络抖一下就前功尽弃)。
 *    见 {@link isRetryableError}。
 *
 * <p>⚠️ 状态码放在 {@code status} 上 —— 和项目里已有的约定一致(见 api/tts.js)。
 */
export class ApiError extends Error {
  /**
   * @param {string} message 给人看的原因
   * @param {object} [options]
   * @param {number} [options.status] HTTP 状态码;0 = 压根没拿到响应(网络层失败)
   * @param {string} [options.errorCode] 后端业务异常码(比如 "20016")
   * @param {boolean} [options.timeout] 是不是超时掐断的
   * @param {unknown} [options.cause] 原始异常
   */
  constructor(message, { status = 0, errorCode = '', timeout = false, cause } = {}) {
    super(message)
    this.name = 'ApiError'
    /** HTTP 状态码;0 = 请求没拿到响应 */
    this.status = status
    /** 后端业务异常码;没有就是空串 */
    this.errorCode = errorCode
    /** 是不是超时 */
    this.timeout = timeout
    if (cause) this.cause = cause
  }
}

/**
 * 这个错误值得再试一次吗
 *
 * <p>⚠️ <b>别一律重试</b>:4xx 是「你的请求不对」,再试一百次也是同一个结果 ——
 *    白白让用户干等好几秒,还把真正的原因盖住了。
 *    值得重试的只有「同样的请求再来一次,结果可能不同」的那些:
 *    网络抖动、超时、5xx(服务端自己出问题的码 —— 后端给 500 的那些)。
 *
 * @param {unknown} e
 * @returns {boolean}
 */
export const isRetryableError = (e) => {
  if (!e) return false
  // 用户主动取消:那不是失败,别重试
  if (e.name === 'AbortError') return false
  // 不是接口错误(编程错误之类)→ 不确定就别重试
  if (!(e instanceof ApiError)) return false
  if (e.timeout) return true
  // 没拿到响应 = 网络层失败(后端没起来 / 代理断了)→ 值得再试
  if (!e.status) return true
  // 408 请求超时 / 429 太多请求 —— 都值得退避后重试
  if (e.status === 408 || e.status === 429) return true
  return e.status >= 500
}

/**
 * 把多个 AbortSignal 合成一个
 *
 * <p>⚠️ 不用 AbortSignal.any():Safari 17.4 以下没有,
 *    而国内不少 App 的内嵌 WebView 还停在旧内核上。
 *
 * @param {...(AbortSignal|undefined|null)} signals
 * @returns {AbortSignal|undefined}
 */
export const combineSignals = (...signals) => {
  const list = signals.filter(Boolean)
  if (!list.length) return undefined
  if (list.length === 1) return list[0]

  const controller = new AbortController()
  for (const s of list) {
    if (s.aborted) {
      controller.abort(s.reason)
      break
    }
    s.addEventListener('abort', () => controller.abort(s.reason), { once: true })
  }
  return controller.signal
}

/**
 * fetch + 超时
 *
 * <p>⚠️ fetch **默认没有超时**:后端挂住的话请求永远不回来,
 *    页面上的「发送中」会一直灰着,用户除了刷新没别的办法。
 *    所以每个请求都套一个定时器,到点自己掐断。
 *
 * @param {string} url
 * @param {object} [options] fetch 的选项
 * @param {object} [config]
 * @param {number} [config.timeout] 超时毫秒;0 = 不限
 * @param {AbortSignal} [config.signal] 调用方自己的信号(用户切会话时掐断)
 * @returns {Promise<Response>}
 */
export const fetchWithTimeout = async (url, options = {}, { timeout = REQUEST_TIMEOUT, signal } = {}) => {
  const controller = new AbortController()
  const timer = timeout
    ? setTimeout(() => controller.abort(new Error(TIMEOUT_REASON)), timeout)
    : null

  try {
    return await fetch(url, {
      ...options,
      signal: combineSignals(controller.signal, signal),
    })
  } catch (e) {
    // 超时要给一句人话;「用户主动取消」(AbortError)原样抛出去,
    // 上层靠 e.name 区分「取消」和「出错」,翻译了就认不出来了。
    if (e?.message === TIMEOUT_REASON) {
      throw new ApiError('请求超时，请检查后端服务是否在运行', { timeout: true, cause: e })
    }
    // ⚠️ 调用方自己掐断的(用户点了「取消上传」)—— 原样抛出去。
    //    包一层的话上层就认不出「取消」了,会弹一句红色的报错。
    if (e?.name === 'AbortError' || signal?.aborted) throw e
    // ⚠️ 网络层的失败(后端没起来 / 代理挂了):**原文照抄**。
    //    describeError 靠「Failed to fetch」这几个英文短语翻译成中文,
    //    翻译过一遍它就认不出来了。
    throw new ApiError(e?.message || '网络请求失败', { status: 0, cause: e })
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * 拼查询串
 *
 * <p>用 URLSearchParams 而不是手写 encodeURIComponent:
 * 手写最容易漏掉某个参数(尤其是后来新增的),漏了就是「参数没生效」这种玄学 bug。
 *
 * <p>空值直接跳过 —— URL 里出现 {@code ?tools=} 和不出现是两回事:
 * 后端把「没传」和「传了空串」都当成「用默认工具」,但「一个都不开」要用 {@code none}。
 *
 * @param {object} params 键值对
 * @returns {string} 带 ? 的查询串,没有参数时返回空串
 */
export const query = (params = {}) => {
  const usp = new URLSearchParams()
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === null || value === '') return
    usp.append(key, value)
  })
  const s = usp.toString()
  return s ? `?${s}` : ''
}

/**
 * 从一个失败的响应里挖出**带状态码**的错误
 *
 * <p>后端把原因放在响应的 JSON 里(Spring 默认错误体的 `message` 字段):
 *   {"timestamp":"...","status":400,"error":"Bad Request","message":"provider 'bailian' 不在多模态白名单里 ...","path":"/v9/ai/generateStream"}
 *
 * <p>⚠️ 生产环境后端把 `include-message` 关成了 `never`,那时响应体里没有 `message`,
 *    只能退回状态码 —— 所以兜底文案里要带上状态码。
 *
 * ⚠️ 只取 `message`,不要拿 `error` 兜底 ——
 *    Spring 默认错误体里的 `error` 是 HTTP 的标准原因短语("Bad Request"、
 *    "Service Unavailable"),对用户毫无信息量,还把真正有用的状态码挤掉了。
 *
 * <p>⚠️ <b>顺便把 HTTP 状态码和后端的业务码也带出来</b> ——
 *    前端靠这两个判断「值不值得重试」(见 {@link isRetryableError})。
 *    光有一句人话是不够的:「文件超过大小上限」和「服务器内部错误」在人话层面
 *    都是「一句中文」,但一个不该重试、一个该重试。
 *
 * @param {Response} res
 * @returns {Promise<ApiError>}
 */
export const readApiError = async (res) => {
  let detail = ''
  let errorCode = ''
  try {
    const data = await res.json()
    detail = data?.message || ''
    errorCode = data?.errorCode || ''
  } catch {
    // 不是 JSON(网关的 HTML 错误页之类)→ 用状态码兜底
  }
  const message = detail || `请求失败(HTTP ${res.status}${res.statusText ? ' ' + res.statusText : ''})`
  return new ApiError(message, { status: res.status, errorCode })
}

/**
 * 从一个失败的响应里挖出「能给人看」的原因 —— 只要那句话,不要状态码。
 *
 * <p>给不需要区分错误类别的调用方用(比如 SSE 的错误帧)。
 *    需要判断「能不能重试」的,请用 {@link readApiError}。
 *
 * @param {Response} res
 * @returns {Promise<string>}
 */
export const readErrorMessage = async (res) => (await readApiError(res)).message

/**
 * 拆掉后端统一的响应信封
 *
 * <p>新栈(/chat/**、/v13/**)的响应一律是这个形状:
 *   { "success": true, "message": null, "errorCode": null, "data": ... }
 *
 * ⚠️ 别把信封里的 `message` 当成「聊天的内容」——
 *    它是**出错的说明**,成功时是 null。聊天内容在 `data` 里。
 *
 * @param {object} payload 后端返回的 JSON
 * @returns {*} data 字段;失败时抛 Error
 */
export const unwrap = (payload) => {
  if (!payload || typeof payload !== 'object') return payload
  // 不是本项目这批接口的形状(比如老栈直接返回一个数组)→ 原样返回
  if (!('success' in payload)) return payload
  if (!payload.success) {
    // ⚠️ 状态码给 200:这是「后端拿 200 回了一个业务失败」——
    //    既不是网络失败、也不是服务端崩了,**不该重试**。
    //    (真出错的接口后端回的是 4xx/5xx,走不到这里。)
    throw new ApiError(payload.message || payload.errorCode || '请求失败', {
      status: 200,
      errorCode: payload.errorCode || '',
    })
  }
  return payload.data
}

/**
 * 发一个 JSON POST,失败时抛出「能给人看」的原因
 *
 * @param {string} url
 * @param {object} body
 * @returns {Promise<object>} 解析后的 JSON(信封还没拆)
 */
export const postJson = async (url, body) => {
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw await readApiError(res)
  return res.json()
}

/**
 * 发一个 JSON GET,失败时抛出「能给人看」的原因
 *
 * @param {string} url
 * @returns {Promise<object>} 解析后的 JSON(信封还没拆)
 */
export const getJson = async (url) => {
  const res = await fetchWithTimeout(url)
  if (!res.ok) throw await readApiError(res)
  return res.json()
}

/**
 * 把异常翻译成一句能给人看的原因
 *
 * <p>后端给的错误体是 Spring 的形状,原因在 {@code message} 里
 *    ({@link readErrorMessage} 已经挖出来了),直接显示即可。
 *
 * <p>⚠️ 但**网络层的错误是英文的**:后端没起来时,原生 fetch 抛的是
 *    "Failed to fetch"(Chrome)/ "Load failed"(Safari)——
 *    「后端没起来」恰恰是最常见的失败,却只能甩一句英文给用户。
 *    这类一律换成中文。
 *
 * <p>⚠️ 同理还有代理给的 502/503/504:那是「代理连不上后端」,
 *    翻译过来是同一件事 —— 后端没在跑。
 *
 * @param {unknown} e 捕获到的异常
 * @param {string} fallback 后端不可达时的兜底文案(比如「上传失败」)
 * @returns {string}
 */
export const describeError = (e, fallback) => {
  const msg = String(e?.message || '')
  if (!msg) return fallback
  const unreachable =
    /failed to fetch|load failed|networkerror|network request failed/i.test(msg) ||
    /HTTP (502|503|504)\b/.test(msg)
  if (unreachable) return `${fallback}，请检查后端服务是否在运行`
  return msg
}
