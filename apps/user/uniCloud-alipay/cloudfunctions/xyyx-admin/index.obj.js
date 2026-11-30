'use strict'
/**
 * xyyx-admin —— 管理后台云对象
 *
 * 只做后台需要的只读列表 + 骑手审核，所有方法必须先通过 requireAdmin：
 *   - 优先 xyyx-users.role === 'admin'
 *   - 没有扩展资料时回退 uni-id-users.role 包含 'admin'
 *
 * 管理后台不直接读数据库（xyyx-users 的 schema 禁止客户端读写），
 * 所有查询/审核都走这里，避免把管理权限散落到前端。
 */

const C = require('xyyx-common')

const UNI_USERS = 'uni-id-users'

const RIDER_STATUS_TEXT = { 0: '未申请', 1: '待审核', 2: '已通过', 3: '已拒绝' }
/** 意见反馈类型（与客户端 submitFeedback 的 type 对齐） */
const FEEDBACK_TYPE_TEXT = { suggestion: '产品建议', complaint: '投诉', bug: '遇到问题', delete_account: '注销账号' }

/** 退款进度 / 退款来源的展示文案 */
const REFUND_STATUS_TEXT = { processing: '退款中', success: '已退款', failed: '退款失败' }
const REFUND_SOURCE_TEXT = {
  cancel: '用户取消订单',
  edit_down: '修改订单降价',
  edit: '修改订单',
  admin: '管理员操作',
  dispute: '售后处理'
}

function roleText(uniUser, profile) {
  const roles = Array.isArray(uniUser && uniUser.role) ? uniUser.role : [uniUser && uniUser.role]
  if (roles.includes('admin')) return '管理员'
  if (profile && profile.role === 'rider') return '骑手'
  return '用户'
}

function timeOf(v) {
  return Number(v) || 0
}

async function profilesByIds(ids) {
  if (!ids.length) return {}
  const res = await C.db.collection(C.COLL.users).where({ _id: C.dbCmd.in(ids) }).get()
  const map = {}
  for (const p of res.data || []) map[p._id] = p
  return map
}

/**
 * 找出「账上写着退过款、但一张退款单都没有」的订单。
 *
 * 老版本取消订单只写了一条 refund 流水 + refund_cent，从没调过微信退款，
 * 这批订单必须补退，否则用户的钱就一直留在平台账上。
 */
async function scanLostRefundTasks(params = {}) {
  const limit = C.int(params.limit || 200, { min: 1, max: 500, name: '条数' })

  const taskRes = await C.db
    .collection(C.COLL.tasks)
    .where({ status: C.STATUS.CANCELLED, refund_cent: C.dbCmd.gt(0) })
    .orderBy('cancel_time', 'desc')
    .limit(limit)
    .get()
  const tasks = taskRes.data || []

  const ids = tasks.map((t) => t._id)
  let refunds = []
  if (ids.length) {
    const rr = await C.db.collection(C.COLL.refunds).where({ task_id: C.dbCmd.in(ids) }).limit(500).get()
    refunds = rr.data || []
  }
  const covered = new Set(refunds.map((r) => r.task_id))

  const missing = tasks
    .filter((t) => !covered.has(t._id))
    .map((t) => ({
      task_id: t._id,
      title: t.title || '',
      amount: C.yuan(t.amount_cent),
      refund: C.yuan(t.refund_cent),
      pay_mode: t.pay_mode || '',
      cancel_time: timeOf(t.cancel_time)
    }))

  return {
    scanned: tasks.length,
    missing,
    total: missing.length,
    lostAmount: C.yuan(missing.reduce((s, m) => s + Math.round(m.refund * 100), 0))
  }
}

