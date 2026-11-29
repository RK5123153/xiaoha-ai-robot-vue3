/**
 * 文件 MD5 —— **分片读**,不把整个文件塞进内存。
 *
 * <p>为什么前端要自己算 MD5:后端的「秒传 / 断点续传」全都以文件 MD5 为钥匙
 *    (前端算的 → 后端存进 {@code t_ai_customer_service_file_storage.file_md5}
 *    → 后端合并时重算一遍校验)。前端不算,这套机制就整条用不上。
 *
 * <p>⚠️ <b>为什么不能 {@code file.arrayBuffer()} 一下读完</b>:
 *    一个几百 MB 的文件读进内存就是一个几百 MB 的堆占用 —— 移动端浏览器直接崩,
 *    桌面端也会把页面卡死。所以这里一片一片地读,内存占用就是一个分片。
 *
 * <p>⚠️ <b>MD5 不是 WebCrypto 的算法</b>({@code crypto.subtle.digest} 只认
 *    SHA-1/256/384/512),所以用 spark-md5 —— 一个成熟、专门干这个的库。
 *
 * <p>⚠️ <b>算出来的 MD5 必须和后端的「整文件 MD5」一致</b>:分片只是读法不同,
 *    拼起来的字节序列是同一个文件,摘要自然一样。**分片大小随便定**
 *    (算 MD5 用多少片和上传用多少片互不相干)。
 */

import SparkMD5 from 'spark-md5'

/** 算 MD5 时一次读多少(2MB)—— 只影响内存占用,不影响结果 */
const DEFAULT_READ_SIZE = 2 * 1024 * 1024

/**
 * 造一个「被取消」的异常
 *
 * <p>⚠️ 用 {@code name = 'AbortError'}:上层靠这个名字把「用户主动取消」
 *    和「真的出错了」分开 —— 取消不该弹一句红色的报错。
 *
 * @param {AbortSignal} [signal]
 * @returns {Error}
 */
const abortError = (signal) => {
  const reason = signal?.reason
  const err = reason instanceof Error ? reason : new Error('已取消')
  err.name = 'AbortError'
  return err
}

/**
 * 是不是「被取消了」
 *
 * @param {unknown} e
 * @returns {boolean}
 */
export const isAbortError = (e) => e?.name === 'AbortError'

/**
 * 算一个文件的 MD5(十六进制小写)
 *
 * @param {File|Blob} file 要算的文件
 * @param {object} [options]
 * @param {number} [options.chunkSize] 一次读多少字节(默认 2MB)
 * @param {(ratio: number) => void} [options.onProgress] 进度回调(0~1)
 * @param {AbortSignal} [options.signal] 取消信号
 * @returns {Promise<string>} 32 位十六进制 MD5
 * @throws {Error} 读失败时抛;被取消时抛 name='AbortError' 的异常
 */
export const calculateFileMd5 = async (file, { chunkSize = DEFAULT_READ_SIZE, onProgress, signal } = {}) => {
  if (!file) throw new Error('没有文件')
  if (signal?.aborted) throw abortError(signal)

  const spark = new SparkMD5.ArrayBuffer()
  // ⚠️ 空文件也要走一趟:total 至少是 1,不然循环一次都不进,end() 拿到的是空摘要
  const total = Math.max(1, Math.ceil((file.size || 0) / chunkSize))
  let done = 0

  for (let i = 0; i < total; i++) {
    if (signal?.aborted) throw abortError(signal)
    const start = i * chunkSize
    const end = Math.min(start + chunkSize, file.size || 0)
    // ⚠️ slice 出来的 Blob 只是**引用**原文件的那一段,不会真的复制一份数据
    const buffer = await file.slice(start, end).arrayBuffer()
    if (signal?.aborted) throw abortError(signal)
    spark.append(buffer)
    done += 1
    onProgress?.(done / total)
  }
  return spark.end()
}

/**
 * 把字节数换成人看得懂的尺寸
 *
 * <p>⚠️ 不用 {@code filesize} 那个库:它就干这一件事,为此多背一个依赖不划算
 *    (本项目 {@code KnowledgeFileDrawer} 里已经有一个同口径的 {@code formatBytes},
 *    这里保持一致,别让同一个抽屉里出现两种写法)。
 *
 * @param {number} bytes
 * @returns {string}
 */
export const formatFileSize = (bytes) => {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n <= 0) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(2)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(2)} MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`
}
