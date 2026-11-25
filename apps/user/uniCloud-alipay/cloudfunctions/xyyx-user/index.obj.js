'use strict'
/**
 * xyyx-user —— 用户端云对象（下单的人）
 *
 * 只暴露「下单的人」需要的方法。所有返回给客户端的任务数据都过
 * common.taskForUser() 做字段裁剪：骑手的手机号、学校、真名永远不会下发。
 *
 * 设计要点：
 *   - 金额由客户端传「元」，服务端立刻转成「分」存库，之后只用分
 *   - 状态流转只能通过这里的方法，客户端不能直接改 status
 *   - 结算/退款都在 common 里做，且有幂等保护
 */

const C = require('xyyx-common')

const PUBLISH_ALLOWED = [
  'title',
  'type',
  'amount',
  'description',
  'item_type',
  'item_size',
  'item_weight',
  'time_option',
  'origin',
  'destination',
  'mobile',
  'wechat_id',
  'remark',
  'images',
  'image_thumbs'
]

/** 修改订单允许改的字段（和发布一致，但不允许改状态/支付字段） */
const UPDATE_ALLOWED = PUBLISH_ALLOWED

/**
 * 归一化地点。
 *
 * 兼容两种客户端写法：
 *   1. { name, detail, latitude, longitude }       —— chooseLocation 直接给坐标
 *   2. { name, position: '120.12,30.15' }          —— 发布页原来的写法（经度,纬度）
 *
 * 之前只认第 1 种，而发布页传的是 position 字符串，结果 **坐标全被丢成 0**，
 * 骑手端拿不到经纬度，地图和导航都用不了。
 */
function normalizePlace(obj) {
  if (!obj || typeof obj !== 'object') return { name: '', detail: '', latitude: 0, longitude: 0 }

  let latitude = Number(obj.latitude) || 0
  let longitude = Number(obj.longitude) || 0

  if ((!latitude || !longitude) && typeof obj.position === 'string' && obj.position.indexOf(',') > -1) {
    const parts = obj.position.split(',')
    const lng = Number(parts[0])
    const lat = Number(parts[1])
    if (Number.isFinite(lng) && Number.isFinite(lat)) {
      longitude = lng
      latitude = lat
    }
  }

  // 经纬度必须在合法范围内，否则地图会直接白屏
  if (latitude > 90 || latitude < -90) latitude = 0
  if (longitude > 180 || longitude < -180) longitude = 0

  return {
    name: C.str(obj.name, { max: 60, name: '地点名称' }),
    detail: C.str(obj.detail, { max: 120, name: '详细地址' }),
    latitude,
    longitude
  }
}

