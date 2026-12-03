/**
 * AI 智能客服的接口 —— /customer-service/**
 *
 * <p>和主聊天链路(./conversation.js)是**两套**:
 *    <ul>
 *      <li>主聊天 {@code /chat/**}:有会话、有聊天记忆、有归档(刷新还能看回来);</li>
 *      <li>客服 {@code /customer-service/**}:<b>无状态</b> —— 每一问独立去知识库检索、
 *          独立作答,不接聊天记忆、也不写进会话表(见后端 {@code CustomerChatService}
 *          的类注释)。所以它没有「建会话 / 拉历史 / 改名」那一套接口。</li>
 *    </ul>
 *
 * <p>⚠️ <b>事件协议和主聊天完全一致</b>(正文 {@code message} / 思考链 {@code thinking} /
 *    来源 {@code source} / 重试 {@code retry} / 错误 {@code error},data 是 JSON 信封
 *    {@code {"v":"…"}}),所以传输层直接复用 {@link streamSse}、协议分流直接复用
 *    {@code utils/stream-events.js} ——
 *    <b>别在这儿另写一套</b>:另写一套就意味着「标签页切走会重发一遍 POST」
 *    「后端的失败原因被吃掉」这两个坑要重新踩一次(见 utils/sse.js 的说明)。
 */

import {
  API_BASE,
  fetchWithTimeout,
  getJson,
  postJson,
  readApiError,
  unwrap,
} from './base.js'
import { streamSse } from '@/utils/sse.js'

/** 智能客服 —— /customer-service/** */
const CUSTOMER_BASE = `${API_BASE}/customer-service`

/** 上传文件的上限(字节)—— 和后端 app.customer-service.max-file-size 一致(10MB) */
const MAX_UPLOAD_SIZE = 10 * 1024 * 1024

/**
 * 知识库支持的文件扩展名 —— 和后端的 KnowledgeFileType 一一对应
 *
 * <p>⚠️ <b>accept 只是给浏览器的过滤提示,不是一道安全边界</b>:
 *    用户可以在文件选择框里「所有文件」,后端照样会按扩展名再验一遍。
 *    这里多写一份,是为了让用户在选文件的那一步就得到反馈(不用选完了再被后端拒)。
 *
 * <p>⚠️ 改这里要同步改后端的 KnowledgeFileType —— 两边不一致的话,
 *    前端放行、后端拒掉(或反过来),用户看到的提示会前后矛盾。
 */
const SUPPORTED_EXTENSIONS = ['.md', '.markdown', '.pdf', '.doc', '.docx', '.txt']