const api = {
  async overview() {
    await C.requireAdmin(this)
    const [users, riders, pending, tasks, refunds, refundFail] = await Promise.all([
      C.db.collection(UNI_USERS).count(),
      C.db.collection(C.COLL.users).where({ rider_status: 2 }).count(),
      C.db.collection(C.COLL.users).where({ rider_status: 1 }).count(),
      C.db.collection(C.COLL.tasks).count(),
      C.db.collection(C.COLL.refunds).count(),
      C.db.collection(C.COLL.refunds).where({ status: 'failed' }).count()
    ])
    return C.ok({
      users: users.total,
      riders: riders.total,
      pendingRiders: pending.total,
      tasks: tasks.total,
      refunds: refunds.total,
      refundFailed: refundFail.total
    })
  },

  /**
   * 退款记录（只读，用来核对「钱到底退没退」）
   * params: { status: ''|processing|success|failed, page, pageSize, keyword }
   */
  async listRefunds(params = {}) {
    await C.requireAdmin(this)
    const page = C.int(params.page || 1, { min: 1, max: 9999, name: '页码' })
    const pageSize = C.int(params.pageSize || 20, { min: 1, max: 100, name: '每页条数' })
    const status = String(params.status || '')
    const keyword = String(params.keyword || '').trim().toLowerCase()

    const where = status ? { status } : {}
    const res = await C.db
      .collection(C.COLL.refunds)
      .where(where)
      .orderBy('create_time', 'desc')
      .limit(500)
      .get()

    const rows = (res.data || []).map((r) => ({
      _id: r._id,
      task_id: r.task_id || '',
      user_id: r.user_id || '',
      out_refund_no: r.out_refund_no || '',
      amount: C.yuan(r.amount_cent),
      amount_cent: r.amount_cent || 0,
      reason: r.reason || '',
      source: r.source || '',
      source_text: REFUND_SOURCE_TEXT[r.source || ''] || r.source || '',
      mode: r.mode || '',
      mode_text: r.mode === 'wechat' ? '微信原路退回' : '退回余额',
      status: r.status || '',
      status_text: REFUND_STATUS_TEXT[r.status || ''] || r.status || '',
      fail_reason: r.fail_reason || '',
      parts: r.parts || [],
      create_time: timeOf(r.create_time),
      finish_time: timeOf(r.finish_time)
    }))

    const filtered = keyword
      ? rows.filter((r) =>
          [r.task_id, r.user_id, r.out_refund_no, r.reason]
            .some((v) => String(v || '').toLowerCase().includes(keyword))
        )
      : rows

    const total = filtered.length
    const start = (page - 1) * pageSize
    return C.ok({
      list: filtered.slice(start, start + pageSize),
      total,
      page,
      pageSize,
      summary: {
        total: rows.length,
        failed: rows.filter((r) => r.status === 'failed').length,
        processing: rows.filter((r) => r.status === 'processing').length,
        amount: C.yuan(rows.filter((r) => r.status === 'success').reduce((s, r) => s + r.amount_cent, 0))
      }
    })
  },

  /**
   * 提现记录（1.11.0 起读 yyx-withdrawals：带微信转账真实状态）
   *
   * 提现已经接了微信「商家转账到零钱」，每笔都有一条提现单：
   *   pending/WAIT_USER_CONFIRM/TRANSFERING → 在途
   *   SUCCESS → 已到账
   *   FAIL/CANCELLED/EXPIRED → 失败（rolled_back=true 表示钱已退回余额）
   * 老数据只有 withdraw 流水（没有提现单），一并列出来，标成「历史记账」。
   */
  async listWithdrawals(params = {}) {
    await C.requireAdmin(this)
    const page = C.int(params.page || 1, { min: 1, max: 9999, name: '页码' })
    const pageSize = C.int(params.pageSize || 20, { min: 1, max: 100, name: '每页条数' })
    const keyword = String(params.keyword || '').trim().toLowerCase()
    const stateFilter = String(params.state || '').trim()

    const stateText = (s) => {
      const map = {
        pending: '提交中',
        ACCEPTED: '已受理',
        TRANSFERING: '转账中',
        PROCESSING: '转账中',
        WAIT_USER_CONFIRM: '待确认收款',
        SUCCESS: '已到账',
        FAIL: '转账失败',
        CANCELLED: '已取消',
        CANCELING: '取消中',
        EXPIRED: '已过期'
      }
      return map[s] || s || '历史记账'
    }

    let rows = []
    try {
      const res = await C.db
        .collection(C.COLL.withdrawals)
        .orderBy('create_time', 'desc')
        .limit(500)
        .get()
      rows = res.data || []
    } catch (e) {
      rows = []
    }

    // 老流水兜底：没有提现单的历史提现
    let legacy = []
    try {
      const txRes = await C.db
        .collection(C.COLL.transactions)
        .where({ type: C.TX_TYPE.WITHDRAW })
        .orderBy('create_time', 'desc')
        .limit(300)
        .get()
      const known = new Set(rows.map((r) => String(r.user_id) + ':' + (Number(r.amount_cent) || 0)))
      legacy = (txRes.data || [])
        .filter((t) => (Number(t.amount_cent) || 0) < 0)
        .filter((t) => !known.has(String(t.user_id) + ':' + Math.abs(Number(t.amount_cent) || 0)))
        .map((t) => ({
          _id: t._id,
          user_id: t.user_id || '',
          amount_cent: Math.abs(Number(t.amount_cent) || 0),
          state: '',
          fail_reason: '',
          legacy: true,
          create_time: t.create_time
        }))
    } catch (e) {
      legacy = []
    }

    const merged = rows
      .map((r) => ({
        _id: r._id,
        user_id: r.user_id || '',
        amount_cent: Number(r.amount_cent) || 0,
        state: r.state || '',
        rolled_back: Boolean(r.rolled_back),
        fail_reason: r.fail_reason || '',
        egress_ip: r.egress_ip || '',
        transfer_bill_no: r.transfer_bill_no || '',
        source: r.source || 'user',
        legacy: false,
        create_time: r.create_time
      }))
      .concat(legacy)

    const profileMap = await profilesByIds(Array.from(new Set(merged.map((r) => r.user_id).filter(Boolean))))

    const all = merged
      .sort((a, b) => (Number(b.create_time) || 0) - (Number(a.create_time) || 0))
      .map((r) => {
        const p = profileMap[r.user_id] || {}
        return {
          _id: r._id,
          out_bill_no: r.legacy ? '' : r._id,
          user_id: r.user_id,
          nickname: p.nickname || '未知用户',
          // 后台对账要看真人：用实名 + 完整手机号，别再给脱敏号
          // （这是 requireAdmin 之后的接口，用户端/骑手端拿不到这些字段）
          real_name: p.real_name || '',
          mobile: p.mobile || '',
          amount: C.yuan(r.amount_cent),
          amount_cent: r.amount_cent,
          state: r.state,
          state_text: r.legacy ? '历史记账（无转账单）' : stateText(r.state),
          rolled_back: r.rolled_back,
          fail_reason: r.fail_reason,
          egress_ip: r.egress_ip || '',
          transfer_bill_no: r.transfer_bill_no,
          source: r.source,
          legacy: r.legacy,
          can_retry: !r.legacy && ['FAIL', 'CANCELLED', 'EXPIRED'].indexOf(r.state) >= 0,
          create_time: timeOf(r.create_time)
        }
      })

    const keywordHit = keyword
      ? all.filter((r) => [r.user_id, r.nickname, r.real_name, r.mobile, r.out_bill_no, r.fail_reason].some((v) => String(v || '').toLowerCase().includes(keyword)))
      : all
    const filtered = stateFilter ? keywordHit.filter((r) => r.state === stateFilter) : keywordHit

    const start = (page - 1) * pageSize
    return C.ok({
      list: filtered.slice(start, start + pageSize),
      total: filtered.length,
      page,
      pageSize,
      summary: {
        count: filtered.length,
        // 总额只统计「真正打出去的钱」（已到账），不要把失败/在途也算进去
        amount: C.yuan(
          filtered
            .filter((r) => r.state === 'SUCCESS')
            .reduce((s, r) => s + r.amount_cent, 0)
        ),
        amount_all: C.yuan(filtered.reduce((s, r) => s + r.amount_cent, 0)),
        // 待确认金额：微信已受理、等骑手在微信里点「确认收款」的那部分钱
        pending_amount: C.yuan(
          filtered
            .filter((r) => r.state === 'WAIT_USER_CONFIRM')
            .reduce((s, r) => s + r.amount_cent, 0)
        ),
        success: filtered.filter((r) => r.state === 'SUCCESS').length,
        inflight: filtered.filter((r) => ['pending', 'ACCEPTED', 'TRANSFERING', 'PROCESSING', 'WAIT_USER_CONFIRM'].indexOf(r.state) >= 0).length,
        failed: filtered.filter((r) => ['FAIL', 'CANCELLED', 'EXPIRED'].indexOf(r.state) >= 0).length,
        returned: filtered.filter((r) => r.rolled_back).length
      }
    })
  },

  /** 人工标记「这笔其实已经到账」：微信查询被 IP 白名单挡住时，管理员核对后手工纠正 */
  async markWithdrawPaid(params = {}) {
    const auth = await C.requireAdmin(this)
    const no = C.str(params.outBillNo || params._id, { min: 6, max: 64, name: '提现单号', required: true })
    const pay = uniCloud.importObject('xyyx-pay', { customUI: true })
    const r = await pay.markWithdrawPaid({ outBillNo: no, operator: auth.uid })
    return C.ok(r.data || {}, r.msg || '已标记为已到账')
  },

  /** 后台对账一笔提现（以微信侧状态为准，纠正「已到账却显示失败」这类问题） */
  async reconcileWithdraw(params = {}) {
    const auth = await C.requireAdmin(this)
    const no = C.str(params.outBillNo || params._id, { min: 6, max: 64, name: '提现单号', required: true })
    const pay = uniCloud.importObject('xyyx-pay', { customUI: true })
    const r = await pay.reconcileWithdraw({ outBillNo: no, operator: auth.uid })
    return C.ok(r.data || {}, r.msg || '已对账')
  },

  /** 后台查云函数出口 IP（配商家转账「接口安全IP」白名单用） */
  async egressIp() {
    await C.requireAdmin(this)
    const pay = uniCloud.importObject('xyyx-pay', { customUI: true })
    const r = await pay.checkEgressIp()
    return C.ok(r.data || {}, r.msg || 'ok')
  },

  /** 后台触发一次在途提现状态同步（等同定时任务里那一步，方便手动核对） */
  async syncWithdrawals() {
    await C.requireAdmin(this)
    const pay = uniCloud.importObject('xyyx-pay', { customUI: true })
    const r = await pay.syncWithdrawals()
    return C.ok(r.data || {}, r.msg || '已同步')
  },

  /** 后台重发一笔失败/过期的提现（钱之前已经退回余额，这里重新扣一次再发起转账） */
  async reissueWithdraw(params = {}) {
    const auth = await C.requireAdmin(this)
    const no = C.str(params.outBillNo || params._id, { min: 6, max: 64, name: '提现单号', required: true })
    const res = await C.db.collection(C.COLL.withdrawals).doc(no).get()
    const doc = res.data && res.data[0]
    C.assert(doc, 404, '提现单不存在')
    C.assert(['FAIL', 'CANCELLED', 'EXPIRED'].indexOf(doc.state) >= 0, 400, '只有失败/取消/过期的提现才能重发')

    const pay = uniCloud.importObject('xyyx-pay', { customUI: true })
    const r = await pay.reissueWithdraw({ outBillNo: no, operator: auth.uid })
    return C.ok(r.data || {}, r.msg || '已重新发起转账')
  },

  /**
   * 管理员手动重试一笔失败的退款（钱退不出去时人工兜一下）
   */
  async retryRefund(params = {}) {
    const auth = await C.requireAdmin(this)
    const refundId = C.str(params.refundId || params._id, { min: 8, max: 64, name: '退款单号', required: true })
    const res = await C.db.collection(C.COLL.refunds).doc(refundId).get()
    const refund = res.data && res.data[0]
    C.assert(refund, 404, '退款单不存在')
    C.assert(refund.status !== 'success', 400, '这笔已经退成功了')

    // 重新登记一次（失败时已经把额度还回去了，这里重新占用）
    const task = await C.getTask(refund.task_id)
    const retry = await C.beginRefund({
      task,
      amountCent: refund.amount_cent,
      reason: refund.reason || '管理员重试退款',
      source: refund.source || 'admin',
      operator: auth.uid
    })
    return C.ok({ refundId: retry.refundId, needWxRefund: retry.needWxRefund }, '已重新发起退款')
  },

  /**
   * 扫描「账上写着退过款、但其实一张退款单都没有」的历史订单。
   *
   * 背景：老版本的取消退款只在流水表写了一条 refund 记录、把 refund_cent 加上去，
   * 从来没调用过微信退款接口。这批订单在系统里看起来「已退款」，
   * 用户的钱其实还在平台账上 —— 就是这次反馈「1 块钱没退」的那批。
   *
   * 判定依据：status=已取消 且 refund_cent>0 且 yyx-refunds 里查不到该订单的退款单。
   */
  async scanLostRefunds(params = {}) {
    await C.requireAdmin(this)
    return C.ok(await scanLostRefundTasks(params))
  },

  /**
   * 给上面扫出来的订单补退。
   * 必须带 confirm=true 才真的动钱，否则只返回预检结果。
   */
  async repairLostRefunds(params = {}) {
    const auth = await C.requireAdmin(this)
    const preview = await scanLostRefundTasks(params)
    if (params.confirm !== true) {
      return C.ok(preview, '这是预检结果（不会动钱），传 confirm=true 才真正退款')
    }

    const list = preview.missing || []
    const done = []

    for (const item of list) {
      try {
        const task = await C.getTask(item.task_id)
        const amountCent = Number(task.refund_cent) || 0
        if (!amountCent) continue

        // 老数据把 refund_cent 记成「已退」，但根本没退过。
        // 先清掉这个假账，否则 beginRefund 会认为「可退金额已经用完了」。
        await C.db.collection(C.COLL.tasks).doc(task._id).update({
          refund_cent: 0,
          refund_status: '',
          refund_fail_reason: '',
          update_time: Date.now()
        })
        task.refund_cent = 0
        task.refund_status = ''

        const r = await C.beginRefund({
          task,
          amountCent,
          reason: '历史订单补退（旧版本只记账未退款）',
          source: 'admin',
          operator: auth.uid
        })
        done.push({ task_id: item.task_id, amount: r.amount, status: r.status, refundId: r.refundId })
      } catch (e) {
        done.push({ task_id: item.task_id, error: (e && e.message) || '补退失败' })
      }
    }

    const okCount = done.filter((d) => !d.error).length
    return C.ok({ count: done.length, ok: okCount, done }, `已补退 ${okCount} 笔，失败 ${done.length - okCount} 笔`)
  },

  /**
   * 读取系统配置（抽佣比例、退款通道费率、金额区间、提现下限…）
   * 返回「当前生效值 + 代码兜底默认值」，方便后台做「恢复默认」。
   */
  async getSettings() {
    await C.requireAdmin(this)
    const current = await C.loadSettings(true)
    return C.ok({
      current,
      defaults: C.DEFAULT_SETTINGS,
      /** 金额区间之类的元值，顺便算好分，前端不用再乘 100 */
      derived: {
        minOrderCent: Math.round(current.minOrderYuan * 100),
        maxOrderCent: Math.round(current.maxOrderYuan * 100),
        minWithdrawCent: Math.round(current.minWithdrawYuan * 100)
      }
    })
  },

  /**
   * 保存系统配置。只接受白名单字段，数值会被 clamp 到合理区间（normalizeSettings），
   * 存完立即生效（内存缓存同步刷新，其它实例 60 秒内生效）。
   */
  async updateSettings(params = {}) {
    const auth = await C.requireAdmin(this)
    const patch = C.pick(params, Object.keys(C.DEFAULT_SETTINGS))
    C.assert(Object.keys(patch).length > 0, 400, '没有要修改的配置')

    // 抽佣/退款费率支持两种写法：0.05 或 5（百分比），大于 1 的按百分比理解
    if (patch.commissionRate !== undefined && Number(patch.commissionRate) > 1) {
      patch.commissionRate = Number(patch.commissionRate) / 100
    }
    if (patch.refundFeeRate !== undefined && Number(patch.refundFeeRate) > 1) {
      patch.refundFeeRate = Number(patch.refundFeeRate) / 100
    }

    const saved = await C.saveSettings(patch, auth.uid)
    return C.ok(saved, '已保存，立即生效')
  },

  /** 恢复默认配置 */
  async resetSettings() {
    const auth = await C.requireAdmin(this)
    const saved = await C.saveSettings(C.DEFAULT_SETTINGS, auth.uid)
    return C.ok(saved, '已恢复默认配置')
  },

  /**
   * 用户列表（uni-id-users 为主，xyyx-users 补充骑手资料）
   * params: { page, pageSize, keyword }
   */
  async listUsers(params = {}) {
    await C.requireAdmin(this)
    const page = C.int(params.page || 1, { min: 1, max: 9999, name: '页码' })
    const pageSize = C.int(params.pageSize || 20, { min: 1, max: 100, name: '每页条数' })
    const keyword = String(params.keyword || '').trim().toLowerCase()

    // 开发期数据量可控；先取最近 1000 个账号，再在内存里补资料/搜索/分页。
    const uniRes = await C.db.collection(UNI_USERS)
      .orderBy('register_date', 'desc')
      .limit(1000)
      .get()
    const uniUsers = uniRes.data || []
    const ids = uniUsers.map((u) => u._id)
    const pMap = await profilesByIds(ids)

    let rows = uniUsers.map((u) => {
      const p = pMap[u._id] || {}
      const roles = Array.isArray(u.role) ? u.role : [u.role]
      const score = C.creditScoreOf(p)
      return {
        _id: u._id,
        username: u.username || '',
        nickname: p.nickname || u.nickname || '',
        mobile: p.mobile || u.mobile || '',
        role: roles.filter(Boolean),
        roleText: roleText(u, p),
        status: u.status === undefined ? 0 : u.status,
        register_date: timeOf(u.register_date) || timeOf(p.create_time),
        last_login_date: timeOf(u.last_login_date),
        rider_status: p.rider_status || 0,
        rider_status_text: RIDER_STATUS_TEXT[p.rider_status || 0] || '未申请',
        real_name: p.real_name || '',
        // 学号完整下发（15 位），另外给一份分段展示串，后台表格不会再挤成一团
        student_no: C.parseStudentNo(p.student_no).digits,
        student_no_display: C.parseStudentNo(p.student_no).display,
        rider_apply_time: timeOf(p.rider_apply_time),
        credit_score: score,
        credit_level: C.creditLevelOf(score).text
      }
    })

    if (keyword) {
      // 学号可能被粘成「2025 122114 04009」或 15 位连写，两种都要能搜到
      const keywordNoSpace = keyword.replace(/\s+/g, '')
      rows = rows.filter((r) =>
        [r.username, r.nickname, r.mobile, r._id, r.real_name, r.student_no]
          .some((v) => String(v || '').toLowerCase().includes(keyword)) ||
        (keywordNoSpace && String(r.student_no || '').includes(keywordNoSpace))
      )
    }

    const total = rows.length
    const start = (page - 1) * pageSize
    return C.ok({
      list: rows.slice(start, start + pageSize),
      total,
      page,
      pageSize
    })
  },

  /**
   * 骑手申请列表
   * params: { status: 0全部|1待审核|2已通过|3已拒绝, page, pageSize }
   */
  async listRiders(params = {}) {
    await C.requireAdmin(this)
    const status = params.status ? C.int(params.status, { min: 1, max: 3, name: '状态' }) : 0
    const page = C.int(params.page || 1, { min: 1, max: 9999, name: '页码' })
    const pageSize = C.int(params.pageSize || 20, { min: 1, max: 100, name: '每页条数' })

    const where = status ? { rider_status: status } : { rider_status: C.dbCmd.in([1, 2, 3]) }
    const col = C.db.collection(C.COLL.users)
    // 分页下推到数据库：之前是「一次取 1000 条再切片」，
    // 现在每条还带一张学籍截图缩略图（~100KB），全量拉会把云函数内存顶爆。
    const countRes = await col.where(where).count()
    const res = await col
      .where(where)
      .orderBy('rider_apply_time', 'desc')
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .get()
    const rows = (res.data || []).map((p) => {
      const student = C.parseStudentNo(p.student_no)
      const score = C.creditScoreOf(p)
      const level = C.creditLevelOf(score)
      return {
        _id: p._id,
        nickname: p.nickname || '',
        mobile: p.mobile || '',
        real_name: p.real_name || '',
        student_no: student.digits,
        student_no_display: student.display,
        student_no_valid: student.valid,
        // 学籍截图：缩略图直接画在列表里；点开再看原图（readRiderProof）
        student_proof: p.student_proof || '',
        student_proof_thumb: p.student_proof_thumb || '',
        rider_status: p.rider_status || 0,
        rider_status_text: RIDER_STATUS_TEXT[p.rider_status || 0] || '未申请',
        rider_apply_time: timeOf(p.rider_apply_time),
        rider_review_time: timeOf(p.rider_review_time),
        rider_reject_reason: p.rider_reject_reason || '',
        // 信誉分：后台可改，列表里直接看当前分和等级
        credit_score: score,
        credit_level: level.text,
        credit_level_key: level.key,
        credit_score_reason: p.credit_score_reason || '',
        credit_score_updated_time: timeOf(p.credit_score_updated_time)
      }
    })
    return C.ok({
      list: rows,
      total: Number(countRes.total) || 0,
      page,
      pageSize
    })
  },

  /**
   * 读某个骑手申请的原图（学籍截图），返回 data URI 给后台直接画。
   * 为什么要这个：缩略图是客户端压的，字可能糊；审核要看清学号和姓名就得看原图。
   * 云存储临时链接会过期、还要配域名，所以走和客户端看图同一条「分片读库」的路。
   */
  async readRiderProof(params = {}) {
    await C.requireAdmin(this)
    const userId = C.str(params.userId || params._id, { min: 1, max: 64, name: '用户ID', required: true })
    const res = await C.db.collection(C.COLL.users).doc(userId).get()
    const p = (res.data && res.data[0]) || null
    C.assert(p, 404, '用户不存在')
    const fileID = String(p.student_proof || '')
    C.assert(fileID, 404, '该申请没有上传学籍截图')

    const parts = []
    let offset = 0
    let mime = 'image/jpeg'
    for (let i = 0; i < 40; i++) {
      const chunk = await C.imageDataOf(fileID, offset)
      if (!chunk || !chunk.base64) break
      parts.push(chunk.base64)
      if (chunk.mime) mime = chunk.mime
      if (chunk.done === undefined || chunk.done) break
      const next = Number(chunk.offset) + Number(chunk.chunk)
      if (!Number.isFinite(next) || next <= offset) break
      offset = next
    }
    C.assert(parts.length > 0, 500, '截图读取失败，可能已被清理')
    return C.ok({ dataUri: 'data:' + mime + ';base64,' + parts.join('') })
  },

  /**
   * 审核骑手
   * params: { userId, action: 'approve'|'reject', reason }
   */
  async reviewRider(params = {}) {
    const auth = await C.requireAdmin(this)
    const userId = C.str(params.userId || params._id, { min: 1, max: 64, name: '用户ID', required: true })
    const action = String(params.action || '')
    C.assert(action === 'approve' || action === 'reject', 400, 'action 只能是 approve / reject')
    const reason = C.str(params.reason, { max: 100, name: '拒绝原因' })

    const res = await C.db.collection(C.COLL.users).doc(userId).get()
    const profile = (res.data && res.data[0]) || null
    C.assert(profile, 404, '用户不存在')

    const now = Date.now()
    if (action === 'approve') {
      C.assert(profile.rider_status === 1 || profile.rider_status === 3, 400, '该用户不是待审核/已拒绝状态')
      await C.db.collection(C.COLL.users).doc(userId).update({
        rider_status: 2,
        role: profile.role === 'admin' ? 'admin' : 'rider',
        rider_approved_time: now,
        rider_review_time: now,
        rider_review_by: auth.uid,
        rider_reject_reason: ''
      })
      await C.audit(C.AUDIT_ACTION.RIDER_REVIEW, auth, {
        targetType: 'user',
        targetId: userId,
        detail: { action: 'approve', from: profile.rider_status }
      })
      return C.ok({ status: 2 }, '已通过骑手审核')
    }

    C.assert(profile.rider_status === 1 || profile.rider_status === 2, 400, '该用户不是待审核/已通过状态')
    await C.db.collection(C.COLL.users).doc(userId).update({
      rider_status: 3,
      rider_review_time: now,
      rider_review_by: auth.uid,
      rider_reject_reason: reason || '审核未通过'
    })
    await C.audit(C.AUDIT_ACTION.RIDER_REVIEW, auth, {
      targetType: 'user',
      targetId: userId,
      detail: { action: 'reject', reason: reason || '审核未通过', from: profile.rider_status }
    })
    return C.ok({ status: 3 }, '已拒绝骑手申请')
  },

  /**
   * 修改骑手信誉分（仅后台）
   * params: { userId, score: 0-100, reason }
   *
   * 只允许改「已通过审核」的骑手；每次变动都会写一条 xyyx-credit-logs 流水，
   * 后台「订单记录 / 信誉记录」和骑手本人都能查到这一分是谁、因为什么改的。
   */
  async setRiderCredit(params = {}) {
    const auth = await C.requireAdmin(this)
    const userId = C.str(params.userId || params._id, { min: 1, max: 64, name: '用户ID', required: true })
    const score = C.int(params.score, {
      min: C.CREDIT_SCORE_MIN,
      max: C.CREDIT_SCORE_MAX,
      name: '信誉分'
    })
    const reason = C.str(params.reason, { max: 100, name: '调整原因' })

    const res = await C.db.collection(C.COLL.users).doc(userId).get()
    const profile = (res.data && res.data[0]) || null
    C.assert(profile, 404, '用户不存在')
    C.assert((profile.rider_status || 0) === 2, 400, '只能调整已通过审核的骑手')

    const r = await C.adjustCredit({
      userId,
      profile,
      score,
      type: 'admin',
      reason: reason || '管理员调整',
      operator: auth.uid
    })
    const level = C.creditLevelOf(r.after)
    if (r.changed) {
      await C.audit(C.AUDIT_ACTION.RIDER_CREDIT_SET, auth, {
        targetType: 'user',
        targetId: userId,
        detail: { from: r.before, to: r.after, delta: r.delta, reason: reason || '管理员调整' }
      })
    }
    return C.ok(
      { credit_score: r.after, credit_level: level.text, credit_level_key: level.key, before: r.before },
      r.changed ? `信誉分已改为 ${r.after}` : '信誉分没有变化'
    )
  },

  /** 信誉分流水（后台查）：可按骑手 userId / 订单 taskId 过滤 */
  async listCreditLogs(params = {}) {
    await C.requireAdmin(this)
    const userId = C.str(params.userId, { max: 64, name: '用户ID' })
    const taskId = C.str(params.taskId, { max: 64, name: '订单ID' })
    const limit = params.limit ? C.int(params.limit, { min: 1, max: 200, name: '条数' }) : 50
    const list = await C.creditLogsOf({ userId, taskId, limit })
    return C.ok({ list, total: list.length })
  },

  /**
   * 订单记录（后台只读）
   * params: { status: 0全部|1待接单|2进行中|3已完成|4已取消|5售后, page, pageSize, keyword }
   *
   * 订单上带骑手当前信誉分，方便后台对照「这一单放弃/取消对骑手信誉的影响」。
   * 具体的加减分原因在 listCreditLogs({ taskId }) 里查。
   */
  async listOrders(params = {}) {
    await C.requireAdmin(this)
    const status = params.status ? C.int(params.status, { min: 1, max: 5, name: '状态' }) : 0
    const page = C.int(params.page || 1, { min: 1, max: 9999, name: '页码' })
    const pageSize = C.int(params.pageSize || 20, { min: 1, max: 100, name: '每页条数' })
    const keyword = String(params.keyword || '').trim().toLowerCase()

    const where = status ? { status } : {}
    // 开发/校园场景数据量可控：先取最近 500 单，补资料后搜索、分页都在内存里做
    const res = await C.db
      .collection(C.COLL.tasks)
      .where(where)
      .orderBy('create_time', 'desc')
      .limit(500)
      .get()
    const tasks = res.data || []

    const profileMap = await profilesByIds(
      Array.from(new Set(tasks.map((t) => t.runner_id || t.publisher_id).filter(Boolean)))
    )

    let rows = tasks.map((t) => {
      const runner = profileMap[t.runner_id] || {}
      const publisher = profileMap[t.publisher_id] || {}
      const score = C.creditScoreOf(runner)
      return {
        _id: t._id,
        title: t.title || '',
        type: t.type || 0,
        type_text: C.TASK_TYPE[t.type] || '其他',
        status: t.status || 0,
        status_text: C.STATUS_TEXT[t.status] || '',
        amount: C.yuan(t.amount_cent),
        amount_cent: Number(t.amount_cent) || 0,
        rider_income: C.yuan(t.rider_income_cent),
        refund: C.yuan(C.refundedNetCentOf(t)),
        publisher_id: t.publisher_id || '',
        publisher_nickname: publisher.nickname || t.publisher_name || '',
        runner_id: t.runner_id || '',
        runner_nickname: runner.nickname || t.runner_nickname || '',
        runner_real_name: runner.real_name || '',
        runner_mobile: runner.mobile || '',
        runner_credit_score: score,
        runner_credit_level: C.creditLevelOf(score).text,
        runner_credit_level_key: C.creditLevelOf(score).key,
        create_time: timeOf(t.create_time),
        accept_time: timeOf(t.accept_time),
        complete_time: timeOf(t.complete_time),
        cancel_time: timeOf(t.cancel_time),
        abandon_reason: t.abandon_reason || '',
        cancel_reason: t.cancel_reason || ''
      }
    })

    if (keyword) {
      rows = rows.filter((r) =>
        [r._id, r.title, r.publisher_id, r.publisher_nickname, r.runner_id, r.runner_nickname, r.runner_real_name]
          .some((v) => String(v || '').toLowerCase().includes(keyword))
      )
    }

    const total = rows.length
    const start = (page - 1) * pageSize
    return C.ok({
      list: rows.slice(start, start + pageSize),
      total,
      page,
      pageSize
    })
  },

  /**
   * 审计日志列表（后台「操作记录」页用）
   * params: { limit, action, uid, targetId, since }
   */
  async listAuditLogs(params = {}) {
    await C.requireAdmin(this)
    const data = await C.listAuditLogs(params)
    return C.ok(data)
  },

  /**
   * 意见反馈列表
   * params: { status: ''|'new'|'done', type, page, pageSize }
   */
  async listFeedback(params = {}) {
    await C.requireAdmin(this)
    const page = C.int(params.page || 1, { min: 1, max: 9999, name: '页码' })
    const pageSize = C.int(params.pageSize || 20, { min: 1, max: 100, name: '每页条数' })
    const where = { _id: C.dbCmd.exists(true) }
    if (params.status) where.status = String(params.status)
    if (params.type) where.type = String(params.type)

    const col = C.db.collection('xyyx-feedback')
    const countRes = await col.where(where).count()
    const res = await col
      .where(where)
      .orderBy('create_time', 'desc')
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .get()

    const list = (res.data || []).map((f) => ({
      _id: f._id,
      user_id: f.user_id || '',
      type: f.type || '',
      type_text: FEEDBACK_TYPE_TEXT[f.type] || f.type || '',
      content: f.content || '',
      contact: f.contact || '',
      status: f.status || 'new',
      create_time: f.create_time || 0,
      time_text: f.create_time
        ? new Date(Number(f.create_time) + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16)
        : ''
    }))
    return C.ok({ list, total: Number(countRes.total) || 0, page, pageSize })
  },

  /** 标记反馈已处理 / 恢复待处理 */
  async markFeedback(params = {}) {
    const auth = await C.requireAdmin(this)
    const id = C.str(params.id, { min: 1, max: 64, name: '反馈ID', required: true })
    const status = params.status === 'done' ? 'done' : 'new'
    await C.db.collection('xyyx-feedback').doc(id).update({
      status: status,
      update_time: Date.now(),
      update_by: auth.uid
    })
    await C.audit(C.AUDIT_ACTION.FEEDBACK_MARK, auth, {
      targetType: 'feedback',
      targetId: id,
      detail: { status: status }
    })
    return C.ok({ id: id, status: status }, status === 'done' ? '已标记处理' : '已恢复待处理')
  },

  /**
   * 封禁 / 解封账号
   * params: { userId, hours, reason }  hours<=0 表示解封
   */
  async setUserBan(params = {}) {
    const auth = await C.requireAdmin(this)
    const userId = C.str(params.userId, { min: 1, max: 64, name: '用户ID', required: true })
    C.assert(userId !== auth.uid, 400, '不能封禁自己')
    const hours = Number(params.hours) || 0
    const until = hours > 0 ? Date.now() + hours * 3600 * 1000 : 0
    const patch = await C.setUserBan(userId, until, params.reason)
    await C.audit(C.AUDIT_ACTION.USER_BAN, auth, {
      targetType: 'user',
      targetId: userId,
      detail: { hours: hours, reason: String(params.reason || '').slice(0, 100), until: patch.banned_until }
    })
    return C.ok({ banned_until: patch.banned_until || 0 }, hours > 0 ? '已封禁' : '已解封')
  },

  /* ---------------- 管理员账号 ---------------- */

  /** 管理员列表 */
  async listAdmins() {
    await C.requireAdmin(this)
    const data = await C.listAdmins()
    return C.ok(data)
  },

  /**
   * 新建管理员账号
   * params: { username, password, nickname }
   *
   * 密码只以 scrypt 哈希入库，任何人（包括这里）都读不回来。
   * 创建完让对方直接用这个用户名 + 密码登录管理后台。
   */
  async createAdmin(params = {}) {
    const auth = await C.requireAdmin(this)
    const res = await C.createAdminAccount({
      username: params.username,
      password: params.password,
      nickname: params.nickname
    })
    await C.audit(C.AUDIT_ACTION.ADMIN_CREATE, auth, {
      targetType: 'uni-id-user',
      targetId: res.uid,
      detail: { username: res.username, nickname: res.nickname }
    })
    return C.ok({ uid: res.uid, username: res.username }, '管理员已创建，请让对方用这个账号登录后台')
  },

  /**
   * 改管理员昵称
   * params: { uid, nickname }
   */
  async updateAdmin(params = {}) {
    const auth = await C.requireAdmin(this)
    const res = await C.setAdminNickname(params.uid || params.userId, params.nickname)
    await C.audit(C.AUDIT_ACTION.ADMIN_UPDATE, auth, {
      targetType: 'uni-id-user',
      targetId: res.uid,
      detail: { nickname: res.nickname }
    })
    return C.ok({ uid: res.uid, nickname: res.nickname }, '昵称已更新')
  },

  /**
   * 撤销管理员
   * params: { uid }
   */
  async revokeAdmin(params = {}) {
    const auth = await C.requireAdmin(this)
    const res = await C.revokeAdmin(params.uid, auth.uid)
    await C.audit(C.AUDIT_ACTION.ADMIN_REVOKE, auth, {
      targetType: 'uni-id-user',
      targetId: res.uid,
      detail: { username: res.username }
    })
    return C.ok({ uid: res.uid }, '已撤销管理员权限')
  }
}

module.exports = Object.fromEntries(Object.entries(api).map(([k, fn]) => [k, C.guard(fn)]))