const api = {
  /* ---------------- 资料 ---------------- */

  async getProfile() {
    const auth = await C.requireAuth(this)
    const profile = await C.ensureProfile(auth.uid)
    const wallet = await C.ensureWallet(auth.uid)
    return C.ok({
      ...C.myProfile(profile),
      wallet: { balance: C.yuan(wallet.balance_cent), income: C.yuan(wallet.income_cent) },
      school: C.SCHOOL,
      commission_rate: C.S().commissionRate,
      // 退款时扣除的通道费率，客户端要用它在下单/取消时把话说清楚
      refund_fee_rate: C.S().refundFeeRate,
      // 全部可调配置一次性下发，前端不要再写死任何费率/区间
      settings: C.publicSettings()
    })
  },

  async updateProfile(data = {}) {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, data.nonce, data.timestamp)
    const allowed = C.pick(data, ['nickname', 'avatar', 'avatar_hd', 'mobile'])
    const patch = {}
    if ('nickname' in allowed) patch.nickname = C.str(allowed.nickname, { max: 20, name: '昵称', required: true })
    if ('avatar' in allowed) patch.avatar = C.avatarValue(allowed.avatar, '头像')
    if ('avatar_hd' in allowed) patch.avatar_hd = C.avatarValue(allowed.avatar_hd, '高清头像', C.AVATAR_HD_MAX)
    if ('mobile' in allowed) {
      const mobile = C.str(allowed.mobile, { max: 11, name: '手机号' })
      if (mobile) C.assert(/^1\d{10}$/.test(mobile), 400, '手机号格式不对')
      patch.mobile = mobile
    }
    C.assert(Object.keys(patch).length > 0, 400, '没有要更新的内容')
    await C.ensureProfile(auth.uid, patch)
    return C.ok(null, '已保存')
  },

  /* ---------------- 发布 ---------------- */

  async publishTask(data = {}) {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, data.nonce, data.timestamp)
    await C.rateLimit(auth, 'publish', 10)

    const input = C.pick(data, PUBLISH_ALLOWED)
    const title = C.str(input.title, { min: 4, max: 40, name: '任务标题', required: true })
    const type = C.int(input.type || 1, { min: 1, max: 3, name: '任务类型' })
    const amountCent = C.toCents(input.amount)
    const profile = await C.ensureProfile(auth.uid)

    const imageIds = Array.isArray(input.images) ? input.images.slice(0, 6).map((x) => String(x).slice(0, 300)) : []
    // 缩略图和 fileID 一一对应（同下标），只用于展示
    const imageThumbInput = Array.isArray(input.image_thumbs) ? input.image_thumbs : []
    const imageThumbs = imageIds.map((id, i) => (id ? C.imageThumb(imageThumbInput[i], { name: '图片缩略图', lenient: true }) : ''))

    const task = {
      title,
      type,
      type_text: C.TASK_TYPE[type],
      description: C.str(input.description, { max: 300, name: '任务描述' }),
      amount_cent: amountCent,
      // 钱相关的初始化：paid_cent / payments 由支付回调累加，
      // due_cent 是「涨价改单后还差多少」，refund_cent 是「一共退了多少」
      paid_cent: 0,
      due_cent: 0,
      refund_cent: 0,
      refund_status: '',
      payments: [],
      item_type: C.str(input.item_type, { max: 20, name: '物品类型' }),
      item_size: C.str(input.item_size, { max: 20, name: '物品大小' }),
      item_weight: C.str(input.item_weight, { max: 20, name: '重量' }),
      time_option: C.str(input.time_option, { max: 30, name: '时间要求' }),
      origin: normalizePlace(input.origin),
      destination: normalizePlace(input.destination),
      mobile: C.str(input.mobile || profile.mobile, { max: 11, name: '手机号' }),
      wechat_id: C.str(input.wechat_id, { max: 40, name: '微信号' }),
      remark: C.str(input.remark, { max: 200, name: '备注' }),
      images: imageIds,
      image_thumbs: imageThumbs,
      status: C.STATUS.PENDING,
      pay_status: 'unpaid',
      school: C.SCHOOL,
      publisher_id: auth.uid,
      publisher_nickname: profile.nickname || '校园用户',
      publisher_avatar: profile.avatar || '',
      runner_id: '',
      create_time: Date.now(),
      update_count: 0
    }

    C.assert(task.mobile && /^1\d{10}$/.test(task.mobile), 400, '请填写正确的手机号，骑手需要联系你')

    // 风控：临时限制 / 高频取消 / 新账号大额。全部在写库之前拦。
    const actor = { uid: auth.uid, role: auth.role, profile: profile }
    await C.assertPublishRisk(actor)
    await C.assertNewAccountRisk(actor, C.yuan(amountCent))

    // 内容安全：标题+描述+备注 合并查一次（少一次外网往返）。
    // 默认 log 模式（只留档不拦），确认误报率低之后再在后台切成 block。
    await C.checkText(auth.uid, [title, task.description, task.remark].filter(Boolean).join('\n'), 2)
    for (const img of imageIds) await C.flagImage(auth.uid, img, 2)

    const res = await C.db.collection(C.COLL.tasks).add(task)
    await C.db.collection(C.COLL.users).doc(auth.uid).update({ published_count: C.dbCmd.inc(1) })
    return C.ok({ id: res.id, amount: C.yuan(amountCent) }, '下单成功，请完成支付')
  },

  /* ---------------- 支付 ---------------- */

  /* ---------------- 大厅 ---------------- */

  async listHall(params = {}) {
    const auth = await C.getAuth(this)
    const viewerId = auth ? auth.uid : ''

    const page = C.int(params.page || 1, { min: 1, max: 999, name: '页码' })
    const pageSize = C.int(params.pageSize || 20, { min: 1, max: 50, name: '每页条数' })
    const type = params.type ? C.int(params.type, { min: 1, max: 3, name: '类型' }) : 0

    const where = { status: C.STATUS.PENDING, pay_status: 'paid' }
    if (type) where.type = type

    const [countRes, listRes] = await Promise.all([
      C.db.collection(C.COLL.tasks).where(where).count(),
      C.db.collection(C.COLL.tasks)
        .where(where)
        .orderBy('create_time', 'desc')
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .get()
    ])

    return C.ok({
      list: listRes.data.map((t) => C.taskForUser(t, viewerId)),
      total: countRes.total,
      page,
      pageSize,
      hasMore: page * pageSize < (countRes.total || 0)
    })
  },

  async getTaskDetail(taskId) {
    const auth = await C.requireAuth(this)
    const task = await C.getTask(C.taskIdOf(taskId))
    const data = C.taskForUser(task, auth.uid, { detail: true })
    // 发布者看自己的已完成订单时，告诉前端「评没评过」，按钮才知道要不要出现
    data.reviewed = false
    if (task.publisher_id === auth.uid && task.status === C.STATUS.DONE && task.runner_id) {
      const r = await C.db
        .collection(C.COLL.reviews)
        .where({ task_id: task._id, from_id: auth.uid })
        .limit(1)
        .get()
      data.reviewed = !!(r.data && r.data.length)
    }
    return C.ok(data)
  },

  async listMyTasks(params = {}) {
    const auth = await C.requireAuth(this)
    const role = ['publisher', 'runner'].includes(params.role) ? params.role : 'all'
    const status = params.status ? C.int(params.status, { min: 1, max: 5, name: '状态' }) : 0
    const page = C.int(params.page || 1, { min: 1, max: 9999, name: '页码' })
    const pageSize = C.int(params.pageSize || 20, { min: 1, max: 50, name: '每页条数' })

    const base =
      role === 'publisher'
        ? { publisher_id: auth.uid }
        : role === 'runner'
          ? { runner_id: auth.uid }
          : C.dbCmd.or({ publisher_id: auth.uid }, { runner_id: auth.uid })
    const where = status ? C.dbCmd.and(base, { status }) : base

    const [countRes, res] = await Promise.all([
      C.db.collection(C.COLL.tasks).where(where).count(),
      C.db.collection(C.COLL.tasks)
        .where(where)
        .orderBy('create_time', 'desc')
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .get()
    ])
    const list = res.data.map((t) => C.taskForUser(t, auth.uid))

    // 列表角标「待评价」：一次 in 查询补齐，避免每单查一次
    const reviewIds = list.filter((t) => t.role === 'publisher' && t.status === 3).map((t) => t._id)
    if (reviewIds.length) {
      const r = await C.db
        .collection(C.COLL.reviews)
        .where({ task_id: C.dbCmd.in(reviewIds), from_id: auth.uid })
        .limit(500)
        .get()
      const reviewed = new Set((r.data || []).map((x) => x.task_id))
      list.forEach((t) => {
        t.reviewed = reviewed.has(t._id)
      })
    }
    const total = countRes.total || 0
    return C.ok({ list, total, page, pageSize, hasMore: page * pageSize < total })
  },

  /* ---------------- 修改订单 ---------------- */

  /**
   * 修改订单（原地更新，不再「取消 + 重新下一单」）。
   *
   * 以前的做法是：取消旧单 → 退款 → 重新下单一笔新的 → 再全额付一次。
   * 一旦退款那一步没真正退（只写了流水），用户就会发现自己付了两次钱：
   * 1 元的单改成 3 元，红包里少了 4 元。
   *
   * 现在改成：
   *   - 只改字段，订单号不变，历史、聊天、评价都还挂在同一单上；
   *   - 降价   → 差额立刻原路退回（走 xyyx-pay 的微信退款）；
   *   - 涨价   → 只补差价（due_cent），补完才算付清，补款前这单不进大厅；
   *   - 同价   → 纯改信息，一分钱不动。
   */
  async updateTask(data = {}) {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, data.nonce, data.timestamp)

    const id = C.taskIdOf(data.taskId || data.id || data._id)
    const task = await C.getTask(id)
    C.assert(task.publisher_id === auth.uid, 403, '只能修改自己发布的订单')
    C.assert(
      task.status === C.STATUS.PENDING,
      400,
      task.status === C.STATUS.ONGOING ? '骑手已经接单了，不能再修改，请联系客服' : '当前订单状态不能修改'
    )

    const input = C.pick(data, UPDATE_ALLOWED)
    const patch = {}
    let changed = false

    if ('title' in input) {
      patch.title = C.str(input.title, { min: 4, max: 40, name: '任务标题', required: true })
      changed = true
    }
    if ('type' in input) {
      const type = C.int(input.type || 1, { min: 1, max: 3, name: '任务类型' })
      patch.type = type
      patch.type_text = C.TASK_TYPE[type]
      changed = true
    }
    if ('description' in input) {
      patch.description = C.str(input.description, { max: 300, name: '任务描述' })
      changed = true
    }
    if ('item_type' in input) {
      patch.item_type = C.str(input.item_type, { max: 20, name: '物品类型' })
      changed = true
    }
    if ('item_size' in input) {
      patch.item_size = C.str(input.item_size, { max: 20, name: '物品大小' })
      changed = true
    }
    if ('item_weight' in input) {
      patch.item_weight = C.str(input.item_weight, { max: 20, name: '重量' })
      changed = true
    }
    if ('time_option' in input) {
      patch.time_option = C.str(input.time_option, { max: 30, name: '时间要求' })
      changed = true
    }
    if ('remark' in input) {
      patch.remark = C.str(input.remark, { max: 200, name: '备注' })
      changed = true
    }
    if ('origin' in input) {
      patch.origin = normalizePlace(input.origin)
      changed = true
    }
    if ('destination' in input) {
      patch.destination = normalizePlace(input.destination)
      changed = true
    }
    if ('wechat_id' in input) {
      patch.wechat_id = C.str(input.wechat_id, { max: 40, name: '微信号' })
      changed = true
    }
    if ('images' in input) {
      patch.images = Array.isArray(input.images) ? input.images.slice(0, 6).map((x) => String(x).slice(0, 300)) : []
      const thumbInput = Array.isArray(input.image_thumbs) ? input.image_thumbs : []
      patch.image_thumbs = patch.images.map((id, i) => (id ? C.imageThumb(thumbInput[i], { name: '图片缩略图', lenient: true }) : ''))
      changed = true
    }
    if ('mobile' in input) {
      const mobile = C.str(input.mobile, { max: 11, name: '手机号', required: true })
      C.assert(/^1\d{10}$/.test(mobile), 400, '手机号格式不对')
      patch.mobile = mobile
      changed = true
    }

    // —— 金额：和服务端算出来的「净已付」做差，不信任客户端任何金额 ——
    const oldAmount = Number(task.amount_cent) || 0
    let newAmount = oldAmount
    if ('amount' in input) {
      newAmount = C.toCents(input.amount)
      patch.amount_cent = newAmount
      changed = true
    }

    C.assert(changed, 400, '没有要修改的内容')

    const netPaid = Math.max(0, C.paidCentOf(task) - C.refundedCentOf(task))
    const diff = newAmount - netPaid
    let money = { diffCent: 0, dueCent: 0, refund: null }

    if (netPaid <= 0) {
      // 还没付过钱：改价只是改价，付款时按新价收，不存在补/退
      patch.due_cent = 0
    } else if (diff > 0) {
      // 涨价：只补差价，补款前 pay_status 变 partial（大厅只认 paid，所以不会被抢）
      patch.due_cent = diff
      patch.pay_status = 'partial'
      money.dueCent = diff
      money.diffCent = diff
    } else if (diff < 0) {
      // 降价：把多收的钱退回去
      patch.due_cent = 0
      patch.pay_status = 'paid'
      money.diffCent = diff
    } else {
      // 同价，或者本来就没付清 → 不动钱
      patch.pay_status = netPaid > 0 ? 'paid' : task.pay_status
      patch.due_cent = diff > 0 ? diff : 0
    }

    // 降价：先把退款登记/提交好，再改价。
    // 反过来的话，退款登记失败就会出现「价格已经降了、钱没退」的烂账。
    if (money.diffCent < 0) {
      money.refund = await C.beginRefund({
        task,
        amountCent: -money.diffCent,
        reason: `修改订单降价退款（¥${C.yuan(oldAmount)} → ¥${C.yuan(newAmount)}）`,
        source: 'edit_down',
        operator: auth.uid
      })
    }

    await C.db.collection(C.COLL.tasks).doc(id).update({
      ...patch,
      update_time: Date.now(),
      update_count: C.dbCmd.inc(1)
    })

    let msg = '已修改'
    if (money.dueCent > 0) {
      msg = `已修改，需补付差价 ¥${C.yuan(money.dueCent)}`
    } else if (money.refund) {
      const st = money.refund.status
      if (st === 'success') {
        msg =
          money.refund.mode === 'balance'
            ? `已修改，差价 ¥${money.refund.amount} 已退回账户余额`
            : `已修改，差价 ¥${money.refund.amount} 已原路退回微信`
      } else if (st === 'failed') {
        msg = `已修改，但差价退款失败：${money.refund.failReason || '未知原因'}，客服会人工处理`
      } else {
        msg = `已修改，差价 ¥${money.refund.amount} 退款处理中`
      }
    }

    return C.ok({
      id,
      amount: C.yuan(newAmount),
      oldAmount: C.yuan(oldAmount),
      diff: C.yuan(Math.abs(money.diffCent)),
      due: C.yuan(money.dueCent),
      needPay: money.dueCent > 0,
      payAmount: C.yuan(money.dueCent),
      refund: money.refund ? money.refund.amount : '',
      refundFee: money.refund ? money.refund.fee : '',
      refundId: money.refund ? money.refund.refundId : '',
      refundStatus: money.refund ? money.refund.status : '',
      refundMode: money.refund ? money.refund.mode : '',
      failReason: money.refund ? money.refund.failReason || '' : ''
    }, msg)
  },

  /* ---------------- 取消 ---------------- */

  async cancelTask(taskId, reason, meta = {}) {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, meta.nonce, meta.timestamp)
    const task = await C.getTask(C.taskIdOf(taskId))
    C.assert(task.publisher_id === auth.uid, 403, '只能取消自己的订单')
    C.assert(task.status === C.STATUS.PENDING, 400, '订单已被接单，请联系客服处理')

    const r = await C.refundTask(task, C.str(reason, { max: 60, name: '取消原因' }) || '用户取消')

    // 退款是在这次请求里就提交的，所以能直接告诉用户「退了没有」，
    // 而不是永远一句「将原路退回」
    let msg = '已取消'
    if (r.refund > 0) {
      if (r.refundStatus === 'success') {
        msg =
          r.mode === 'balance'
            ? `已取消，¥${r.refund} 已退回账户余额`
            : `已取消，¥${r.refund} 已原路退回微信`
      } else if (r.refundStatus === 'failed') {
        msg = `已取消，但退款失败：${r.failReason || '未知原因'}，客服会人工处理`
      } else {
        msg = `已取消，¥${r.refund} 退款处理中，系统会自动重试`
      }
    }
    return C.ok(r, msg)
  },

  /**
   * 批量取消自己所有「未支付」的订单。
   * 支付失败/用户中途退出会留下未支付单，这里一次性清理，不产生退款流水。
   */
  async cancelUnpaidTasks(meta = {}) {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, meta.nonce, meta.timestamp)
    const res = await C.db
      .collection(C.COLL.tasks)
      .where({
        publisher_id: auth.uid,
        pay_status: 'unpaid',
        status: C.STATUS.PENDING,
        // 只清理 10 分钟前的未支付单，避免把刚付完、回调还没到的单误取消
        create_time: C.dbCmd.lt(Date.now() - 10 * 60 * 1000)
      })
      .update({
        status: C.STATUS.CANCELLED,
        cancel_time: Date.now(),
        cancel_reason: '支付未完成，批量清理'
      })
    return C.ok({ updated: res.updated || 0 }, `已清理 ${res.updated || 0} 个未支付订单`)
  },

  /* ---------------- 确认收货 ---------------- */

  async confirmReceipt(taskId, meta = {}) {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, meta.nonce, meta.timestamp)
    const task = await C.getTask(C.taskIdOf(taskId))
    C.assert(task.publisher_id === auth.uid, 403, '只能确认自己的订单')

    // 骑手点「已送达」时如果已经自动结算（AUTO_SETTLE_ON_DELIVER），
    // 用户再点确认收货不应该报「订单状态不对」，否则用户会以为出错了。
    if (task.status === C.STATUS.DONE) {
      return C.ok({ riderIncome: C.yuan(task.rider_income_cent), commission: C.yuan(task.commission_cent), already: true }, '订单已完成')
    }

    C.assert(task.status === C.STATUS.ONGOING, 400, '订单状态不对，不能确认收货')
    C.assert(task.pay_status === 'paid', 400, '订单还未支付')
    // 必须骑手先点「已送达」。否则接单后立刻确认收货 = 提前把托管款结算给骑手。
    C.assert(task.delivered_time > 0, 400, '骑手还没标记送达')

    const r = await C.settleTask(task, auth.uid)
    return C.ok(r, '已确认收货')
  },

  /* ---------------- 评价 ---------------- */

  async submitReview(data = {}) {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, data.nonce, data.timestamp)
    const task = await C.getTask(C.taskIdOf(data.taskId))
    C.assert(task.publisher_id === auth.uid, 403, '只能评价自己的订单')
    C.assert(task.status === C.STATUS.DONE, 400, '订单未完成，不能评价')

    const score = C.int(data.score, { min: 1, max: 5, name: '评分' })
    const content = C.str(data.content, { max: 200, name: '评价内容' })

    const exists = await C.db.collection(C.COLL.reviews).where({ task_id: task._id, from_id: auth.uid }).get()
    C.assert(!(exists.data && exists.data.length), 400, '已经评价过了')

    // 评价是所有用户都能看到的公开文本，违规成本最高，场景按「评论」传 2
    await C.checkText(auth.uid, content, 2)

    await C.db.collection(C.COLL.reviews).add({
      task_id: task._id,
      from_id: auth.uid,
      to_id: task.runner_id,
      score,
      content,
      create_time: Date.now()
    })

    if (task.runner_id) {
      const rider = await C.ensureProfile(task.runner_id)
      const count = (rider.rider_rating_count || 0) + 1
      const rating = Number((((rider.rating || 5) * (count - 1) + score) / count).toFixed(2))
      await C.db.collection(C.COLL.users).doc(task.runner_id).update({ rating, rider_rating_count: count })
    }
    return C.ok(null, '感谢评价')
  },

  /**
   * 评价列表。
   * - taskId：看某一单的评价（仅订单双方）
   * - riderId：看某个骑手的评价（登录用户都能看，但不返回评价人 uid/手机号）
   */
  async listReviews(params = {}) {
    const auth = await C.requireAuth(this)
    const page = C.int(params.page || 1, { min: 1, max: 999, name: '页码' })
    const pageSize = C.int(params.pageSize || 10, { min: 1, max: 50, name: '每页条数' })
    const taskId = params.taskId ? C.taskIdOf(params.taskId) : ''
    const riderId = C.str(params.riderId, { max: 64, name: '骑手ID' })
    C.assert(taskId || riderId, 400, '缺少查询条件')

    let where
    if (taskId) {
      const task = await C.getTask(taskId)
      C.assert(task.publisher_id === auth.uid || task.runner_id === auth.uid, 403, '只能看自己订单的评价')
      where = { task_id: taskId }
    } else {
      where = { to_id: riderId }
    }

    const [countRes, res] = await Promise.all([
      C.db.collection(C.COLL.reviews).where(where).count(),
      C.db
        .collection(C.COLL.reviews)
        .where(where)
        .orderBy('create_time', 'desc')
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .get()
    ])
    const rows = res.data || []

    // 补昵称/头像，但不下发 from_id，避免评价人被反查
    const profileMap = {}
    const fromIds = Array.from(new Set(rows.map((r) => r.from_id).filter(Boolean)))
    if (fromIds.length) {
      const pRes = await C.db.collection(C.COLL.users).where({ _id: C.dbCmd.in(fromIds) }).get()
      for (const p of pRes.data || []) profileMap[p._id] = p
    }

    let rating = null
    let ratingCount = 0
    if (riderId) {
      const p = await C.ensureProfile(riderId)
      rating = Number(p.rating) || 5
      ratingCount = Number(p.rider_rating_count) || 0
    }

    return C.ok({
      list: rows.map((r) => {
        const p = profileMap[r.from_id] || {}
        return {
          _id: r._id,
          score: Number(r.score) || 5,
          content: r.content || '',
          create_time: r.create_time,
          from_nickname: p.nickname || '同学',
          from_avatar: p.avatar || ''
        }
      }),
      total: countRes.total || 0,
      page,
      pageSize,
      rating,
      rating_count: ratingCount
    })
  },

  /** 骑手公开资料：昵称、头像、评分、完成单数；不返回真名/学号/手机号 */
  async getRiderProfile(riderId) {
    await C.requireAuth(this)
    const id = C.str(riderId, { min: 1, max: 64, name: '骑手ID', required: true })
    const p = await C.ensureProfile(id)
    C.assert((p.rider_status || 0) === 2, 404, '该骑手不存在')
    const done = await C.db
      .collection(C.COLL.tasks)
      .where({ runner_id: id, status: C.STATUS.DONE })
      .count()
    return C.ok({
      _id: id,
      nickname: p.nickname || '骑手',
      avatar: p.avatar || '',
      rating: Number(p.rating) || 5,
      rating_count: Number(p.rider_rating_count) || 0,
      done_count: done.total || 0
    })
  },

  /* ---------------- 图片上传 ---------------- */

  /**
   * 图片服务端中转上传。
   * 真机上客户端直传 OSS 需要配置 uploadFile 合法域名，没配就报
   * `uploadFile:fail url not in domain list`；这里改走云函数，只依赖 request 域名。
   */
  async uploadImage(data = {}) {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, data.nonce, data.timestamp)
    await C.rateLimit(auth, 'upload', 30, 10 * 60 * 1000)
    return C.ok(await C.uploadImageBase64(data.base64, { ext: data.ext, dir: data.dir, uid: auth.uid }), '上传成功')
  },

  /**
   * 服务端读取图片（base64）。
   * 客户端 <image> 依赖 downloadFile 域名白名单，云存储域名没配就裂图；
   * 这里让云函数把图取回来，客户端用 data URI 显示 / 预览。
   */
  async getImageData(fileID, offset = 0) {
    const auth = await C.requireAuth(this)
    await C.rateLimit(auth, 'image', 600, 60 * 1000)
    return C.ok(await C.imageDataOf(fileID, offset), 'ok')
  },

  /* ---------------- 订单内聊天 ---------------- */

  /** 拉消息（after>0 为增量轮询）；打开即已读 */
  async getChat(taskId, opts = {}) {
    const auth = await C.requireAuth(this)
    const task = await C.getTask(C.taskIdOf(taskId))
    return C.ok(await C.chatMessages(task, auth, opts))
  },

  async sendChat(taskId, content, meta = {}, type = 'text', thumb = '') {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, meta.nonce, meta.timestamp)
    const task = await C.getTask(C.taskIdOf(taskId))
    return C.ok(await C.chatSend(task, auth, content, { type, thumb }), '已发送')
  },

  async chatUnread(taskId) {
    const auth = await C.requireAuth(this)
    const task = await C.getTask(C.taskIdOf(taskId))
    return C.ok(await C.chatUnread(task, auth.uid))
  },

  async listChats() {
    const auth = await C.requireAuth(this)
    return C.ok(await C.chatConversations(auth.uid))
  },

  /* ---------------- 合并会话（按「人」，跨订单） ---------------- */

  /** 和某人的全部对话（跨我们之间的所有订单，一条时间线） */
  async getChatThread(peerId, opts = {}) {
    const auth = await C.requireAuth(this)
    return C.ok(await C.chatThreadWithPeer(C.str(peerId, { min: 1, max: 64, name: '对方', required: true }), auth, opts))
  },

  async sendChatThread(peerId, content, meta = {}, type = 'text', thumb = '') {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, meta.nonce, meta.timestamp)
    const pid = C.str(peerId, { min: 1, max: 64, name: '对方', required: true })
    return C.ok(await C.chatSendToPeer(pid, auth, content, { type, thumb }), '已发送')
  },

  /* ---------------- 协议 ---------------- */

  async acceptAgreement(data = {}) {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, data.nonce, data.timestamp)
    const version = C.str(data.version, { max: 20, name: '协议版本', required: true })
    await C.db.collection(C.COLL.agreements).add({
      user_id: auth.uid,
      version,
      role: 'user',
      create_time: Date.now()
    })
    return C.ok(null, '已同意')
  },

  /* ---------------- 反馈 / 注销申请 ---------------- */

  /**
   * 提交反馈。注销申请也走这里（type=delete_account），
   * 这样客服只需要看一个地方，不用在后台多开一张表。
   *
   * 注销不在这里直接删数据：先人工核对有没有进行中的订单、未提现余额，
   * 核对完再按隐私政策承诺的 15 个工作日处理。
   */
  async submitFeedback(data = {}) {
    const auth = await C.requireAuth(this)
    await C.checkNonce(auth, data.nonce, data.timestamp)
    const type = C.str(data.type || 'suggestion', { max: 20, name: '反馈类型' })
    const allowed = ['suggestion', 'complaint', 'bug', 'delete_account']
    C.assert(allowed.includes(type), 400, '反馈类型不对')
    const content = C.str(data.content, { min: 5, max: 500, name: '反馈内容', required: true })
    const contact = C.str(data.contact, { max: 50, name: '联系方式' })

    await C.rateLimit(auth, 'feedback', 5, 10 * 60 * 1000)

    // 注销申请先拦一下：有进行中的单或没提完的钱，删了会出问题
    if (type === 'delete_account') {
      const asPublisher = await C.db
        .collection(C.COLL.tasks)
        .where({ status: C.STATUS.ONGOING, publisher_id: auth.uid })
        .count()
      const asRunner = await C.db
        .collection(C.COLL.tasks)
        .where({ status: C.STATUS.ONGOING, runner_id: auth.uid })
        .count()
      C.assert(!(asPublisher.total > 0 || asRunner.total > 0), 400, '还有进行中的订单，完成或取消后再申请注销')
      const wallet = await C.db.collection(C.COLL.wallets).doc(auth.uid).get()
      const w = (wallet.data && wallet.data[0]) || {}
      C.assert(!(Number(w.balance_cent) > 0 || Number(w.frozen_cent) > 0), 400, '钱包里还有余额，提现后再申请注销')
      await C.db.collection(C.COLL.users).doc(auth.uid).update({
        deletion_requested_at: Date.now(),
        deletion_status: 'pending',
        update_time: Date.now()
      })
      await C.audit(C.AUDIT_ACTION.USER_DELETE_REQUEST, auth, {
        targetType: 'user',
        targetId: auth.uid,
        detail: { content: content.slice(0, 80) }
      })
    }

    await C.checkText(auth.uid, content, 2)

    await C.db.collection('xyyx-feedback').add({
      user_id: auth.uid,
      type,
      content,
      contact,
      status: 'new',
      create_time: Date.now()
    })

    return C.ok(
      null,
      type === 'delete_account' ? '注销申请已提交，15 天后自动处理；期间可在「我的」页撤回' : '已收到，我们会在 15 个工作日内答复'
    )
  },

  /**
   * 撤回注销申请（冷静期内）。
   */
  async cancelDeletion() {
    const auth = await C.requireAuth(this)
    const profile = await C.ensureProfile(auth.uid)
    C.assert(profile.deletion_status === 'pending', 400, '当前没有待处理的注销申请')
    await C.db.collection(C.COLL.users).doc(auth.uid).update({
      deletion_requested_at: 0,
      deletion_status: '',
      update_time: Date.now()
    })
    await C.audit(C.AUDIT_ACTION.USER_DELETE_CANCEL, auth, {
      targetType: 'user',
      targetId: auth.uid
    })
    return C.ok({ deletion_pending: false }, '已撤回注销申请')
  }
}

// 统一兜底：把业务异常(BizError)转成 { code, msg }，未知异常压成 500，
// 否则云函数会直接把异常抛给客户端，前端只能看到「用户函数代码异常」。
module.exports = Object.fromEntries(Object.entries(api).map(([k, fn]) => [k, C.guard(fn)]))