/**
 * 知识库 —— 「有哪些知识库」「现在用哪个」
 *
 * <p>为什么要单独一个 store:知识库清单是**后端说了算**的(库里加一行,前端就有
 * 一个新选项),而「现在用哪个」是**用户的选择**(要记住,下次进来还在)。
 * 两者活的时间不一样:清单每次重新拉,选择存进 localStorage。
 *
 * <p>⚠️ <b>别在前端硬编码知识库 ID</b>:「1 是星球、2 是商城」这种写法,
 * 库里加了第三个库就漏了,而且不同环境的 ID 未必一样。选项从
 * {@code GET /customer-service/knowledge-base/list} 拿。
 *
 * <p>⚠️ <b>多知识库隔离是「检索时按库过滤」</b>:问的时候带上 {@code kbId},
 * 后端只在这个库里找知识 —— 问星球的退款政策,不会把商城的退款政策一起答出来。
 * 上传文件时也要带上:文件归属于哪个库,决定它能被哪个库的问题检索到。
 */

import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { customerServiceApi } from '@/api/customer-service.js'
import { safeStorage } from '@/utils/storage.js'
import { STORAGE_KEYS } from './keys.js'

/**
 * 知识库清单的「保鲜期」
 *
 * <p>和模型清单一个道理:后端随时可能加减知识库,清单放太久就旧了。
 */
const LIST_TTL = 5 * 60 * 1000

export const useKnowledgeBaseStore = defineStore(
  'knowledge-base',
  () => {
    /** 后端可选的知识库清单 */
    const bases = ref([])
    /** 当前选中的知识库 ID;null = 还没选(清单没拉到) */
    const selectedId = ref(null)
    /** 清单拿到了没 */
    const loaded = ref(false)
    /** 清单拉到的时刻 */
    const loadedAt = ref(0)

    /**
     * 默认知识库 —— 请求没带知识库 ID 时,文件落到它名下
     *
     * <p>⚠️ <b>清单没拉到时返回 null</b>:这时候什么都不知道,
     * 别瞎猜一个 ID 发给后端。
     */
    const defaultId = computed(() => bases.value.find((b) => b.defaultKb)?.id ?? null)

    /**
     * 下拉框的选项
     *
     * <p>⚠️ <b>name 为空的退回 code</b>:库里那行只填了编码没填名字的话,
     * 下拉框会显示成空白 —— 用户看到一个不能点的空框。
     */
    const options = computed(() =>
      bases.value.map((b) => ({
        value: b.id,
        label: b.name || b.code || String(b.id),
      }))
    )

    /**
     * 当前选中的知识库(拿不到就返回 null)
     */
    const current = computed(() => bases.value.find((b) => b.id === selectedId.value) || null)

    /**
     * 本次请求要带的知识库 ID
     *
     * ⚠️ <b>没选的时候返回 null</b>,而不是随便挑一个:
     * 后端拿到 null = 不按知识库过滤(查全部),这是「用户还没选」时
     * 最不容易出错的做法 —— 总比「猜一个库,答案却是别的库的内容」强。
     */
    const effectiveId = computed(() => selectedId.value ?? null)

    /**
     * 清单是不是该重新拉了
     *
     * @returns {boolean}
     */
    const isStale = () => !loaded.value || Date.now() - loadedAt.value > LIST_TTL

    /**
     * 拉知识库清单
     *
     * ⚠️ 拉失败**不**把 loaded 置 true —— 这样下次还能再拉一次
     * (后端晚起一会儿,前端自己能恢复)。
     *
     * @returns {Promise<void>}
     */
    const loadBases = async () => {
      if (!isStale()) return
      let list = []
      try {
        list = await customerServiceApi.listKnowledgeBases()
      } catch (e) {
        console.warn('拉知识库清单失败:', e)
        return
      }
      bases.value = list
      loaded.value = true
      loadedAt.value = Date.now()

      // ⚠️ 存下来的选择可能已经不存在了(那个库被停用了 / 删了):
      //    这时候还照发,后端按一个不存在的库过滤 → 一条都查不到,
      //    表现是「客服突然什么都不知道了」。所以退回默认知识库。
      if (selectedId.value && list.length && !list.some((b) => b.id === selectedId.value)) {
        selectedId.value = defaultId.value
      }
      // ⚠️ 一次都没选过 → 选默认知识库
      if (!selectedId.value && list.length) {
        selectedId.value = defaultId.value ?? list[0].id
      }
    }

    /**
     * 选知识库
     *
     * @param {number|null} id 知识库 ID
     */
    const selectBase = (id) => {
      selectedId.value = id ?? null
    }

    return {
      bases,
      selectedId,
      loaded,
      loadedAt,
      defaultId,
      options,
      current,
      effectiveId,
      isStale,
      loadBases,
      selectBase,
    }
  },
  {
    /**
     * 持久化
     *
     * ⚠️ <b>只存用户的选择</b>:清单(后端给的)不存 ——
     * 存了的话,后端加了知识库前端还拿着旧的。
     */
    persist: {
      key: STORAGE_KEYS.knowledgeBase,
      pick: ['selectedId'],
      storage: safeStorage,
    },
  }
)
