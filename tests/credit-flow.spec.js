'use strict'
/**
 * 骑手信誉分 / 订单记录联动的回归测试
 *
 * 覆盖：
 *   - 后台改信誉分（0-100 校验、只改已通过骑手、写流水 + 审计）
 *   - 骑手放弃订单自动扣分，流水里带订单号/标题
 *   - 订单记录里能查到骑手当前信誉分
 *   - 提现记录后台返回真实姓名 + 完整手机号
 *
 * 运行：node tests/credit-flow.spec.js
 */

const { createEnv } = require('./fake-uni')

let passed = 0
const failures = []

function ok(cond, label, extra) {
  if (cond) {
    passed++
    console.log('  [OK] ' + label)
  } else {
    failures.push(label + (extra ? ' -> ' + JSON.stringify(extra) : ''))
    console.log('  [FAIL] ' + label + (extra ? ' -> ' + JSON.stringify(extra) : ''))
  }
}

function eq(actual, expect, label) {
  ok(actual === expect, label, { actual, expect })
}

async function main() {
  const env = createEnv({ uid: 'admin-1' })
  const { C, riderObj, adminObj, meta, coll, addDoc, get, setUid, call } = env

  addDoc('xyyx-users', { _id: 'admin-1', nickname: 'admin', role: 'admin' })
  addDoc('xyyx-users', {
    _id: 'rider-1',
    nickname: 'rider',
    role: 'rider',
    rider_status: 2,
    rating: 5,
    mobile: '13800000001',
    real_name: '张三'
  })
  addDoc('xyyx-users', {
    _id: 'rider-2',
    nickname: 'rider2',
    role: 'rider',
    rider_status: 2,
    mobile: '13800000002',
    real_name: '李四'
  })
  addDoc('xyyx-users', {
    _id: 'rider-pending',
    nickname: 'pending',
    role: 'user',
    rider_status: 1,
    mobile: '13800000003'
  })
  addDoc('xyyx-users', { _id: 'pub-user', nickname: 'pub', role: 'user', rider_status: 0 })

  // 一单正在骑手手里的订单，用于测试「放弃订单扣分」
  addDoc('xyyx-tasks', {
    _id: 'task-credit-1',
    title: '东门驿站取快递',
    type: 1,
    amount_cent: 1000,
    pay_status: 'paid',
    status: C.STATUS.ONGOING,
    publisher_id: 'pub-user',
    runner_id: 'rider-1',
    accept_time: Date.now() - 60000,
    create_time: Date.now() - 120000
  })

  console.log('\n== 后台改信誉分 ==')

  // 老账号没有 credit_score，按默认 100 算
  eq(C.creditScoreOf(get('xyyx-users', 'rider-1')), 100, '没有 credit_score 的老账号默认 100')

  let res = await call(adminObj.listRiders, { status: 2, page: 1, pageSize: 20 })
  eq(res.code, 0, '管理员可以查骑手列表')
  const row1 = (res.data.list || []).find((r) => r._id === 'rider-1')
  ok(!!row1, '骑手列表包含 rider-1')
  eq(row1.credit_score, 100, '骑手列表下发信誉分')
  eq(row1.credit_level, '优秀', '骑手列表下发信誉等级')

  res = await call(adminObj.setRiderCredit, { userId: 'rider-1', score: 80, reason: '迟到一次' })
  eq(res.code, 0, '管理员可以修改骑手信誉分')
  eq(res.data.credit_score, 80, '返回修改后的分值')
  eq(res.data.credit_level, '良好', '返回信誉等级')
  eq(get('xyyx-users', 'rider-1').credit_score, 80, '信誉分已写入档案')
  eq(get('xyyx-users', 'rider-1').credit_score_reason, '迟到一次', '调整原因已写入档案')

  const logsAfterAdmin = Array.from(coll('xyyx-credit-logs').values())
  eq(logsAfterAdmin.length, 1, '后台改分写了一条信誉流水')
  eq(logsAfterAdmin[0].type, 'admin', '流水类型是 admin')
  eq(logsAfterAdmin[0].delta, -20, '流水记录 -20 分')
  eq(logsAfterAdmin[0].before_score, 100, '流水记录变动前分值')
  eq(logsAfterAdmin[0].after_score, 80, '流水记录变动后分值')

  const audits = Array.from(coll('xyyx-audit-logs').values())
  ok(audits.some((a) => a.action === C.AUDIT_ACTION.RIDER_CREDIT_SET), '写入了 rider.credit.set 审计日志')

  res = await call(adminObj.setRiderCredit, { userId: 'rider-1', score: 80, reason: '重复保存' })
  eq(res.code, 0, '分值不变也能正常调用')
  eq(Array.from(coll('xyyx-credit-logs').values()).length, 1, '分值没变不重复写流水')

  res = await call(adminObj.setRiderCredit, { userId: 'rider-1', score: 101, reason: '越界' })
  eq(res.code, 400, '信誉分超过 100 被拒绝')
  res = await call(adminObj.setRiderCredit, { userId: 'rider-1', score: -1, reason: '越界' })
  eq(res.code, 400, '信誉分小于 0 被拒绝')
  res = await call(adminObj.setRiderCredit, { userId: 'rider-1', score: 1.5, reason: '小数' })
  eq(res.code, 400, '信誉分必须是整数')

  res = await call(adminObj.setRiderCredit, { userId: 'rider-pending', score: 90, reason: '未通过' })
  eq(res.code, 400, '未通过审核的申请不能改信誉分')
  res = await call(adminObj.setRiderCredit, { userId: 'none', score: 90, reason: '不存在' })
  eq(res.code, 404, '用户不存在返回 404')

  setUid('rider-1')
  res = await call(adminObj.setRiderCredit, { userId: 'rider-1', score: 50, reason: '非管理员' })
  eq(res.code, 403, '非管理员不能改信誉分')
  setUid('admin-1')

  console.log('\n== 骑手放弃订单联动扣分 ==')

  setUid('rider-1')
  res = await call(riderObj.abandonTask, 'task-credit-1', '临时有事', meta())
  eq(res.code, 0, '骑手可以放弃订单')
  eq(res.data.credit_score, 78, '放弃订单自动扣 2 分')
  eq(res.data.credit_delta, -2, '返回值带扣分幅度')
  eq(get('xyyx-users', 'rider-1').credit_score, 78, '扣分写入档案')
  eq(get('xyyx-tasks', 'task-credit-1').status, C.STATUS.PENDING, '订单回到大厅')

  const logsAfterAbandon = Array.from(coll('xyyx-credit-logs').values()).sort((a, b) => b.create_time - a.create_time)
  eq(logsAfterAbandon.length, 2, '放弃订单又写了一条流水')
  const abandonLog = logsAfterAbandon[0]
  eq(abandonLog.type, 'rider_abandon', '流水类型是 rider_abandon')
  eq(abandonLog.task_id, 'task-credit-1', '流水带订单号')
  eq(abandonLog.task_title, '东门驿站取快递', '流水带订单标题')
  eq(abandonLog.delta, -2, '流水记录扣 2 分')
  eq(abandonLog.before_score, 80, '流水记录扣分前分值')
  eq(abandonLog.after_score, 78, '流水记录扣分后分值')

  // 骑手自己的信誉记录
  res = await call(riderObj.listCreditLogs, { limit: 20 })
  eq(res.code, 0, '骑手可以查自己的信誉记录')
  eq(res.data.credit_score, 78, '信誉记录页返回当前分')
  eq((res.data.list || []).length, 2, '骑手能看到自己的两条流水')
  ok((res.data.list || []).every((l) => l.user_id === 'rider-1'), '骑手看不到别人的流水')

  // 给另一个骑手写一条，确认互相隔离
  addDoc('xyyx-credit-logs', {
    _id: 'other-log',
    user_id: 'rider-2',
    task_id: 'task-other',
    task_title: '别人的订单',
    type: 'admin',
    delta: -5,
    before_score: 100,
    after_score: 95,
    reason: '别人',
    operator: 'admin-1',
    create_time: Date.now()
  })
  res = await call(riderObj.listCreditLogs, { limit: 50 })
  ok(!(res.data.list || []).some((l) => l.user_id === 'rider-2'), '骑手查询强制限定自己的 uid')

  console.log('\n== 后台订单记录 / 信誉记录 ==')

  // 再造一单进行中的，订单记录里应显示骑手当前信誉分
  addDoc('xyyx-tasks', {
    _id: 'task-credit-2',
    title: '图书馆还书',
    type: 3,
    amount_cent: 300,
    pay_status: 'paid',
    status: C.STATUS.ONGOING,
    publisher_id: 'pub-user',
    runner_id: 'rider-1',
    accept_time: Date.now(),
    create_time: Date.now()
  })

  setUid('admin-1')
  res = await call(adminObj.listOrders, { status: 0, page: 1, pageSize: 20 })
  eq(res.code, 0, '管理员可以查订单记录')
  const order = (res.data.list || []).find((o) => o._id === 'task-credit-2')
  ok(!!order, '订单记录包含新订单')
  eq(order.runner_credit_score, 78, '订单记录带骑手当前信誉分')
  eq(order.runner_real_name, '张三', '订单记录带骑手真实姓名')

  res = await call(adminObj.listCreditLogs, { taskId: 'task-credit-1', limit: 20 })
  eq(res.code, 0, '管理员可以按订单查信誉记录')
  eq((res.data.list || []).length, 1, '只返回这一单的流水')
  eq(res.data.list[0].task_id, 'task-credit-1', '返回的流水订单号正确')

  console.log('\n== 提现记录显示真实姓名/手机号 ==')

  addDoc('xyyx-withdrawals', {
    _id: 'withdraw-1',
    user_id: 'rider-1',
    amount_cent: 5000,
    state: 'SUCCESS',
    source: 'user',
    create_time: Date.now()
  })

  res = await call(adminObj.listWithdrawals, { page: 1, pageSize: 20 })
  eq(res.code, 0, '管理员可以查提现记录')
  const w = (res.data.list || []).find((x) => x.user_id === 'rider-1')
  ok(!!w, '提现记录包含 rider-1')
  eq(w.real_name, '张三', '提现记录返回真实姓名')
  eq(w.mobile, '13800000001', '提现记录返回完整手机号（不脱敏）')

  if (failures.length) {
    console.log('\n' + failures.length + ' 项失败：')
    failures.forEach((f) => console.log('  - ' + f))
    process.exit(1)
  }
  console.log(`\n全部通过（${passed} 项断言）`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