export const customerServiceApi = {
  /**
   * 提问 —— 检索知识库后作答,SSE 流式返回
   *
   * @param {object} params
   * @param {string} params.question 问什么(后端字段名是 question;后端也认 message 这个别名)
   * @param {string} [params.chatId] 本次问答的标识 —— 后端只拿它把日志串起来,不影响作答
   * @param {number} [params.kbId] 只查某个知识库;不传 = 查全部
   * @param {number} [params.topK] 检索取几条;不传 = 用后端配置的默认值
   * @param {string} [params.model] 用哪个模型;不传 = 后端配置的默认模型
   * @param {AbortSignal} [params.signal] 取消信号(用户点「停止生成」/ 离开页面)
   * @param {(frame: {event: string, data: string}) => void} params.onFrame 每帧回调
   * @returns {Promise<void>} 流结束(或出错)才 resolve/reject
   */
  async chat({ question, chatId, kbId, topK, model, signal, onFrame }) {
    const body = { question }
    if (chatId) body.chatId = chatId
    if (kbId !== undefined && kbId !== null) body.kbId = kbId
    if (topK) body.topK = topK
    if (model) body.model = model

    await streamSse({
      // ⚠️ 走同源的 /api(vite 代理转给后端),组件里不出现任何后端地址 ——
      //    写死 localhost:8080 的话,打包出来的东西永远指着访客自己电脑的 8080 端口。
      url: `${CUSTOMER_BASE}/chat`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
      onFrame,
    })
  },

  /**
   * 知识库清单 —— 前端下拉框的选项从这儿来
   *
   * <p>⚠️ <b>不要在前端硬编码知识库 ID</b>(「1 是星球、2 是商城」那种):
   *    库里加一行知识库,前端不用改代码。
   *
   * @returns {Promise<Array<{id: number, code: string, name: string, description: string, defaultKb: boolean}>>}
   */
  async listKnowledgeBases() {
    const payload = await getJson(`${CUSTOMER_BASE}/knowledge-base/list`)
    const data = unwrap(payload)
    return Array.isArray(data) ? data : []
  },

  /**
   * 问答文件列表 —— 页码分页
   *
   * <p>⚠️ <b>翻页信息在信封层,不在 data 里</b>(后端 {@code PageResponse}):
   *   <pre>{ "success": true, "data": [ ...本页文件... ],
   *         "total": 42, "size": 10, "current": 1, "pages": 5 }</pre>
   *   {@link unwrap} 只拆得出 {@code data}(本页的数组),翻页信息得自己从信封上读 ——
   *   漏了这一步,分页条上的「共 N 条」永远是 0。
   *
   * <p>⚠️ <b>列表里有两种行</b>(大文件分片上传带来的):
   *   <ul>
   *     <li>{@code recordType: 'file'} —— 已经进了知识库的文件;</li>
   *     <li>{@code recordType: 'upload'} —— <b>还没合并完的上传会话</b>
   *         (大文件传到一半断了)。它的 {@code id} 是<b>上传会话</b>的 id,
   *         删它得走 {@link customerServiceApi.deleteUpload},不是 deleteFile。</li>
   *   </ul>
   *   两张表的 id 可能撞号,所以一行的唯一标识得用 {@code recordType + id} 拼起来。
   *
   * <p>⚠️ <b>status 是「列表统一状态码」</b>:0上传中 1待处理 2向量化中 3已完成 4失败。
   *
   * @param {object} [params]
   * @param {number} [params.current] 页号(从 1 开始)
   * @param {number} [params.size] 一页多少条(后端上限 100)
   * @param {number} [params.kbId] 只看某个知识库;不传 = 全部
   * @param {number} [params.status] 只看某个处理状态(列表统一状态码);不传 = 全部
   * @param {string} [params.fileName] 文件名(子串,大小写不敏感);不传 = 不过滤
   * @param {string} [params.startDate] 创建时间起点(含当天),格式 {@code yyyy-MM-dd}
   * @param {string} [params.endDate] 创建时间终点(含当天),格式 {@code yyyy-MM-dd}
   * @returns {Promise<{items: Array<object>, total: number, size: number, current: number, pages: number}>}
   */
  async listFiles({ current = 1, size = 10, kbId, status, fileName, startDate, endDate } = {}) {
    const payload = await postJson(`${CUSTOMER_BASE}/file/list`, {
      current,
      size,
      ...(kbId !== undefined && kbId !== null ? { kbId } : {}),
      ...(status !== undefined && status !== null ? { status } : {}),
      // ⚠️ 空字符串**别发过去**:后端把空白当成「不过滤」,但发过去总归是多余的字段
      ...(fileName ? { fileName } : {}),
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
    })
    const items = unwrap(payload)
    return {
      items: Array.isArray(items) ? items : [],
      total: Number(payload?.total) || 0,
      size: Number(payload?.size) || size,
      current: Number(payload?.current) || current,
      pages: Number(payload?.pages) || 0,
    }
  },

  /**
   * 文件检查 —— 秒传 / 断点续传的前置查询
   *
   * <p>前端把文件切成片之前先拿 MD5 来问一句「这个内容是不是已经传过了」:
   * <ul>
   *   <li>{@code exists=false} → 库里没有,从头传;</li>
   *   <li>{@code exists=true, needUpload=false} → <b>秒传</b>,一个字节都不用传;</li>
   *   <li>{@code exists=true, needUpload=true} → <b>断点续传</b>,
   *       {@code uploadedChunks} 里是已经传好的分片序号,只补传缺的那几片。</li>
   * </ul>
   *
   * <p>⚠️ <b>{@code uploadedChunks} 里的序号从 0 开始</b>(和前端切片的下标一致)——
   *    差一位就会漏传最后一片、或者重传第 0 片。
   *
   * @param {object} params
   * @param {string} params.fileMd5 文件 MD5(32 位十六进制)
   * @param {number} [params.kbId] 所属知识库;不传 = 默认知识库
   * @returns {Promise<{exists: boolean, needUpload: boolean, uploadedChunks: number[], totalChunks: number|null, uploadId: string|null}>}
   */
  async checkFile({ fileMd5, kbId } = {}) {
    const payload = await postJson(`${CUSTOMER_BASE}/file/check`, {
      fileMd5,
      ...(kbId !== undefined && kbId !== null ? { kbId } : {}),
    })
    return unwrap(payload) || {}
  },

  /**
   * 上传一片(分片上传的一步)
   *
   * <p>⚠️ <b>路径是 {@code /file/upload-chunk}</b>:这一组接口的路径统一是
   *    「动词(+ 宾语)」,一个接口**只留一个路径**(别再在后端挂别名了)。
   *
   * <p>⚠️ <b>字段名和分片序号必须和后端对齐</b>:
   * <ul>
   *   <li>文件字段叫 {@code file}(不是 {@code chunk})—— 后端按这个名字取 MultipartFile;</li>
   *   <li>{@code chunkNumber} <b>从 0 开始</b>(和前端切片的下标一致);</li>
   *   <li>{@code chunkSize} <b>必填</b>(后端拿它做正数校验)。</li>
   * </ul>
   *
   * <p>⚠️ <b>同一批分片的 {@code totalChunks} / {@code fileSize} 必须前后一致</b>:
   *    后端拿它们防「前端换了切片大小还接着传」—— 拼出来的是一份对不上的文件。
   *
   * <p>⚠️ <b>别设 Content-Type</b>:multipart 的 boundary 得由浏览器自己生成。
   *
   * <p>⚠️ <b>失败时抛的是带状态码的 {@code ApiError}</b>:
   *    调用方靠状态码判断「值不值得重试」(见 {@code isRetryableError})——
   *    4xx(参数非法、会话冲突)= 重试没用,5xx/网络失败 = 退避后值得再试。
   *
   * @param {object} params
   * @param {Blob} params.file 这一片的二进制内容
   * @param {string} params.fileMd5 整个文件的 MD5
   * @param {number} params.chunkNumber 分片序号(从 0 开始)
   * @param {number} params.totalChunks 总分片数
   * @param {number} params.fileSize 整个文件的大小(字节)
   * @param {number} params.chunkSize 每个分片的大小(字节)
   * @param {string} params.fileName 原始文件名
   * @param {number} [params.kbId] 所属知识库
   * @param {AbortSignal} [params.signal] 取消信号
   * @returns {Promise<{uploadId: string, chunkNumber: number, uploadedChunks: number, totalChunks: number}>}
   */
  async uploadChunk({
    file,
    fileMd5,
    chunkNumber,
    totalChunks,
    fileSize,
    chunkSize,
    fileName,
    kbId,
    signal,
  }) {
    const form = new FormData()
    form.append('file', file, file?.name || 'chunk')
    form.append('fileMd5', fileMd5)
    form.append('chunkNumber', String(chunkNumber))
    form.append('totalChunks', String(totalChunks))
    form.append('fileSize', String(fileSize))
    form.append('chunkSize', String(chunkSize))
    form.append('fileName', fileName)
    if (kbId !== undefined && kbId !== null) form.append('kbId', String(kbId))
    const res = await fetchWithTimeout(
      `${CUSTOMER_BASE}/file/upload-chunk`,
      { method: 'POST', body: form },
      // ⚠️ 一片几 MB,慢一点的网也要给够时间(默认 30s 对大文件偏紧)
      { timeout: 120000, signal }
    )
    if (!res.ok) throw await readApiError(res)
    return unwrap(await res.json()) || {}
  },

  /**
   * 合并分片 —— 把传齐的片拼成一个完整文件,登记进知识库
   *
   * <p>⚠️ <b>幂等</b>:同一个文件合并两次,第二次直接返回第一次的结果
   *    (前端重试、用户手滑点两下,都不该拼出两个文件、向量化两遍)。
   *
   * <p>⚠️ <b>路径是 {@code /file/merge-chunk}</b>:和 {@code /file/upload-chunk} 一对。
   *
   * <p>⚠️ <b>超时给宽一点</b>:合并要把所有分片读一遍再拼起来,大文件比普通请求慢。
   *
   * @param {object} params
   * @param {string} params.fileMd5 要合并的文件 MD5
   * @param {number} [params.kbId] 所属知识库
   * @param {AbortSignal} [params.signal] 取消信号(用户点「取消上传」)
   * @returns {Promise<{mdStorageId: number, fileName: string, fileSize: number, status: number, statusDesc: string, duplicated: boolean}>}
   */
  async mergeFile({ fileMd5, kbId, signal } = {}) {
    const res = await fetchWithTimeout(
      `${CUSTOMER_BASE}/file/merge-chunk`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileMd5,
          ...(kbId !== undefined && kbId !== null ? { kbId } : {}),
        }),
      },
      { timeout: 120000, signal }
    )
    if (!res.ok) throw await readApiError(res)
    return unwrap(await res.json()) || {}
  },

  /**
   * 改问答文件的备注
   *
   * <p>后端的备注列是 varchar(200),超了会报 500(不是 400)—— 前端自己先拦一道。
   * 备注允许留空 = 清掉备注。
   *
   * @param {object} params
   * @param {number} params.id 文件 id
   * @param {string} params.remark 新备注
   * @returns {Promise<boolean>}
   */
  async updateRemark({ id, remark }) {
    const payload = await postJson(`${CUSTOMER_BASE}/file/remark`, { id, remark })
    return !!unwrap(payload)
  },

  /**
   * 删除问答文件(文件行 + 磁盘文件 + 这个文件的向量一起清掉)
   *
   * <p>⚠️ <b>「待处理」「向量化中」的文件删不掉</b>(后端返回业务码 20010)——
   *    异步线程可能正拿着它干活。前端该提前把按钮禁掉,而不是等后端来拒。
   *
   * @param {object} params
   * @param {number} params.id 文件 id(列表里 {@code recordType=file} 那行的 id)
   * @returns {Promise<boolean>}
   */
  async deleteFile({ id }) {
    const payload = await postJson(`${CUSTOMER_BASE}/file/delete`, { id })
    return !!unwrap(payload)
  },

  /**
   * 删除上传会话 —— 大文件传到一半被中断了,把这次上传删掉。
   *
   * <p>⚠️ <b>和 deleteFile 不是一回事</b>:这个删的是「上传会话」,连带把
   *    磁盘上的分片目录和 {@code t_file_chunk_info} 里的分片记录一起清掉。
   *    删了它,同一份文件就<b>不用等 24 小时过期</b>就能重新传
   *    (会话一直占着唯一索引的坑位,不删的话新会话建不出来)。
   *
   * <p>⚠️ <b>已经合并进知识库的会话不走这条路</b>(后端返回业务码 20017)——
   *    那种情况要删的是知识库文件。
   *
   * @param {object} params
   * @param {number} params.id 上传会话 id(列表里 {@code recordType=upload} 那行的 id)
   * @returns {Promise<boolean>}
   */
  async deleteUpload({ id }) {
    const payload = await postJson(`${CUSTOMER_BASE}/file/delete-upload`, { id })
    return !!unwrap(payload)
  },

  /** 上传大小上限(字节)—— 前端先拦一道,免得白跑一趟 */
  MAX_UPLOAD_SIZE,
  /** 支持的扩展名(白名单)—— 文件选择框和上传前的检查都用它 */
  SUPPORTED_EXTENSIONS,
}
